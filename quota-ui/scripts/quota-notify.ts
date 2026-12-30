#!/usr/bin/env -S node --experimental-strip-types
/**
 * Headless Codex quota poller → ntfy pushes. Driven by quota-notify.timer
 * (systemd user, every 5 min) or run by hand:
 *
 *   node --experimental-strip-types quota-notify.ts [--once] [--dry-run] [--json]
 *
 * Per run: fetch usage for every openai-codex provider in auth.json (reusing
 * quota-ui's fetchers/credentials), diff against the previous state, push
 * exhausted/restored/switched notifications, save state. Secrets (OAuth
 * tokens, ntfy token/topic) are never logged or persisted here.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { readJsonFile, resolveCredential, matchesInclude } from "../src/credentials.ts";
import { classifyFetchError, fetchCodexUsage } from "../src/fetchers.ts";
import { providerFamily, type UsageSnapshot } from "../src/usage.ts";
import {
	eventToPush,
	loadNtfyConfig,
	loadPollerConfig,
	runPoll,
	sendNtfy,
	DEFAULT_PROVIDER_INCLUDE,
	type NtfyConfig,
	type NtfyPush,
	type PollResult,
} from "./quota-notify-lib.ts";

const HOME = homedir();
const AUTH_PATH = join(HOME, ".pi/agent/auth.json");
const SIDECAR_PATH = join(HOME, ".pi/agent/pi-multi-account-proxy-oauth.json");
const FAILOVER_STATE_PATH = join(HOME, ".pi/agent/provider-failover-state.json");
const NTFY_CONFIG_PATH = join(process.env.XDG_CONFIG_HOME || join(HOME, ".config"), "pi/ntfy-notify.json");
const POLLER_CONFIG_PATH = process.env.PI_QUOTA_NOTIFY_CONFIG ?? join(HOME, ".config/pi/quota-notify.json");
const STATE_PATH = join(process.env.QUOTA_NOTIFY_STATE_DIR ?? join(HOME, ".local/state/quota-notify"), "state.json");

function log(message: string): void {
	process.stderr.write(`[quota-notify] ${message}\n`);
}

/** Codex providers to poll: config `providers` patterns, else all openai-codex*. */
function selectProviders(cfgProviders: string[]): string[] {
	const auth = readJsonFile(AUTH_PATH);
	if (!auth) {
		log(`auth.json unreadable at ${AUTH_PATH}`);
		return [];
	}
	const include = cfgProviders.length > 0 ? cfgProviders : DEFAULT_PROVIDER_INCLUDE;
	return Object.keys(auth).filter((provider) => providerFamily(provider) === "codex" && matchesInclude(provider, include));
}

function makeFetchSnapshot(auth: ReturnType<typeof readJsonFile>, sidecar: ReturnType<typeof readJsonFile>) {
	return async (provider: string): Promise<UsageSnapshot> => {
		const credential = resolveCredential(auth, sidecar, provider);
		if (credential.kind !== "codex-oauth") throw new Error(credential.reason);
		try {
			const { snapshot } = await fetchCodexUsage(credential, provider);
			return snapshot;
		} catch (error) { throw new Error(classifyFetchError(error)); }
	};
}

/** Real ntfy transport; the shared config is read lazily on the first push, so
 * a missing topic only fails runs that actually have something to send. */
function makeSendPush(ntfyRef: { value?: NtfyConfig }) {
	return async (push: NtfyPush): Promise<{ status: number }> => {
		const ntfy = ntfyRef.value ?? (ntfyRef.value = loadNtfyConfig(NTFY_CONFIG_PATH));
		return sendNtfy(ntfy, push);
	};
}

function summarize(result: PollResult): void {
	for (const failure of result.fetchFailures) {
		log(`fetch failed: ${failure.provider} (${failure.error})`);
	}
	if (result.baseline && result.stateSaved) log("baseline saved");
	if (result.switchHistoryGap) log("switch history no longer contains the saved cursor; rebaselining without replay");
	for (const push of result.pushes) {
		const ev = push.event;
		const where = "windowId" in ev ? ev.windowId : "-";
		if (push.error !== undefined) log(`push FAILED: ${ev.kind} ${ev.provider} ${where}: ${push.error}`);
		else if (push.dryRun) log(`dry-run push would be sent: ${ev.kind} ${ev.provider} ${where}`);
		else log(`pushed: ${ev.kind} ${ev.provider} ${where} (HTTP ${push.status})`);
	}
	if (!result.stateSaved && result.pushes.some((p) => p.error !== undefined)) {
		log("state not saved (push failed) — events will re-fire on the next run");
	}
}

function jsonOutput(result: PollResult): string {
	// No topic/token here — the topic is the only quasi-secret in this setup.
	const { snapshots, events, pushes } = result;
	return JSON.stringify(
		{
			baseline: result.baseline,
			snapshots: Object.entries(snapshots).map(([provider, s]) => ({
				provider,
				label: s.label,
				serviceable: s.serviceable ?? null,
				windows: Object.entries(s.windows).map(([id, w]) => ({ id, usedPercent: w.usedPercent })),
			})),
			fetchFailures: result.fetchFailures,
			switchHistoryGap: result.switchHistoryGap,
			events: events.map((ev) => ({ kind: ev.kind, provider: ev.provider, title: eventToPush(ev).title })),
			pushes: pushes.map((p) => ({ kind: p.event.kind, provider: p.event.provider, status: p.status ?? null, error: p.error ?? null, dryRun: p.dryRun ?? false })),
			stateSaved: result.stateSaved,
		},
		null,
		2,
	);
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const dryRun = args.includes("--dry-run");
	const json = args.includes("--json");
	for (const arg of args) {
		if (arg !== "--once" && arg !== "--dry-run" && arg !== "--json") {
			log(`unknown argument: ${arg} (usage: quota-notify.ts [--once] [--dry-run] [--json])`);
			return 2;
		}
	}
	// --once: single poll; kept explicit because the timer runs a oneshot unit.

	const cfg = loadPollerConfig(POLLER_CONFIG_PATH);
	if (!cfg.enabled) {
		log("disabled by config (enabled=false)");
		if (json) console.log(JSON.stringify({ disabled: true }, null, 2));
		return 0;
	}
	const providers = selectProviders(cfg.providers);
	if (providers.length === 0) log("no openai-codex providers found in auth.json; checking switch history only");

	const result = await runPoll({
		cfg,
		statePath: STATE_PATH,
		failoverStatePath: FAILOVER_STATE_PATH,
		providers,
		fetchSnapshot: makeFetchSnapshot(readJsonFile(AUTH_PATH), readJsonFile(SIDECAR_PATH)),
		sendPush: makeSendPush({}),
		dryRun,
	});

	if (dryRun) log(`dry-run: ${result.pushes.length} push(es) would be sent, state not saved`);
	summarize(result);
	if (json) console.log(jsonOutput(result));

	if (providers.length > 0 && result.fetchFailures.length === providers.length) return 1;
	return result.pushes.some((p) => p.error !== undefined) ? 1 : 0;
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(error) => {
		log(`fatal: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	},
);
