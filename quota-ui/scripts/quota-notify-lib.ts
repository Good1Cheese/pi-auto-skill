/**
 * Core logic for the headless Codex quota → ntfy poller (entry: quota-notify.ts).
 * Reuses quota-ui's snapshot model (../src/usage.ts). Own push transport: ntfy
 * publish goes through `curl -K -` with topic, token and JSON body in the stdin
 * config only, so nothing secret appears in argv (same hygiene as
 * ../src/fetchers.ts; proxy comes from the environment, never hardcoded).
 * All IO is injectable for `node --test` runs without network or real state.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { spawn } from "node:child_process";
import { providerFamily, providerUsageLabel, type UsageSnapshot } from "../src/usage.ts";

export const DEFAULT_EXHAUSTED_THRESHOLD = 95;
export const DEFAULT_RESTORED_THRESHOLD = 50;
/** Empty `providers` in the config means: every codex provider in auth.json. */
export const DEFAULT_PROVIDER_INCLUDE = ["openai-codex*"];

export type NtfyConfig = { url: string; topic: string; token: string };
export type PollerConfig = { enabled: boolean; exhaustedThreshold: number; restoredThreshold: number; providers: string[] };

function readJsonFile(path: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch {
		/* missing or malformed → treated as absent */
	}
	return undefined;
}

const str = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;
const num = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** ntfy connection from the shared pi config; env vars win (PI_NTFY_*). */
export function loadNtfyConfig(path: string, env: NodeJS.ProcessEnv = process.env): NtfyConfig {
	const file = readJsonFile(path) ?? {};
	if (file.enabled === false || env.PI_NTFY_DISABLED === "1") throw new Error("ntfy disabled");
	const topic = env.PI_NTFY_TOPIC || str(file.topic);
	if (!topic) throw new Error("ntfy topic missing (config file topic key or PI_NTFY_TOPIC)");
	return {
		url: (env.PI_NTFY_URL ?? str(file.url) ?? "https://ntfy.sh").replace(/\/+$/, ""),
		topic,
		token: env.PI_NTFY_TOKEN ?? str(file.token) ?? "",
	};
}

export function loadPollerConfig(path: string): PollerConfig {
	const file = readJsonFile(path) ?? {};
	return {
		enabled: file.enabled !== false,
		exhaustedThreshold: num(file.exhaustedThreshold, DEFAULT_EXHAUSTED_THRESHOLD),
		restoredThreshold: num(file.restoredThreshold, DEFAULT_RESTORED_THRESHOLD),
		providers: Array.isArray(file.providers) ? file.providers.map(String) : [],
	};
}

export type StoredWindow = { usedPercent: number; resetAt?: number; exhausted: boolean };
export type StoredProvider = { label: string; account?: string; serviceable?: boolean; windows: Record<string, StoredWindow> };
export type PollerState = { version: 1; savedAt: number; switchCursor?: string; providers: Record<string, StoredProvider> };

/** Snapshot → persistable form. Account truncated like quota-ui's snapshot. */
export function toStored(snapshot: UsageSnapshot): StoredProvider {
	const windows: Record<string, StoredWindow> = {};
	for (const win of snapshot.windows) {
		windows[win.id] = { usedPercent: win.usedPercent, resetAt: win.resetAt, exhausted: false };
	}
	return {
		label: snapshot.label || providerUsageLabel(snapshot.provider),
		account: snapshot.account !== undefined ? `${snapshot.account.slice(0, 8)}…` : undefined,
		serviceable: snapshot.serviceable,
		windows,
	};
}

export function readState(path: string): PollerState | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed && parsed.version === 1 && typeof parsed.providers === "object") return parsed as PollerState;
	} catch {
		/* missing/corrupt → baseline */
	}
	return undefined;
}

/** Atomic write (tmp+rename), dir 0700 / file 0600; holds percents only. */
export function writeState(path: string, state: PollerState): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(state, null, "\t")}\n`, { mode: 0o600 });
	renameSync(tmp, path);
}

/** These are successfully activated switches recorded by pi-multi-account, not
 * a global active account: different Pi sessions may use different models. */
export function readSwitches(path: string): { cursor: string; from: string; to: string }[] | null | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.lastSwitches === undefined) return [];
		if (!Array.isArray(parsed.lastSwitches)) return undefined;
		return parsed.lastSwitches.flatMap((record: unknown) => {
			if (!record || typeof record !== "object") return [];
			const r = record as Record<string, unknown>;
			if (typeof r.from !== "string" || typeof r.to !== "string" || typeof r.at !== "number" || typeof r.reason !== "string") return [];
			return [{ cursor: JSON.stringify([r.at, r.from, r.to, r.reason]), from: r.from.split("/")[0], to: r.to.split("/")[0] }];
		});
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
	}
}

export type PushEvent =
	| { kind: "exhausted"; provider: string; label: string; windowId: string; usedPercent: number; resetAt?: number }
	| { kind: "restored"; provider: string; label: string; percents: { id: string; usedPercent: number }[] }
	| { kind: "switched"; provider: string; fromLabel: string; toLabel: string };

/**
 * Diff previous state vs fresh snapshots. De-dup: the per-window `exhausted`
 * flag lives in the state, so a persisting condition fires once; the flag
 * clears (allowing a later re-fire) only on real recovery: percent below
 * restoredThreshold, a later resetAt (fresh window), or serviceable recovered.
 */
export function detectEvents(
	prev: PollerState | undefined,
	current: Record<string, StoredProvider>,
	_switches: undefined,
	cfg: { exhaustedThreshold: number; restoredThreshold: number },
): { events: PushEvent[]; next: PollerState } {
	const events: PushEvent[] = [];
	// Providers absent from this run keep their entries verbatim, so a temporary
	// fetch failure never resets their de-dup flags.
	const providers: Record<string, StoredProvider> = structuredClone(prev?.providers ?? {});
	for (const [provider, cur] of Object.entries(current)) {
		const old = prev?.providers[provider];
		const windows: Record<string, StoredWindow> = {};
		for (const [id, win] of Object.entries(cur.windows)) {
			const prevWin = old?.windows[id];
			const wasExhausted = prevWin?.exhausted ?? false;
			const resetMoved = prevWin?.resetAt !== undefined && win.resetAt !== undefined && win.resetAt > prevWin.resetAt;
			const serviceableRecovered = old?.serviceable === false && cur.serviceable === true;
			const condition = win.usedPercent >= cfg.exhaustedThreshold || cur.serviceable === false;
			let exhausted = wasExhausted;
			if (condition && !wasExhausted) {
				exhausted = true;
				// A provider's first successful fetch establishes its silent baseline.
				if (old) events.push({ kind: "exhausted", provider, label: cur.label, windowId: id, usedPercent: win.usedPercent, resetAt: win.resetAt });
			} else if (!condition && wasExhausted && (win.usedPercent < cfg.restoredThreshold || resetMoved || serviceableRecovered)) {
				exhausted = false;
				const percents = Object.entries(cur.windows).map(([wid, w]) => ({ id: wid, usedPercent: w.usedPercent }));
				events.push({ kind: "restored", provider, label: cur.label, percents });
			}
			windows[id] = { ...win, exhausted };
		}
		providers[provider] = { ...cur, windows };
	}
	return { events, next: { version: 1, savedAt: Date.now(), switchCursor: prev?.switchCursor, providers } };
}

const RU_WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];

/** "14:05" today, "сб 14:05" otherwise; "неизвестно" without a reset time. */
export function formatResetLocal(resetAt: number | undefined, now = Date.now()): string {
	if (resetAt === undefined) return "неизвестно";
	const d = new Date(resetAt);
	const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
	const today = new Date(now);
	const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
	return sameDay ? hm : `${RU_WEEKDAYS[d.getDay()]} ${hm}`;
}

export type NtfyPush = { title: string; body: string; priority: number; tags: string[] };

export function eventToPush(event: PushEvent): NtfyPush {
	if (event.kind === "exhausted") {
		return {
			title: `🔴 ${event.label}: лимит ${event.windowId} исчерпан (${event.usedPercent}%)`,
			body: `Сброс: ${formatResetLocal(event.resetAt)}\nАккаунт: ${event.label}`,
			priority: 4, // ntfy "high"
			tags: ["x"],
		};
	}
	if (event.kind === "restored") {
		const list = event.percents.map((p) => `${p.id}: ${p.usedPercent}%`).join(", ");
		return { title: `🟢 ${event.label}: квота восстановлена (${list})`, body: `Аккаунт: ${event.label}`, priority: 3, tags: ["white_check_mark"] };
	}
	return { title: `↔️ Codex: аккаунт ${event.fromLabel} → ${event.toLabel}`, body: event.provider, priority: 3, tags: ["arrows_counterclockwise"] };
}

/** curl config-file escaping, same rule as ../src/fetchers.ts configValue. */
const configValue = (value: string): string => `"${value.replace(/[\r\n]/g, "").replace(/([\\"])/g, "\\$1")}"`;

/**
 * Publish request for `curl -K -`: url, headers and JSON body all ride the
 * stdin config, so topic and token never appear in argv.
 */
export function buildNtfyRequest(ntfy: NtfyConfig, push: NtfyPush): { args: string[]; input: string } {
	const body = JSON.stringify({ topic: ntfy.topic, title: push.title, message: push.body, priority: push.priority, tags: push.tags });
	const lines = [`url = ${configValue(ntfy.url)}`, "request = POST", `header = ${configValue("Content-Type: application/json")}`];
	if (ntfy.token) lines.push(`header = ${configValue(`Authorization: Bearer ${ntfy.token}`)}`);
	lines.push(`data-binary = ${configValue(body)}`, "max-time = 10");
	return { args: ["-sS", "-K", "-", "-w", "\n%{http_code}"], input: `${lines.join("\n")}\n` };
}

/** curl-based publish; resolves with the HTTP status or rejects (network/timeout). */
export function sendNtfy(ntfy: NtfyConfig, push: NtfyPush, timeoutMs = 12_000): Promise<{ status: number }> {
	const { args, input } = buildNtfyRequest(ntfy, push);
	return new Promise((resolve, reject) => {
		const child = spawn("curl", args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		const done = (fn: () => void) => {
			clearTimeout(timer);
			fn();
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.resume(); // -sS error text must drain; never surfaced
		child.on("error", (error) => done(() => reject(error)));
		child.on("close", () =>
			done(() => {
				const meta = /(\d{3})\s*$/.exec(stdout);
				if (!meta) return reject(new Error("ntfy: no HTTP status from curl"));
				resolve({ status: Number(meta[1]) });
			}),
		);
		child.stdin.on("error", () => {}); // EPIPE after early curl exit
		child.stdin.end(input);
	});
}

export type PollDeps = {
	cfg: PollerConfig;
	statePath: string;
	failoverStatePath: string;
	providers: string[];
	fetchSnapshot: (provider: string) => Promise<UsageSnapshot>;
	sendPush: (push: NtfyPush) => Promise<{ status: number }>;
	dryRun?: boolean;
	now?: number;
};

export type PollResult = {
	baseline: boolean;
	snapshots: Record<string, StoredProvider>;
	fetchFailures: { provider: string; error: string }[];
	switchHistoryGap: boolean;
	events: PushEvent[];
	pushes: { event: PushEvent; status?: number; error?: string; dryRun?: boolean }[];
	stateSaved: boolean;
};

/**
 * One poll: fetch → diff against previous state → push events → save state.
 * Switch history is independent of quota lookups. Missing quota data preserves
 * the prior provider state, even if a switch moves the history cursor.
 * Any push failure: state NOT saved, so the transition re-fires next run.
 */
export async function runPoll(deps: PollDeps): Promise<PollResult> {
	const snapshots: Record<string, StoredProvider> = {};
	const fetchFailures: { provider: string; error: string }[] = [];
	for (const provider of deps.providers) {
		try {
			snapshots[provider] = toStored(await deps.fetchSnapshot(provider));
		} catch (error) {
			fetchFailures.push({ provider, error: error instanceof Error ? error.message : "unknown" });
		}
	}
	const result: PollResult = { baseline: false, snapshots, fetchFailures, switchHistoryGap: false, events: [], pushes: [], stateSaved: false };
	const switches = readSwitches(deps.failoverStatePath);
	const prev = readState(deps.statePath);
	const { events, next } = detectEvents(prev, snapshots, undefined, deps.cfg);
	if (switches) {
		const cursorIndex = prev?.switchCursor === "empty" ? switches.length : prev?.switchCursor ? switches.findIndex((s) => s.cursor === prev.switchCursor) : -1;
		result.switchHistoryGap = prev?.switchCursor !== undefined && cursorIndex < 0;
		// Only report records after a known cursor; never infer a switch from a snapshot.
		if (cursorIndex >= 0) {
			for (const sw of switches.slice(0, cursorIndex).reverse()) {
				if (sw.from !== sw.to && providerFamily(sw.from) === "codex" && providerFamily(sw.to) === "codex") {
					events.push({ kind: "switched", provider: sw.to, fromLabel: next.providers[sw.from]?.label ?? providerUsageLabel(sw.from), toLabel: next.providers[sw.to]?.label ?? providerUsageLabel(sw.to) });
				}
			}
		}
		next.switchCursor = switches[0]?.cursor ?? "empty";
	} else if (switches === null && prev?.switchCursor === undefined) {
		// No history exists yet, not a read error. The first future switch is new.
		next.switchCursor = "empty";
	}
	if (Object.keys(snapshots).length === 0 && next.switchCursor === prev?.switchCursor) return result;
	result.baseline = prev === undefined;
	result.events = events;
	next.savedAt = deps.now ?? Date.now();
	if (result.baseline) {
		// First observation: record flags without pushing (dedup baseline).
		if (!deps.dryRun) {
			writeState(deps.statePath, next);
			result.stateSaved = true;
		}
		return result;
	}
	let failed = false;
	for (const event of events) {
		const push = eventToPush(event);
		if (deps.dryRun) {
			result.pushes.push({ event, dryRun: true });
			continue;
		}
		try {
			const { status } = await deps.sendPush(push);
			if (status < 200 || status >= 300) throw new Error(`ntfy HTTP ${status}`);
			result.pushes.push({ event, status });
		} catch (error) {
			failed = true;
			result.pushes.push({ event, error: error instanceof Error ? error.message : "unknown" });
		}
	}
	if (!failed && !deps.dryRun) {
		writeState(deps.statePath, next);
		result.stateSaved = true;
	}
	return result;
}
