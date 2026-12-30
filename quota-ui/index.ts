/**
 * quota-ui — companion pi extension to pi-multi-account.
 *
 * Shows ALL included accounts' quota windows (Codex 5h/7d, GLM coding plan)
 * in one status line and a widget table, colored by configurable thresholds,
 * persisted to a 0600 snapshot so a fresh session renders immediately from
 * the last known data. pi-multi-account's own footer is untouched (different
 * status keys); rotation there keeps its own usage snapshot.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { AGENT_DIR, loadConfig, CONFIG_PATH, type LoadedConfig } from "./src/config.ts";
import {
	readJsonFile,
	resolveCredential,
	selectProviders,
	type Credential,
} from "./src/credentials.ts";
import {
	classifyFetchError,
	fetchCodexUsage,
	fetchZaiUsage,
	proxyFromEnv,
	selectTransport,
	type TransportSetting,
} from "./src/fetchers.ts";
import { claimInstance } from "./src/instance-guard.ts";
import { sanitizeLogText } from "./src/redact.ts";
import {
	renderStatusLine,
	renderTableText,
	type QuotaUiConfig,
	type TransportInfo,
} from "./src/render.ts";
import { loadSnapshot, saveSnapshot, type SnapshotFile } from "./src/snapshot.ts";
import {
	providerFamily,
	providerUsageLabel,
	type UsageSnapshot,
} from "./src/usage.ts";
import { parseZaiLimitError } from "./src/zai-limit.ts";

const STATUS_KEY = "quota";
const WIDGET_KEY = "quota";

type Paths = {
	auth: string;
	sidecar: string;
	snapshot: string;
};

function paths(agentDir: string): Paths {
	return {
		auth: `${agentDir}/auth.json`,
		sidecar: `${agentDir}/pi-multi-account-proxy-oauth.json`,
		snapshot: `${agentDir}/quota-ui.snapshot.json`,
	};
}

function debugLog(message: string): void {
	if (process.env.QUOTA_UI_DEBUG === "1") {
		process.stderr.write(`[quota-ui] ${sanitizeLogText(message, 200)}\n`);
	}
}

export default function quotaUiExtension(pi: ExtensionAPI) {
	const claim = claimInstance();
	if (!claim.ok) {
		// Second copy: warn once and register nothing (auto-skill convention).
		pi.on("session_start", async (_event, ctx) => {
			if (ctx.hasUI) {
				ctx.ui.notify(
					`quota-ui: another copy is already active (${claim.holder}); this copy is idle.`,
					"warning",
				);
			}
		});
		return;
	}

	const path = paths(AGENT_DIR);

	let timer: NodeJS.Timeout | undefined;
	let refreshInFlight: Promise<void> | undefined;
	/** Latest account cells, memory-first; snapshot file is the restart source. */
	let accounts: Record<string, UsageSnapshot> = {};
	/** Transport actually used by the last refresh (for the /quota header). */
	let lastTransportInfo: TransportInfo | undefined;
	/** Most recent context whose ui works — session_start or command context. */
	let uiContext: ExtensionContext | undefined;

	function render(config: QuotaUiConfig): void {
		const ctx = uiContext;
		if (!ctx?.hasUI || typeof ctx.ui?.setStatus !== "function") return;
		try {
			const list = orderedAccounts(config);
			ctx.ui.setStatus(STATUS_KEY, renderStatusLine(list, config, Date.now()));
			// No widget on purpose: the status line is the whole footer UI; the
			// full table lives in /quota only.
			// Best-effort: clear statuses other extensions left behind. There is
			// no supported "hide this key" option in pi-lspconfig, so we clear the
			// keys listed in hideStatuses; the owning extension may re-set them.
			for (const key of config.hideStatuses) {
				ctx.ui.setStatus(key, undefined);
			}
		} catch (error) {
			debugLog(`render failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	function orderedAccounts(config: QuotaUiConfig): UsageSnapshot[] {
		const providers = selectProviders(readJsonFile(path.auth), config.include);
		const known = new Set(providers);
		const rest = Object.keys(accounts)
			.filter((provider) => !known.has(provider))
			.sort();
		return [...providers, ...rest]
			.map((provider) => accounts[provider])
			.filter((snapshot): snapshot is UsageSnapshot => snapshot !== undefined);
	}

	function fetchOne(
		provider: string,
		credential: Credential,
		setting: TransportSetting,
	): Promise<{ snapshot: UsageSnapshot; transport: "curl" | "fetch" }> {
		if (credential.kind === "codex-oauth") return fetchCodexUsage(credential, provider, 10_000, setting);
		if (credential.kind === "zai-key") return fetchZaiUsage(credential, provider, 10_000, setting);
		return Promise.reject(new Error(credential.reason));
	}

	async function doRefresh(reason: string): Promise<void> {
		try {
			const loaded: LoadedConfig = loadConfig(CONFIG_PATH);
			if (loaded.warning) debugLog(loaded.warning);
			const auth = readJsonFile(path.auth);
			const sidecar = readJsonFile(path.sidecar);
			const providers = selectProviders(auth, loaded.config.include);
			const setting: TransportSetting = loaded.config.transport;
			const results = await Promise.allSettled(
				providers.map(async (provider) => {
					const credential = resolveCredential(auth, sidecar, provider);
					return { provider, fetched: await fetchOne(provider, credential, setting) };
				}),
			);
			const next: Record<string, UsageSnapshot> = {};
			let usedTransport: "curl" | "fetch" | undefined;
			for (const [index, provider] of providers.entries()) {
				const result = results[index];
				if (result.status === "fulfilled") {
					next[provider] = result.value.fetched.snapshot;
					usedTransport ??= result.value.fetched.transport;
				} else {
					const kind = classifyFetchError(result.reason);
					const origin = result.reason instanceof Error && result.reason.stack
						? result.reason.stack.split("\n")[1]?.trim() ?? ""
						: "";
					debugLog(`${provider} ${reason} failed (${kind}): ${String(result.reason)} ${origin}`);
					next[provider] = {
						provider,
						family: providerFamily(provider) ?? "codex",
						label: providerUsageLabel(provider),
						windows: [],
						fetchedAt: Date.now(),
						source: "fetch",
						error: { kind },
					};
				}
			}
			// Report the transport the endpoints were actually reached through;
			// with zero successes, report what was selected for the attempt.
			lastTransportInfo = {
				transport: usedTransport ?? selectTransport(setting),
				...(proxyFromEnv() ? { proxy: proxyFromEnv() } : {}),
			};
			if (Object.keys(next).length > 0) {
				accounts = next;
				saveSnapshot(path.snapshot, accounts);
				render(loaded.config);
			}
		} catch (error) {
			debugLog(`refresh failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** Dedupes overlapping cycles; an explicit /quota refresh awaits the same promise. */
	function refreshCycle(reason: string): Promise<void> {
		if (refreshInFlight) return refreshInFlight;
		refreshInFlight = doRefresh(reason).finally(() => {
			refreshInFlight = undefined;
		});
		return refreshInFlight;
	}

	function renderFromSnapshot(config: QuotaUiConfig): void {
		const saved: SnapshotFile | undefined = loadSnapshot(path.snapshot);
		if (saved) {
			accounts = saved.accounts;
		}
		render(config);
	}

	function applyZaiLimitHit(provider: string, resetAt: number | undefined): void {
		const family = providerFamily(provider);
		if (family !== "zai") return;
		const windows = [
			{
				id: "5h",
				usedPercent: 100,
				...(resetAt !== undefined ? { resetAt } : {}),
				windowSeconds: 18_000,
			},
		];
		accounts = {
			...accounts,
			[provider]: {
				provider,
				family,
				label: providerUsageLabel(provider),
				windows,
				serviceable: false,
				fetchedAt: Date.now(),
				source: "429",
			},
		};
		saveSnapshot(path.snapshot, accounts);
		render(loadConfig(CONFIG_PATH).config);
	}

	function clearZaiErrorCell(provider: string): void {
		const cell = accounts[provider];
		if (!cell || cell.source !== "429") return;
		const next = { ...accounts };
		delete next[provider];
		accounts = next;
		saveSnapshot(path.snapshot, accounts);
		render(loadConfig(CONFIG_PATH).config);
	}

	pi.on("session_start", async (_event, ctx) => {
		uiContext = ctx;
		if (!ctx.hasUI) return; // print/JSON mode: no footer, skip fetching
		// The extension no longer registers a widget; clear any panel a previous
		// version left registered (e.g. across /reload or a stale pi-web session).
		try {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		} catch (error) {
			debugLog(`widget clear failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		const config = loadConfig(CONFIG_PATH).config;
		renderFromSnapshot(config); // immediate paint with age suffix
		void refreshCycle("startup");
		if (timer) clearInterval(timer);
		timer = setInterval(() => {
			void refreshCycle("timer");
		}, config.refreshMs);
		timer.unref?.();
	});

	pi.on("session_shutdown", async () => {
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
	});

	pi.on("message_end", async (event) => {
		const message = event.message as {
			role?: string;
			stopReason?: string;
			errorMessage?: string;
			provider?: string;
		} | null;
		if (message?.role !== "assistant") return;
		const provider = typeof message.provider === "string" ? message.provider : "";
		const family = providerFamily(provider);
		if (family !== "zai") return;
		if (message.stopReason === "error") {
			const hit = parseZaiLimitError(message.errorMessage);
			if (hit.hit) applyZaiLimitHit(provider, hit.resetAt);
			return;
		}
		if (message.stopReason !== "aborted") {
			// A completed zai answer proves the limit cleared — drop the 429 cell.
			clearZaiErrorCell(provider);
		}
	});

	pi.registerCommand("quota", {
		description: "Show provider quota windows (all included accounts)",
		getArgumentCompletions: (prefix: string) => {
			const items = ["refresh"].map((value) => ({ value, label: value }));
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			uiContext = ctx;
			const argument = (args ?? "").trim().toLowerCase();
			if (argument === "refresh") {
				await refreshCycle("command");
			} else if (refreshInFlight) {
				// Don't warn "no accounts" while the startup/timer fetch is still landing.
				await refreshInFlight;
			}
			const config = loadConfig(CONFIG_PATH).config;
			if (orderedAccounts(config).length === 0) {
				renderFromSnapshot(config); // memory empty (e.g. print-mode start)
			}
			const list = orderedAccounts(config);
			if (list.length === 0) {
				if (ctx.hasUI) ctx.ui.notify("quota-ui: no accounts match include", "warning");
				return;
			}
			if (ctx.hasUI) {
				ctx.ui.notify(renderTableText(list, config, Date.now(), lastTransportInfo), "info");
			}
		},
	});
}
