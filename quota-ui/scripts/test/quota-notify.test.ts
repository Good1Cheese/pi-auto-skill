import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCodexUsageBody } from "../../src/usage.ts";
import {
	buildNtfyRequest,
	detectEvents,
	eventToPush,
	formatResetLocal,
	loadNtfyConfig,
	loadPollerConfig,
	readSwitches,
	readState,
	runPoll,
	sendNtfy,
	toStored,
	writeState,
	type NtfyConfig,
	type PollerConfig,
	type PollerState,
} from "../quota-notify-lib.ts";

const NOW = 1_760_000_000_000;

// Live-verified Codex shape (mirrors test/usage.test.ts).
function codexBody(over: { primary?: number; secondary?: number; allowed?: boolean; limitReached?: boolean } = {}) {
	return {
		email: "user@example.com",
		plan_type: "team",
		rate_limit: {
			allowed: over.allowed ?? true,
			limit_reached: over.limitReached ?? false,
			primary_window: {
				used_percent: over.primary ?? 10,
				limit_window_seconds: 18000,
				reset_at: Math.floor(NOW / 1000) + 3600,
			},
			secondary_window: {
				used_percent: over.secondary ?? 20,
				limit_window_seconds: 604800,
				reset_at: Math.floor(NOW / 1000) + 500000,
			},
		},
	};
}

function snapshot(provider: string, over: Parameters<typeof codexBody>[0] = {}) {
	return parseCodexUsageBody(codexBody(over), provider, NOW);
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "quota-notify-test-"));
}

const CFG: PollerConfig = {
	enabled: true,
	exhaustedThreshold: 95,
	restoredThreshold: 50,
	providers: [],
};

function deps(dir: string, overrides: Partial<Parameters<typeof runPoll>[0]> = {}) {
	return {
		cfg: CFG,
		statePath: join(dir, "state.json"),
		failoverStatePath: join(dir, "failover.json"),
		providers: ["openai-codex"],
		fetchSnapshot: async () => snapshot("openai-codex"),
		sendPush: async () => ({ status: 200 }),
		now: NOW,
		...overrides,
	};
}

function failoverFile(dir: string, to: string): string {
	const path = join(dir, "failover.json");
	writeFileSync(path, JSON.stringify({ lastSwitches: [{ from: "x/y", to, reason: "test", at: NOW }] }));
	return path;
}

test("loadNtfyConfig: file values, trailing slash stripped, env overrides, topic required", () => {
	const dir = tempDir();
	const path = join(dir, "ntfy.json");
	writeFileSync(path, JSON.stringify({ url: "https://ntfy.sh/", topic: "pi-abc", token: "tk" }));
	const cfg = loadNtfyConfig(path);
	assert.deepEqual(cfg, { url: "https://ntfy.sh", topic: "pi-abc", token: "tk" });
	const env = loadNtfyConfig(path, { PI_NTFY_TOPIC: "pi-env", PI_NTFY_TOKEN: "tk2", PI_NTFY_URL: "https://x.example" });
	assert.equal(env.topic, "pi-env");
	assert.equal(env.token, "tk2");
	assert.equal(env.url, "https://x.example");
	assert.throws(() => loadNtfyConfig(join(dir, "missing.json")));
	rmSync(dir, { recursive: true, force: true });
});

test("loadPollerConfig: defaults and thresholds from config file", () => {
	const dir = tempDir();
	const missing = loadPollerConfig(join(dir, "nope.json"));
	assert.deepEqual(missing, { enabled: true, exhaustedThreshold: 95, restoredThreshold: 50, providers: [] });
	const path = join(dir, "cfg.json");
	writeFileSync(path, JSON.stringify({ enabled: false, exhaustedThreshold: 80, restoredThreshold: 40, providers: ["openai-codex*"] }));
	assert.deepEqual(loadPollerConfig(path), {
		enabled: false,
		exhaustedThreshold: 80,
		restoredThreshold: 40,
		providers: ["openai-codex*"],
	});
	rmSync(dir, { recursive: true, force: true });
});

test("toStored: windows keyed by id, account truncated, no secrets", () => {
	const stored = toStored(snapshot("openai-codex"));
	assert.deepEqual(stored.windows["5h"], { usedPercent: 10, resetAt: Math.floor(NOW / 1000) * 1000 + 3_600_000, exhausted: false });
	assert.equal(stored.account, "user@exa…");
	assert.equal(stored.label, "Codex");
	assert.ok(!JSON.stringify(stored).includes("Bearer") && !JSON.stringify(stored).includes("token"));
});

test("baseline run: sends nothing, saves state", async () => {
	const dir = tempDir();
	const pushes: unknown[] = [];
	const result = await runPoll(deps(dir, { sendPush: async (p) => (pushes.push(p), { status: 200 }) }));
	assert.equal(result.baseline, true);
	assert.equal(pushes.length, 0);
	assert.equal(result.stateSaved, true);
	assert.ok(readState(dir + "/state.json"));
	rmSync(dir, { recursive: true, force: true });
});

test("state round-trip is 0600 and atomic-ish (no tmp left)", async () => {
	const dir = tempDir();
	const path = join(dir, "sub", "state.json");
	writeState(path, { version: 1, savedAt: NOW, providers: {} });
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual(readState(path), { version: 1, savedAt: NOW, providers: {} });
	assert.equal(existsSync(join(dir, "sub", "state.json.tmp")), false);
	rmSync(dir, { recursive: true, force: true });
});

test("exhausted fires once at threshold, then no repeat while it persists", async () => {
	const dir = tempDir();
	// baseline at 60%
	await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 60 }) }));
	const pushes: unknown[] = [];
	const second = await runPoll(
		deps(dir, {
			fetchSnapshot: async () => snapshot("openai-codex", { primary: 100 }),
			sendPush: async (p) => (pushes.push(p), { status: 200 }),
		}),
	);
	assert.equal(second.events.length, 1);
	assert.equal(second.events[0].kind, "exhausted");
	assert.equal(second.events[0].provider, "openai-codex");
	assert.equal((second.events[0] as { windowId?: string }).windowId, "5h");
	assert.equal(pushes.length, 1);
	// same conditions again → de-duped
	const third = await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 100 }) }));
	assert.equal(third.events.length, 0);
	assert.equal(third.stateSaved, true);
	rmSync(dir, { recursive: true, force: true });
});

test("serviceable=false counts as exhausted and recovers as restored", async () => {
	const dir = tempDir();
	await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 10 }) }));
	const exhausted = await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { allowed: false, limitReached: true }) }));
	assert.equal(exhausted.events.filter((e) => e.kind === "exhausted").length, 2); // both windows
	const restored = await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 10 }) }));
	assert.ok(restored.events.some((e) => e.kind === "restored"));
	rmSync(dir, { recursive: true, force: true });
});

test("restored fires on drop below restoredThreshold", async () => {
	const dir = tempDir();
	await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 100 }) }));
	const result = await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 10 }) }));
	assert.equal(result.events.length, 1);
	assert.equal(result.events[0].kind, "restored");
	const restored = result.events[0] as { percents: { id: string; usedPercent: number }[] };
	assert.deepEqual(restored.percents.map((p) => `${p.id}: ${p.usedPercent}%`), ["5h: 10%", "7d: 20%"]);
	rmSync(dir, { recursive: true, force: true });
});

test("restored fires on resetAt moving later even above restoredThreshold", async () => {
	const dir = tempDir();
	await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 100 }) }));
	const later = parseCodexUsageBody(
		{ ...codexBody({ primary: 100 }), rate_limit: { ...codexBody().rate_limit, primary_window: { used_percent: 60, limit_window_seconds: 18000, reset_at: Math.floor(NOW / 1000) + 18000 } } },
		"openai-codex",
		NOW,
	);
	const result = await runPoll(deps(dir, { fetchSnapshot: async () => later }));
	assert.ok(result.events.some((e) => e.kind === "restored"), "resetAt moved → restored");
	rmSync(dir, { recursive: true, force: true });
});

test("switch alerts follow actual switch records, not last destination changes", async () => {
	const dir = tempDir();
	const path = join(dir, "failover.json");
	const record = (from: string, to: string, at: number) => ({ from, to, at, reason: "test" });
	const first = record("zai/model", "openai-codex/model", 1);
	writeFileSync(path, JSON.stringify({ lastSwitches: [first] }));
	await runPoll(deps(dir));
	const second = record("openai-codex/model", "openai-codex-account-2/model", 2);
	writeFileSync(path, JSON.stringify({ lastSwitches: [second, first] }));
	const switched = await runPoll(deps(dir));
	assert.equal(switched.events.filter(e => e.kind === "switched").length, 1);
	assert.equal((await runPoll(deps(dir))).events.length, 0);
	// Unrelated switches and same-provider model changes are not account switches.
	writeFileSync(path, JSON.stringify({ lastSwitches: [record("zai/a", "zai/b", 3), second, first] }));
	assert.equal((await runPoll(deps(dir))).events.length, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("readSwitches rejects missing or malformed history", () => {
	const dir = tempDir();
	assert.equal(readSwitches(join(dir, "missing")), null);
	const path = join(dir, "failover.json");
	writeFileSync(path, "{");
	assert.equal(readSwitches(path), undefined);
	writeFileSync(path, "{}");
	assert.deepEqual(readSwitches(path), []);
	assert.equal(readSwitches(failoverFile(dir, "openai-codex/model"))?.length, 1);
	rmSync(dir, { recursive: true, force: true });
});

test("thresholds come from config (exhausted 50, restored 80)", async () => {
	const dir = tempDir();
	const cfg = { ...CFG, exhaustedThreshold: 50, restoredThreshold: 80 };
	await runPoll(deps(dir, { cfg, fetchSnapshot: async () => snapshot("openai-codex", { primary: 40 }) }));
	const result = await runPoll(deps(dir, { cfg, fetchSnapshot: async () => snapshot("openai-codex", { primary: 60 }) }));
	assert.equal(result.events.filter((e) => e.kind === "exhausted").length, 1);
	const back = await runPoll(deps(dir, { cfg, fetchSnapshot: async () => snapshot("openai-codex", { primary: 40 }) }));
	assert.ok(back.events.some((e) => e.kind === "restored"), "40 < exhausted 50 and < restored 80 → restored");
	rmSync(dir, { recursive: true, force: true });
});

test("eventToPush: Russian titles/bodies, priorities, tags", () => {
	const exhausted = eventToPush({
		kind: "exhausted",
		provider: "openai-codex",
		label: "Codex A2",
		windowId: "5h",
		usedPercent: 100,
		resetAt: NOW + 3_600_000,
	});
	assert.match(exhausted.title, /^🔴 Codex A2: лимит 5h исчерпан \(100%\)$/);
	assert.match(exhausted.body, /^Сброс: .+\nАккаунт: Codex A2$/);
	assert.equal(exhausted.priority, 4);
	assert.deepEqual(exhausted.tags, ["x"]);
	const restored = eventToPush({ kind: "restored", provider: "openai-codex", label: "Codex", percents: [{ id: "5h", usedPercent: 0 }, { id: "7d", usedPercent: 16 }] });
	assert.match(restored.title, /^🟢 Codex: квота восстановлена \(5h: 0%, 7d: 16%\)$/);
	assert.equal(restored.priority, 3);
	assert.deepEqual(restored.tags, ["white_check_mark"]);
	const switched = eventToPush({ kind: "switched", provider: "openai-codex-account-2", fromLabel: "Codex", toLabel: "Codex A2" });
	assert.equal(switched.title, "↔️ Codex: аккаунт Codex → Codex A2");
	assert.deepEqual(switched.tags, ["arrows_counterclockwise"]);
});

test("formatResetLocal: HH:MM today, weekday prefix otherwise", () => {
	const now = new Date(2026, 11, 30, 10, 0).getTime(); // Wed
	assert.equal(formatResetLocal(new Date(2026, 11, 30, 14, 5).getTime(), now), "14:05");
	assert.equal(formatResetLocal(new Date(2026, 11, 31, 9, 1).getTime(), now), "чт 09:01");
	assert.equal(formatResetLocal(undefined, now), "неизвестно");
});

test("buildNtfyRequest: JSON payload shape; topic/token only in stdin, never argv", () => {
	const ntfy: NtfyConfig = { url: "https://ntfy.sh", topic: "pi-secret-topic", token: "tk-secret" };
	const { args, input } = buildNtfyRequest(ntfy, { title: "t", body: "m", priority: 4, tags: ["x"] });
	assert.ok(args.includes("-K") && args.includes("-"));
	assert.ok(!args.some((a) => a.includes("pi-secret-topic") || a.includes("tk-secret")), "secrets must stay off argv");
	const body = JSON.parse(/^data-binary = "(.*)"$/m.exec(input)![1].replace(/\\(["\\])/g, "$1"));
	assert.deepEqual(body, { topic: "pi-secret-topic", title: "t", message: "m", priority: 4, tags: ["x"] });
	assert.ok(input.includes("Authorization: Bearer tk-secret"));
	assert.ok(input.includes(`url = "https://ntfy.sh"`));
	// no token → no Authorization line
	const noTok = buildNtfyRequest({ url: "https://ntfy.sh", topic: "t", token: "" }, { title: "", body: "", priority: 3, tags: [] });
	assert.ok(!noTok.input.includes("Authorization"));
});

test("sendNtfy: real curl on loopback delivers stdin config (topic path, body, auth)", async (t) => {
	if (spawnSync("curl", ["--version"]).status !== 0) return t.skip("curl not installed");
	let seen = "";
	let auth = "";
	let method = "";
	const server = createServer((req, res) => {
		method = req.method ?? "";
		auth = req.headers.authorization ?? "";
		req.on("data", (chunk: Buffer) => {
			seen += chunk.toString("utf8");
		});
		req.on("end", () => res.end("OK"));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	try {
		const { status } = await sendNtfy(
			{ url: `http://127.0.0.1:${port}`, topic: "pi-loopback-topic", token: "tk-loopback" },
			{ title: "quota-notify test", body: "hello", priority: 3, tags: ["test"] },
		);
		assert.equal(status, 200);
		assert.equal(method, "POST");
		assert.equal(auth, "Bearer tk-loopback");
		assert.deepEqual(JSON.parse(seen), {
			topic: "pi-loopback-topic",
			title: "quota-notify test",
			message: "hello",
			priority: 3,
			tags: ["test"],
		});
	} finally {
		server.close();
	}
});

test("failed push keeps the old state so the event re-fires next run", async () => {
	const dir = tempDir();
	await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 60 }) }));
	const before = readState(dir + "/state.json")!;
	const result = await runPoll(
		deps(dir, {
			fetchSnapshot: async () => snapshot("openai-codex", { primary: 100 }),
			sendPush: async () => {
				throw new Error("ntfy: no HTTP status from curl");
			},
		}),
	);
	assert.equal(result.stateSaved, false);
	assert.deepEqual(readState(dir + "/state.json"), before);
	assert.equal(result.pushes[0].error, "ntfy: no HTTP status from curl");
	rmSync(dir, { recursive: true, force: true });
});

test("all fetches failing: nothing pushed, previous state untouched", async () => {
	const dir = tempDir();
	await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex") }));
	const before = readState(dir + "/state.json")!;
	const result = await runPoll(deps(dir, { fetchSnapshot: async () => { throw new Error("HTTP 403 blocked"); } }));
	assert.equal(result.stateSaved, false);
	assert.equal(result.pushes.length, 0);
	assert.deepEqual(result.fetchFailures, [{ provider: "openai-codex", error: "HTTP 403 blocked" }]);
	assert.deepEqual(readState(dir + "/state.json"), before);
	rmSync(dir, { recursive: true, force: true });
});

test("provider missing from current run keeps its previous de-dup flags", () => {
	const prev: PollerState = {
		version: 1,
		savedAt: NOW,
				providers: {
			"openai-codex-account-2": {
				label: "Codex A2",
				windows: { "5h": { usedPercent: 100, exhausted: true } },
			},
		},
	};
	const { next, events } = detectEvents(prev, {}, undefined, CFG);
	assert.equal(events.length, 0);
	assert.equal(next.providers["openai-codex-account-2"].windows["5h"].exhausted, true);
});

test("mkdir parents for the state dir", () => {
	const dir = tempDir();
	const path = join(dir, "a", "b", "state.json");
	writeState(path, { version: 1, savedAt: NOW, providers: {} });
	assert.ok(readState(path));
	rmSync(dir, { recursive: true, force: true });
});


test("HTTP failure retains state for retry", async () => {
 const dir = tempDir();
 await runPoll(deps(dir));
 const before = readState(join(dir, "state.json"));
 const result = await runPoll(deps(dir, {fetchSnapshot: async () => snapshot("openai-codex", {primary:100}), sendPush: async () => ({status: 429})}));
 assert.equal(result.stateSaved, false);
 assert.equal(result.pushes[0].error, "ntfy HTTP 429");
 assert.deepEqual(readState(join(dir, "state.json")), before);
 rmSync(dir, {recursive:true, force:true});
});


test("first actual switch after an empty history is reported", async () => {
 const dir = tempDir();
 const path = join(dir, "failover.json");
 writeFileSync(path, JSON.stringify({lastSwitches: []}));
 await runPoll(deps(dir));
 writeFileSync(path, JSON.stringify({lastSwitches: [{from:"openai-codex/model", to:"openai-codex-account-2/model", reason:"test", at:1}]}));
 assert.equal((await runPoll(deps(dir))).events.filter(e => e.kind === "switched").length, 1);
 rmSync(dir, {recursive:true, force:true});
});

test("first switch after a missing history is delivered even if all quota fetches fail", async (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await runPoll(deps(dir));
	const before = readState(join(dir, "state.json"));
	const record = { from: "openai-codex/model", to: "openai-codex-account-2/model", reason: "test", at: NOW };
	writeFileSync(join(dir, "failover.json"), JSON.stringify({ lastSwitches: [record] }));
	const failing = deps(dir, { fetchSnapshot: async () => { throw new Error("offline"); } });
	const run = await runPoll(failing);
	assert.deepEqual(run.pushes.map(({ event, status }) => [event.kind, status]), [["switched", 200]]);
	assert.equal(run.fetchFailures.length, 1);
	assert.equal(run.stateSaved, true);
	assert.deepEqual(readState(join(dir, "state.json"))?.providers, before?.providers);
	assert.equal((await runPoll(failing)).pushes.length, 0);
});

test("a missing cursor in newer history is reported once, not replayed", async (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "failover.json");
	const record = (at: number) => ({ from: "openai-codex/model", to: "openai-codex-account-2/model", reason: "test", at });
	writeFileSync(path, JSON.stringify({ lastSwitches: [record(1)] }));
	await runPoll(deps(dir));
	writeFileSync(path, JSON.stringify({ lastSwitches: [record(3), record(2)] }));
	const run = await runPoll(deps(dir));
	assert.equal(run.switchHistoryGap, true);
	assert.equal(run.pushes.length, 0);
	assert.equal((await runPoll(deps(dir))).switchHistoryGap, false);
});

test("switch history baselines during a quota outage and the first quota snapshot stays silent", async (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const failing = deps(dir, { fetchSnapshot: async () => { throw new Error("offline"); } });
	assert.equal((await runPoll(failing)).stateSaved, true);
	assert.equal(readState(join(dir, "state.json"))?.switchCursor, "empty");
	const recovered = await runPoll(deps(dir, { fetchSnapshot: async () => snapshot("openai-codex", { primary: 100 }) }));
	assert.equal(recovered.pushes.length, 0);
	assert.equal(readState(join(dir, "state.json"))?.providers["openai-codex"].windows["5h"].exhausted, true);
});

test("a quota-only state can establish an empty switch baseline after an unreadable history", async (t) => {
	const dir = tempDir();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const files = deps(dir);
	writeFileSync(files.failoverStatePath, "{");
	await runPoll(files);
	assert.equal(readState(files.statePath)?.switchCursor, undefined);
	rmSync(files.failoverStatePath);
	await runPoll({ ...files, fetchSnapshot: async () => { throw new Error("offline"); } });
	assert.equal(readState(files.statePath)?.switchCursor, "empty");
	writeFileSync(files.failoverStatePath, JSON.stringify({ lastSwitches: [
		{ from: "openai-codex/model", to: "openai-codex-account-2/model", reason: "test", at: NOW },
	] }));
	assert.deepEqual((await runPoll(files)).pushes.map(({ event }) => event.kind), ["switched"]);
});
