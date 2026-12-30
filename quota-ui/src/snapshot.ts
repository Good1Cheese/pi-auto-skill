/**
 * Persisted snapshot (~/.pi/agent/quota-ui.snapshot.json): what the status bar
 * and widget render from on session_start before the first fetch lands.
 * Contains percentages, labels, timestamps and a shortened account (first
 * chars of the email, as displayed) — no secrets, no full addresses. Written
 * atomically with mode 0600.
 */

import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { shortAccount } from "./render.ts";
import type { UsageSnapshot } from "./usage.ts";

export type SnapshotFile = {
	version: 1;
	savedAt: number;
	accounts: Record<string, UsageSnapshot>;
};

export function loadSnapshot(path: string): SnapshotFile | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const candidate = parsed as SnapshotFile;
		if (!candidate.accounts || typeof candidate.accounts !== "object") return undefined;
		return { version: 1, savedAt: candidate.savedAt ?? 0, accounts: candidate.accounts };
	} catch {
		return undefined;
	}
}

export function saveSnapshot(path: string, accounts: Record<string, UsageSnapshot>, savedAt = Date.now()): void {
	// Persist only the shortened form of the account (what /quota displays);
	// the full address never needs to survive a restart.
	const stored: Record<string, UsageSnapshot> = {};
	for (const [id, snapshot] of Object.entries(accounts)) {
		const short = snapshot.account === undefined ? undefined : shortAccount(snapshot.account);
		stored[id] = short === undefined ? snapshot : { ...snapshot, account: short };
	}
	const payload: SnapshotFile = { version: 1, savedAt, accounts: stored };
	const tmp = `${path}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(payload, null, "\t"));
		chmodSync(tmp, 0o600);
		renameSync(tmp, path);
	} catch {
		try {
			// Direct write as fallback (best effort; never throw from persistence).
			writeFileSync(path, JSON.stringify(payload, null, "\t"));
			chmodSync(path, 0o600);
		} catch {
			/* snapshot persistence is best effort */
		}
	}
}
