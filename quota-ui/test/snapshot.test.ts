import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadSnapshot, saveSnapshot } from "../src/snapshot.ts";
import type { UsageSnapshot } from "../src/usage.ts";

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "quota-ui-test-"));
}

const ACCOUNTS: Record<string, UsageSnapshot> = {
	"openai-codex": {
		provider: "openai-codex",
		family: "codex",
		label: "Codex",
		account: "user@example.com",
		plan: "team",
		windows: [{ id: "5h", usedPercent: 6, resetAt: 1_760_017_000_000, windowSeconds: 18000 }],
		fetchedAt: 1_760_000_000_000,
		source: "fetch",
		serviceable: true,
	},
};

test("snapshot round-trips through disk", () => {
	const dir = scratch();
	try {
		const path = join(dir, "quota-ui.snapshot.json");
		saveSnapshot(path, ACCOUNTS, 1_760_000_001_000);
		const loaded = loadSnapshot(path);
		assert.ok(loaded);
		assert.equal(loaded.version, 1);
		assert.equal(loaded.savedAt, 1_760_000_001_000);
		// The full address is never persisted — only the shortened display form.
		const [id, snapshot] = Object.entries(ACCOUNTS)[0] as [string, UsageSnapshot];
		assert.deepEqual(loaded.accounts[id], { ...snapshot, account: "user…" });
		assert.ok(!JSON.stringify(loaded).includes("user@example.com"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("snapshot file is written with mode 0600", () => {
	const dir = scratch();
	try {
		const path = join(dir, "quota-ui.snapshot.json");
		saveSnapshot(path, ACCOUNTS);
		assert.equal(statSync(path).mode & 0o777, 0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadSnapshot returns undefined for missing, malformed, or shapeless files", () => {
	const dir = scratch();
	try {
		assert.equal(loadSnapshot(join(dir, "missing.json")), undefined);
		const path = join(dir, "bad.json");
		writeFileSync(path, "{not json");
		assert.equal(loadSnapshot(path), undefined);
		writeFileSync(path, JSON.stringify({ version: 1 }));
		assert.equal(loadSnapshot(path), undefined);
		writeFileSync(path, JSON.stringify([1, 2]));
		assert.equal(loadSnapshot(path), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadSnapshot tolerates a missing savedAt", () => {
	const dir = scratch();
	try {
		const path = join(dir, "s.json");
		writeFileSync(path, JSON.stringify({ version: 1, accounts: ACCOUNTS }));
		const loaded = loadSnapshot(path);
		assert.ok(loaded);
		assert.equal(loaded.savedAt, 0);
		assert.deepEqual(loaded.accounts, ACCOUNTS);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
