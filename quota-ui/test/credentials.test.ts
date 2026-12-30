import test from "node:test";
import assert from "node:assert/strict";

import { matchesInclude, resolveCredential, selectProviders } from "../src/credentials.ts";

const AUTH = {
	"openai-codex": { type: "oauth", access: "ACCESS_A", accountId: "acct-a", expires: 4_102_444_800_000 },
	"openai-codex-account-2": { type: "api_key", key: "sk-placeholder" },
	zai: { type: "api_key", key: "ZAIKEY" },
	openai: { type: "api_key", key: "OTHER" },
};

const SIDECAR = {
	"openai-codex-account-2": {
		type: "oauth",
		access: "ACCESS_B",
		accountId: "acct-b",
		expires: 4_102_444_800_000,
	},
};

test("matchesInclude supports exact names and trailing-* globs", () => {
	assert.equal(matchesInclude("openai-codex", ["openai-codex*"]), true);
	assert.equal(matchesInclude("openai-codex-account-2", ["openai-codex*"]), true);
	assert.equal(matchesInclude("zai", ["openai-codex*", "zai"]), true);
	assert.equal(matchesInclude("openai", ["openai-codex*"]), false);
	assert.equal(matchesInclude("zai-coding-cn", ["zai"]), false);
	assert.equal(matchesInclude("zai-coding-cn", ["zai-*"]), true);
});

test("selectProviders filters auth.json keys in auth.json order", () => {
	assert.deepEqual(selectProviders(AUTH, ["openai-codex*", "zai"]), [
		"openai-codex",
		"openai-codex-account-2",
		"zai",
	]);
	assert.deepEqual(selectProviders(undefined, ["zai"]), []);
	assert.deepEqual(selectProviders(AUTH, ["nothing*"]), []);
});

test("resolveCredential prefers auth.json oauth for codex", () => {
	const cred = resolveCredential(AUTH, SIDECAR, "openai-codex");
	assert.equal(cred.kind, "codex-oauth");
	assert.ok(cred.kind === "codex-oauth" && cred.access === "ACCESS_A");
	assert.ok(cred.kind === "codex-oauth" && cred.accountId === "acct-a");
});

test("resolveCredential falls back to the multi-account sidecar for placeholders", () => {
	const cred = resolveCredential(AUTH, SIDECAR, "openai-codex-account-2");
	assert.equal(cred.kind, "codex-oauth");
	assert.ok(cred.kind === "codex-oauth" && cred.access === "ACCESS_B");
});

test("resolveCredential returns no-credential when nothing usable exists", () => {
	assert.equal(resolveCredential(AUTH, undefined, "openai-codex-account-2").kind, "none");
	assert.equal(resolveCredential(AUTH, SIDECAR, "zai").kind, "zai-key");
	assert.equal(resolveCredential(undefined, undefined, "openai-codex").kind, "none");
});

test("resolveCredential reads the raw zai key (used without Bearer)", () => {
	const cred = resolveCredential(AUTH, undefined, "zai");
	assert.ok(cred.kind === "zai-key" && cred.key === "ZAIKEY");
});
