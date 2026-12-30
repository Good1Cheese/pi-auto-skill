/**
 * Unit tests for src/judge-route.ts — run with plain node (no pi, no typebox):
 *   node --experimental-strip-types --test test/route.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendJudgeDebugLog,
	baseProvider,
	clampJudgeThinking,
	countBarToolCalls,
	deepMerge,
	DEFAULT_BAR,
	isAccountAlias,
	judgeWithActiveModel,
	judgeWithRoute,
	type JudgeConfig,
	type JudgeContextLike,
	type JudgeRoute,
	PROJECT_CONFIG_FILE,
	readJudgeConfig,
	resolveBarConfig,
	resolveJudgeConfigForModel,
	resolveJudgeRoute,
	sanitizeLogText,
	type RegistryModelView,
	type RegistryView,
	THINKING_LEVELS,
	USER_CONFIG_FILE,
	validateConfigSchema,
} from "../src/judge-route.ts";

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "auto-skill-route-"));
}

function m(provider: string, modelId: string, reasoning: boolean): RegistryModelView {
	return { provider, modelId, reasoning };
}

/** `registered` backs find() (the registry); `available` backs getAvailable(). */
function registryView(available: RegistryModelView[], registered: RegistryModelView[] = available): RegistryView {
	return {
		available,
		find: (provider, modelId) => registered.find((model) => model.provider === provider && model.modelId === modelId),
	};
}

const ACTIVE_CURSOR = { provider: "cursor", modelId: "gpt-5" };

test("provider/model in registry resolves to a single entry", () => {
	const route = resolveJudgeRoute({ model: "zai/glm-5.3-flash" }, registryView([m("zai", "glm-5.3-flash", true), m("cursor", "gpt-5", false)]), ACTIVE_CURSOR);
	assert.equal(route.entries.length, 1);
	assert.deepEqual(route.entries[0], { provider: "zai", modelId: "glm-5.3-flash" });
	assert.equal(route.source, "user");
	assert.deepEqual(route.notes, []);
});

test("thinking is attached when the resolved model has reasoning: true", () => {
	const route = resolveJudgeRoute({ model: "zai/glm-5.3-flash", thinking: "low" }, registryView([m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries[0], { provider: "zai", modelId: "glm-5.3-flash", thinking: "low" });
	assert.deepEqual(route.notes, []);
});

test("provider/model not in registry but available is kept as a candidate with a note", () => {
	const route = resolveJudgeRoute({ model: "ghost/g-1" }, registryView([m("ghost", "g-1", false)], [m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries, [{ provider: "ghost", modelId: "g-1" }]);
	assert.ok(route.notes.some((note) => note === "ghost/g-1: not in registry"));
	assert.equal(route.entries[0].thinking, undefined);
});

test("provider/model neither in registry nor available is dropped, chain empty falls back", () => {
	const route = resolveJudgeRoute({ model: "ghost/g-1" }, registryView([m("zai", "glm-5.3-flash", true)], [m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries, []);
	assert.equal(route.source, "none");
	assert.ok(route.notes.includes("ghost/g-1: not in registry"));
	assert.ok(route.notes.includes("ghost/g-1: not available either; dropped"));
	assert.ok(route.notes.includes("no judge model could be resolved; using the active model"));
});

test("bare id: same provider first, base providers before numbered aliases, registry order within ranks", () => {
	const available = [
		m("zai", "glm-5.3-flash", true),
		m("cursor-account-2", "glm-5.3-flash", false),
		m("cursor", "glm-5.3-flash", false),
		m("cursor-account-3", "glm-5.3-flash", false),
	];
	const route = resolveJudgeRoute({ model: "glm-5.3-flash" }, registryView(available), ACTIVE_CURSOR);
	assert.deepEqual(
		route.entries.map((entry) => entry.provider),
		["cursor", "zai", "cursor-account-2", "cursor-account-3"],
	);
	// Every available candidate becomes a chain entry (account failover).
	assert.equal(route.entries.length, 4);
});

test("bare id: alias whose base is not among candidates is not deprioritized", () => {
	const available = [m("openai-codex-account-2", "glm-5.3-flash", false), m("zai", "glm-5.3-flash", true)];
	const route = resolveJudgeRoute({ model: "glm-5.3-flash" }, registryView(available), { provider: "zai", modelId: "glm-5.3-flash" });
	assert.deepEqual(
		route.entries.map((entry) => entry.provider),
		["zai", "openai-codex-account-2"],
	);
});

test("array chain keeps the given order; broken entries are skipped with notes", () => {
	const available = [m("zai", "glm-5.3-flash", true), m("cursor", "gpt-5", false)];
	const route = resolveJudgeRoute(
		{ model: ["no-such-provider/foo", "zai/glm-5.3-flash", "cursor/gpt-5"] },
		registryView(available),
		ACTIVE_CURSOR,
	);
	assert.deepEqual(route.entries, [
		{ provider: "zai", modelId: "glm-5.3-flash" },
		{ provider: "cursor", modelId: "gpt-5" },
	]);
	assert.ok(route.notes.includes("no-such-provider/foo: not in registry"));
	assert.ok(route.notes.includes("no-such-provider/foo: not available either; dropped"));
});

test("missing model → note + upstream fallback", () => {
	const route = resolveJudgeRoute({}, registryView([m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries, []);
	assert.equal(route.source, "none");
	assert.deepEqual(route.notes, ["no judge model configured; using the active model"]);
});

test("empty model array → fallback with note", () => {
	const route = resolveJudgeRoute({ model: [] }, registryView([m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries, []);
	assert.equal(route.source, "none");
	assert.ok(route.notes.includes("no judge model configured; using the active model"));
});

test("invalid thinking value → note, no thinking on the entry", () => {
	const route = resolveJudgeRoute({ model: "zai/glm-5.3-flash", thinking: "bogus" }, registryView([m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries, [{ provider: "zai", modelId: "glm-5.3-flash" }]);
	assert.equal(route.notes.length, 1);
	assert.match(route.notes[0], /thinking "bogus" is not one of off\|minimal\|low\|medium\|high\|xhigh\|max; ignored/);
});

test("thinking on a model without reasoning → ignored with a note", () => {
	const route = resolveJudgeRoute({ model: "cursor/gpt-5", thinking: "low" }, registryView([m("cursor", "gpt-5", false)]), ACTIVE_CURSOR);
	assert.deepEqual(route.entries, [{ provider: "cursor", modelId: "gpt-5" }]);
	assert.deepEqual(route.notes, ["thinking low ignored: cursor/gpt-5 has no reasoning"]);
});

test("sourceHint propagates the config origin", () => {
	const route = resolveJudgeRoute({ model: "zai/glm-5.3-flash" }, registryView([m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR, "project");
	assert.equal(route.source, "project");
});

test("deepMerge merges nested plain objects, override wins on leaves", () => {
	assert.deepEqual(deepMerge({ judge: { model: "a/b", thinking: "low" }, debug: false }, { judge: { thinking: "high" } }), {
		judge: { model: "a/b", thinking: "high" },
		debug: false,
	});
});

test("project override deep-merges over user config; source follows where model came from", () => {
	const root = scratch();
	const agent = scratch();
	try {
		mkdirSync(join(root, ".pi"), { recursive: true });
		writeFileSync(join(agent, USER_CONFIG_FILE), JSON.stringify({ judge: { model: "zai/glm-5.3-flash", thinking: "low" }, debug: false }));
		writeFileSync(join(root, PROJECT_CONFIG_FILE), JSON.stringify({ judge: { thinking: "high" } }));

		const merged = readJudgeConfig(root, agent);
		assert.equal(merged.source, "user"); // project only overrode thinking
		assert.deepEqual(merged.config.judge, { model: "zai/glm-5.3-flash", thinking: "high" });
		assert.equal(merged.error, undefined);

		writeFileSync(join(root, PROJECT_CONFIG_FILE), JSON.stringify({ judge: { model: ["cursor/gpt-5"] } }));
		const overridden = readJudgeConfig(root, agent);
		assert.equal(overridden.source, "project");
		assert.deepEqual(overridden.config.judge?.model, ["cursor/gpt-5"]);
		assert.equal(overridden.config.judge?.thinking, "low");
		assert.equal(overridden.config.debug, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	}
});

test("missing files → no config, no error", () => {
	const root = scratch();
	const agent = scratch();
	try {
		const loaded = readJudgeConfig(root, agent);
		assert.deepEqual(loaded.config, {});
		assert.equal(loaded.source, "none");
		assert.equal(loaded.error, undefined);
		assert.ok(loaded.userPath.endsWith(USER_CONFIG_FILE));
		assert.ok(loaded.projectPath.endsWith(PROJECT_CONFIG_FILE));
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	}
});

test("invalid JSON → error surfaced, config falls back to upstream behaviour", () => {
	const root = scratch();
	const agent = scratch();
	try {
		writeFileSync(join(agent, USER_CONFIG_FILE), "{ not json");
		const loaded = readJudgeConfig(root, agent);
		assert.deepEqual(loaded.config, {});
		assert.equal(loaded.source, "none");
		assert.match(loaded.error ?? "", new RegExp(USER_CONFIG_FILE));
		assert.match(loaded.error ?? "", /Expected|JSON|position/i);
		writeFileSync(join(agent, USER_CONFIG_FILE), "42"); // valid JSON, but not an object
		const nonObject = readJudgeConfig(root, agent);
		assert.deepEqual(nonObject.config, {});
		assert.match(nonObject.error ?? "", /not a JSON object/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(agent, { recursive: true, force: true });
	}
});

/** Fake pi ModelRegistry: models are plain objects shaped like pi-ai Models ({provider, id}); ctx.model is the REAL Model object. */
function fakeRegistry(models: Array<{ provider: string; id: string; reasoning: boolean }>) {
	const calls: Array<{ model: unknown; options: unknown; context: unknown }> = [];
	const errors = new Map<string, string>();
	/** Resolved-but-failed AssistantMessages (pi-ai resolves provider errors instead of rejecting). */
	const failures = new Map<string, { stopReason: string; errorMessage?: string }>();
	let successReply = "{\"action\":\"create\",\"name\":\"x\",\"reason\":\"y\"}";
	const ctx: JudgeContextLike = {
		// The REAL pi Model shape: `id`, not `modelId` (reading modelId here once produced "cursor/undefined" labels).
		model: { provider: "cursor", id: "gpt-5", reasoning: false },
		modelRegistry: {
			find: (provider, modelId) => models.find((model) => model.provider === provider && model.id === modelId) ?? undefined,
			getAvailable: () => models,
			complete: async (model, context, options) => {
				calls.push({ model, context, options });
				return { content: [{ type: "text", text: successReply }] };
			},
			streamSimple: (model, context, options) => ({
				result: async () => {
					calls.push({ model, context, options });
					const key = `${(model as { provider: string }).provider}/${(model as { id: string }).id}`;
					const failure = failures.get(key);
					if (failure) {
						return {
							content: [{ type: "text", text: successReply }],
							stopReason: failure.stopReason,
							...(failure.errorMessage ? { errorMessage: failure.errorMessage } : {}),
						};
					}
					const error = errors.get(key);
					if (error) throw new Error(error);
					return { content: [{ type: "text", text: successReply }] };
				},
			}),
		},
	};
	return { ctx, calls, errors, failures, setReply: (reply: string) => { successReply = reply; } };
}

test("judgeWithRoute tries entries in order via streamSimple, passing reasoning only when set", async () => {
	const fake = fakeRegistry([
		{ provider: "zai", id: "glm-5.3-flash", reasoning: true },
		{ provider: "cursor", id: "gpt-5", reasoning: false },
	]);
	fake.errors.set("zai/glm-5.3-flash", "boom one");
	const route: JudgeRoute = {
		entries: [
			{ provider: "zai", modelId: "glm-5.3-flash", thinking: "low" },
			{ provider: "cursor", modelId: "gpt-5" },
		],
		source: "user",
		notes: [],
	};
	const outcome = await judgeWithRoute(fake.ctx, route, "JUDGE");
	assert.equal(outcome.reply, "{\"action\":\"create\",\"name\":\"x\",\"reason\":\"y\"}");
	assert.equal(fake.calls.length, 2);
	assert.deepEqual((fake.calls[0].options as { reasoning?: string }).reasoning, "low");
	assert.equal(fake.calls[1].options, undefined);
	assert.deepEqual(
		outcome.attempts.map((attempt) => ({ model: attempt.model, ok: attempt.ok, via: attempt.via, error: attempt.error })),
		[
			{ model: "zai/glm-5.3-flash", ok: false, via: "streamSimple", error: "boom one" },
			{ model: "cursor/gpt-5", ok: true, via: "streamSimple", error: undefined },
		],
	);
	assert.equal(outcome.usedThinking, undefined); // success happened on an entry without thinking
});

test("usedThinking reports the level applied by the successful entry", async () => {
	const fake = fakeRegistry([{ provider: "zai", id: "glm-5.3-flash", reasoning: true }]);
	const route: JudgeRoute = { entries: [{ provider: "zai", modelId: "glm-5.3-flash", thinking: "high" }], source: "user", notes: [] };
	const outcome = await judgeWithRoute(fake.ctx, route, "JUDGE");
	assert.equal(outcome.usedThinking, "high");
	assert.deepEqual(fake.calls[0].options, { reasoning: "high" });
});

test("judgeWithRoute: all entries failing throws the joined attempts and carries them for the debug log", async () => {
	const fake = fakeRegistry([
		{ provider: "zai", id: "glm-5.3-flash", reasoning: true },
		{ provider: "cursor", id: "gpt-5", reasoning: false },
	]);
	fake.errors.set("zai/glm-5.3-flash", "boom one");
	fake.errors.set("cursor/gpt-5", "boom two");
	const route: JudgeRoute = {
		entries: [
			{ provider: "zai", modelId: "glm-5.3-flash", thinking: "low" },
			{ provider: "cursor", modelId: "gpt-5" },
		],
		source: "user",
		notes: [],
	};
	await assert.rejects(
		judgeWithRoute(fake.ctx, route, "JUDGE"),
		(error: unknown) => {
			const judgeError = error as Error & { judgeAttempts?: unknown[] };
			assert.match(judgeError.message, /zai\/glm-5\.3-flash: boom one; cursor\/gpt-5: boom two/);
			assert.equal(judgeError.judgeAttempts?.length, 2);
			return true;
		},
	);
});

test("config-less fallback uses plain complete with NO options", async () => {
	const fake = fakeRegistry([{ provider: "cursor", id: "gpt-5", reasoning: false }]);
	const outcome = await judgeWithActiveModel(fake.ctx, "JUDGE");
	assert.equal(outcome.reply, "{\"action\":\"create\",\"name\":\"x\",\"reason\":\"y\"}");
	assert.equal(fake.calls.length, 1);
	assert.equal(fake.calls[0].options, undefined);
	assert.deepEqual(outcome.attempts, [{ model: "cursor/gpt-5", via: "complete", ok: true, ms: outcome.attempts[0].ms }]);
	assert.equal(outcome.usedThinking, undefined);
});

test("config-less fallback failure carries the attempt", async () => {
	const fake = fakeRegistry([{ provider: "cursor", id: "gpt-5", reasoning: false }]);
	fake.ctx.modelRegistry.complete = async () => {
		throw new Error("offline");
	};
	await assert.rejects(
		judgeWithActiveModel(fake.ctx, "JUDGE"),
		(error: unknown) => {
			assert.match((error as Error).message, /cursor\/gpt-5: offline/);
			assert.equal((error as Error & { judgeAttempts?: unknown[] }).judgeAttempts?.length, 1);
			return true;
		},
	);
});

test("appendJudgeDebugLog writes one JSON line, file mode 0600", () => {
	const dir = scratch();
	try {
		const path = join(dir, "auto-skill.log");
		appendJudgeDebugLog(path, {
			ts: 1_700_000_000_000,
			project: "/repo",
			route: [{ provider: "zai", modelId: "glm-5.3-flash", thinking: "low" }],
			source: "user",
			attempts: [{ model: "zai/glm-5.3-flash", via: "streamSimple", reasoning: "low", ok: true, ms: 12 }],
			verdict: { action: "create", name: "deploy-staging", reason: "repeated procedure" },
			replyHead: "abc",
		});
		const raw = readFileSync(path, "utf8");
		const lines = raw.split("\n");
		assert.equal(lines.length, 2); // one record + trailing newline
		const record = JSON.parse(lines[0]);
		assert.equal(record.project, "/repo");
		assert.equal(record.source, "user");
		assert.equal(record.route[0].provider, "zai");
		assert.equal(record.attempts[0].via, "streamSimple");
		assert.equal(record.attempts[0].reasoning, "low");
		assert.equal(record.verdict.name, "deploy-staging");
		assert.equal(record.replyHead, "abc");
		assert.equal(statSync(path).mode & 0o777, 0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("account alias helpers", () => {
	assert.equal(isAccountAlias("cursor-account-2"), true);
	assert.equal(isAccountAlias("cursor"), false);
	assert.equal(isAccountAlias("zai"), false);
	assert.equal(baseProvider("cursor-account-2"), "cursor");
	assert.equal(baseProvider("zai"), "zai");
	assert.equal(baseProvider("openai-codex-account-2"), "openai-codex");
});

test("THINKING_LEVELS matches pi's ThinkingLevel union", () => {
	assert.deepEqual(THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

// ---- Provider failures resolved as AssistantMessages count as FAILED attempts (not verdicts) ----

test("resolved stopReason:'error' message is a FAILED attempt; the chain continues", async () => {
	const fake = fakeRegistry([
		{ provider: "zai", id: "glm-5.3-flash", reasoning: true },
		{ provider: "cursor", id: "gpt-5", reasoning: false },
	]);
	fake.failures.set("zai/glm-5.3-flash", { stopReason: "error", errorMessage: "provider down" });
	const route: JudgeRoute = {
		entries: [
			{ provider: "zai", modelId: "glm-5.3-flash", thinking: "low" },
			{ provider: "cursor", modelId: "gpt-5" },
		],
		source: "user",
		notes: [],
	};
	const outcome = await judgeWithRoute(fake.ctx, route, "JUDGE");
	assert.equal(fake.calls.length, 2);
	assert.equal(outcome.reply, "{\"action\":\"create\",\"name\":\"x\",\"reason\":\"y\"}");
	assert.equal(outcome.attempts[0].model, "zai/glm-5.3-flash");
	assert.equal(outcome.attempts[0].ok, false);
	assert.equal(outcome.attempts[0].via, "streamSimple");
	assert.equal(outcome.attempts[0].errorKind, "stopReason:error");
	assert.equal(outcome.attempts[0].error, "provider down");
	assert.equal(outcome.attempts[1].ok, true);
});

test("resolved stopReason:'aborted' message is a FAILED attempt; the chain continues", async () => {
	const fake = fakeRegistry([
		{ provider: "zai", id: "glm-5.3-flash", reasoning: true },
		{ provider: "cursor", id: "gpt-5", reasoning: false },
	]);
	fake.failures.set("zai/glm-5.3-flash", { stopReason: "aborted" });
	const route: JudgeRoute = {
		entries: [{ provider: "zai", modelId: "glm-5.3-flash" }, { provider: "cursor", modelId: "gpt-5" }],
		source: "user",
		notes: [],
	};
	const outcome = await judgeWithRoute(fake.ctx, route, "JUDGE");
	assert.equal(outcome.attempts[0].ok, false);
	assert.equal(outcome.attempts[0].errorKind, "stopReason:aborted");
	assert.equal(outcome.attempts[0].error, undefined); // no errorMessage on the message
	assert.equal(outcome.attempts[1].ok, true);
});

test("resolved message with errorMessage and stopReason:'stop' is a FAILED attempt", async () => {
	const fake = fakeRegistry([{ provider: "cursor", id: "gpt-5", reasoning: false }]);
	fake.failures.set("cursor/gpt-5", { stopReason: "stop", errorMessage: "upstream said no" });
	const route: JudgeRoute = { entries: [{ provider: "cursor", modelId: "gpt-5" }], source: "user", notes: [] };
	await assert.rejects(judgeWithRoute(fake.ctx, route, "JUDGE"), (error: unknown) => {
		const judgeError = error as Error & { judgeAttempts?: Array<{ errorKind?: string; error?: string }> };
		assert.match(judgeError.message, /cursor\/gpt-5: upstream said no/);
		assert.equal(judgeError.judgeAttempts?.length, 1);
		assert.equal(judgeError.judgeAttempts?.[0]?.errorKind, "errorMessage");
		assert.equal(judgeError.judgeAttempts?.[0]?.error, "upstream said no");
		return true;
	});
});

test("judgeWithActiveModel: resolved failure message is a FAILED attempt", async () => {
	const fake = fakeRegistry([{ provider: "cursor", id: "gpt-5", reasoning: false }]);
	fake.ctx.modelRegistry.complete = async () => ({
		content: [{ type: "text", text: "ignored" }],
		stopReason: "error",
		errorMessage: "provider down",
	});
	await assert.rejects(judgeWithActiveModel(fake.ctx, "JUDGE"), (error: unknown) => {
		const judgeError = error as Error & { judgeAttempts?: Array<{ errorKind?: string; error?: string }> };
		assert.match(judgeError.message, /cursor\/gpt-5: stopReason:error: provider down/);
		assert.equal(judgeError.judgeAttempts?.length, 1);
		assert.equal(judgeError.judgeAttempts?.[0]?.errorKind, "stopReason:error");
		assert.equal(judgeError.judgeAttempts?.[0]?.error, "provider down");
		return true;
	});
});

// ---- The active-model label must read the real Model object's `id` field ----

test("active-model label uses the real Model object's `id` field (not modelId)", async () => {
	const fake = fakeRegistry([{ provider: "cursor", id: "gpt-6.2-sol", reasoning: false }]);
	fake.ctx.model = { provider: "openai-codex", id: "gpt-6.2-sol", reasoning: false };
	const outcome = await judgeWithActiveModel(fake.ctx, "JUDGE");
	assert.deepEqual(outcome.attempts, [{ model: "openai-codex/gpt-6.2-sol", via: "complete", ok: true, ms: outcome.attempts[0].ms }]);
});

// ---- Thinking clamping (mirrors pi-ai clampThinkingLevel) ----

test("clampJudgeThinking mirrors pi-ai: off without reasoning, up-then-down search", () => {
	assert.equal(clampJudgeThinking(undefined, "low"), "off");
	assert.equal(clampJudgeThinking({ reasoning: false }, "high"), "off");
	assert.equal(clampJudgeThinking({ reasoning: true }, "low"), "low"); // no map → off..high supported
	assert.equal(clampJudgeThinking({ reasoning: true }, "xhigh"), "high"); // xhigh/max need a map entry → search down
	assert.equal(
		clampJudgeThinking({ reasoning: true, thinkingLevelMap: { low: "high", high: null, medium: "medium" } }, "high"),
		"medium",
	); // high mapped null → excluded → search down
	assert.equal(
		clampJudgeThinking({ reasoning: true, thinkingLevelMap: { low: "high", high: null, medium: "medium" } }, "low"),
		"low",
	);
	assert.equal(clampJudgeThinking({ reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }, "xhigh"), "xhigh");
});

test("a thinking level the model cannot do is clamped; the outcome reports requested + applied", async () => {
	const fake = fakeRegistry([{ provider: "zai", id: "glm-5.3-flash", reasoning: true }]);
	const route: JudgeRoute = { entries: [{ provider: "zai", modelId: "glm-5.3-flash", thinking: "xhigh" }], source: "user", notes: [] };
	const outcome = await judgeWithRoute(fake.ctx, route, "JUDGE");
	assert.deepEqual(fake.calls[0].options, { reasoning: "high" }); // the APPLIED level is sent
	assert.equal(outcome.usedThinking, "high");
	assert.equal(outcome.requestedThinking, "xhigh");
	assert.equal(outcome.attempts[0].reasoning, "xhigh");
	assert.equal(outcome.attempts[0].thinkingApplied, "high");
});

// ---- Debug-log hygiene ----

test("sanitizeLogText: first line, whitespace-collapsed, key/token redaction, truncation", () => {
	assert.equal(sanitizeLogText("first line\nsecond line", 500), "first line");
	assert.equal(sanitizeLogText("a   b\tc", 500), "a b c");
	assert.equal(sanitizeLogText("key sk-abc123def456ghi789 end", 500), "key [REDACTED] end");
	assert.equal(sanitizeLogText("auth Bearer eyJhbGciOiJIUzI1NjQ9 end", 500), "auth Bearer [REDACTED] end");
	assert.equal(sanitizeLogText("salt MWZhN2I5Y2M4ZGQ3YTllMjI0ZjA0OGQxNGIz end", 500), "salt [REDACTED] end");
	assert.equal(sanitizeLogText("wrote /home/example/.pi/agent/auto-skill.log", 500), "wrote /home/example/.pi/agent/auto-skill.log");
	const truncated = sanitizeLogText("word ".repeat(50), 160);
	assert.equal(truncated.length, 160);
	assert.ok(truncated.endsWith("…"));
});

test("sanitizeLogText: secret-like key=value and JSON forms are redacted; plain paths survive", () => {
	assert.equal(sanitizeLogText("password=short-secret", 500), "password=[REDACTED]");
	assert.equal(sanitizeLogText("token: abc123", 500), "token: [REDACTED]");
	assert.equal(sanitizeLogText('{"apiKey": "abc"} done', 500), '{"apiKey": [REDACTED]} done');
	assert.equal(sanitizeLogText("USER_TOKEN=zz end", 500), "USER_TOKEN=[REDACTED] end");
	assert.equal(sanitizeLogText("clientSecret='zz'", 500), "clientSecret=[REDACTED]");
	assert.equal(sanitizeLogText("session=abc,token=def", 500), "session=[REDACTED],token=[REDACTED]");
	// Bearer is redacted first, so `Authorization: Bearer …` cannot leak the credential after it.
	assert.equal(sanitizeLogText("Authorization: Bearer abc123", 500), "Authorization: [REDACTED] [REDACTED]");
	// Key=value / JSON forms only: a path containing a secret-like key name is NOT mangled.
	assert.equal(sanitizeLogText("reading /home/user/.config/app/token.json", 500), "reading /home/user/.config/app/token.json");
});

test("appendJudgeDebugLog keeps mode 0600 on every write, not only on create", () => {
	const dir = scratch();
	try {
		const path = join(dir, "auto-skill.log");
		appendJudgeDebugLog(path, { ts: 1, project: "/r", route: [], source: "none", attempts: [], verdict: null, replyHead: "" });
		assert.equal(statSync(path).mode & 0o777, 0o600);
		chmodSync(path, 0o644); // simulate a wider permission from another writer
		appendJudgeDebugLog(path, { ts: 2, project: "/r", route: [], source: "none", attempts: [], verdict: null, replyHead: "" });
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0).length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- Config schema validation ----

test("validateConfigSchema: wrong types surface a single '<path>: <message>' problem", () => {
	assert.equal(validateConfigSchema({}), undefined);
	assert.equal(validateConfigSchema({ judge: { model: ["a", "b"], thinking: "low", fallback: true } }), undefined);
	assert.equal(validateConfigSchema([]), "(root): expected an object");
	assert.equal(validateConfigSchema("x"), "(root): expected an object");
	assert.equal(validateConfigSchema({ debug: "yes" }), "debug: expected boolean");
	assert.equal(validateConfigSchema({ judge: { model: 42 } }), "judge.model: expected a string or a non-empty array of strings");
	assert.equal(validateConfigSchema({ judge: { model: [] } }), "judge.model: expected a string or a non-empty array of strings");
	assert.equal(validateConfigSchema({ judge: { thinking: 5 } }), "judge.thinking: expected a string");
	assert.equal(validateConfigSchema({ judge: { fallback: "yes" } }), "judge.fallback: expected a boolean");
	// byProvider entry problems are resolution warnings, NOT schema failures
	assert.equal(validateConfigSchema({ judge: { byProvider: { zai: 42 } } }), undefined);
});

// ---- Per-provider judge routes (judge.byProvider) ----

test("byProvider: base-provider key matches numbered account aliases (shorthand string)", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", thinking: "low", byProvider: { "openai-codex": "openai-codex/gpt-6.1-terra" } };
	const picked = resolveJudgeConfigForModel(judge, "openai-codex-account-2");
	assert.equal(picked.byProviderKey, "openai-codex");
	assert.equal(picked.route.model, "openai-codex/gpt-6.1-terra");
	assert.equal(picked.route.thinking, "low"); // inherited from the top level
	assert.deepEqual(picked.warnings, []);
});

test("byProvider: plain (non-alias) provider matches too; array shorthand", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: { zai: ["zai/glm-5.3-flash", "cursor/gpt-5"] } };
	const picked = resolveJudgeConfigForModel(judge, "zai");
	assert.equal(picked.byProviderKey, "zai");
	assert.deepEqual(picked.route.model, ["zai/glm-5.3-flash", "cursor/gpt-5"]);
});

test("byProvider: object entry overrides per-field, missing fields inherit the top level", () => {
	const judge: JudgeConfig = {
		model: "glm-5.3-flash",
		thinking: "low",
		fallback: true,
		byProvider: { "openai-codex": { model: ["openai-codex/gpt-6.1-terra"], fallback: false } },
	};
	const picked = resolveJudgeConfigForModel(judge, "openai-codex-account-2");
	assert.equal(picked.byProviderKey, "openai-codex");
	assert.deepEqual(picked.route.model, ["openai-codex/gpt-6.1-terra"]);
	assert.equal(picked.route.thinking, "low"); // inherited
	assert.equal(picked.route.fallback, false); // overridden
});

test("byProvider: no entry for this provider → default route, no warnings", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: { "openai-codex": { model: "x/y" } } };
	const picked = resolveJudgeConfigForModel(judge, "zai");
	assert.equal(picked.byProviderKey, undefined);
	assert.equal(picked.route.model, "glm-5.3-flash");
	assert.deepEqual(picked.warnings, []);
});

test("byProvider: invalid entry ignored with a warning; default route still used", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: { zai: 42 } };
	const picked = resolveJudgeConfigForModel(judge, "zai");
	assert.equal(picked.byProviderKey, undefined);
	assert.equal(picked.route.model, "glm-5.3-flash");
	assert.deepEqual(picked.warnings, ["judge.byProvider.zai is invalid (expected a string, an array of strings, or an object); entry ignored"]);
});

test("byProvider: wrong byProvider type → treated as absent with a warning", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: "nope" };
	const picked = resolveJudgeConfigForModel(judge, "zai");
	assert.equal(picked.byProviderKey, undefined);
	assert.equal(picked.route.model, "glm-5.3-flash");
	assert.deepEqual(picked.warnings, ["judge.byProvider is not an object; ignored"]);
});

test("byProvider: unknown keys in an object entry make the entry invalid", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: { zai: { model: "zai/g", junk: 1 } } };
	const picked = resolveJudgeConfigForModel(judge, "zai");
	assert.equal(picked.byProviderKey, undefined);
	assert.match(picked.warnings[0] ?? "", /unknown key\(s\) junk/);
});

test("byProvider: no active provider → default route", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: { zai: "zai/g" } };
	const picked = resolveJudgeConfigForModel(judge, undefined);
	assert.equal(picked.byProviderKey, undefined);
	assert.equal(picked.route.model, "glm-5.3-flash");
});

test("byProvider route composes with resolveJudgeRoute (thinking attached for that entry)", () => {
	const judge: JudgeConfig = { model: "glm-5.3-flash", byProvider: { "openai-codex": { model: ["openai-codex/gpt-6.1-terra"], thinking: "low" } } };
	const picked = resolveJudgeConfigForModel(judge, "openai-codex-account-2");
	const registry = registryView([
		m("openai-codex", "gpt-6.1-terra", true),
		m("zai", "glm-5.3-flash", true),
	]);
	const route = resolveJudgeRoute(picked.route, registry, ACTIVE_CURSOR, "user");
	assert.deepEqual(route.entries, [{ provider: "openai-codex", modelId: "gpt-6.1-terra", thinking: "low" }]);
});

// ---- JudgeRoute carries the RESOLVED fallback (byProvider override wins; undefined = enabled) ----

function routeFor(judge: JudgeConfig, activeProvider: string): JudgeRoute {
	const picked = resolveJudgeConfigForModel(judge, activeProvider);
	return resolveJudgeRoute(picked.route, registryView([m("zai", "glm-5.3-flash", true), m("cursor", "gpt-5", false)]), ACTIVE_CURSOR, "user");
}

test("resolved fallback: byProvider object entry {fallback:false} lands on the route", () => {
	const route = routeFor({ model: "glm-5.3-flash", byProvider: { zai: { model: "zai/glm-5.3-flash", fallback: false } } }, "zai");
	assert.equal(route.entries.length, 1);
	assert.equal(route.fallback, false);
});

test("resolved fallback: byProvider {fallback:true} overrides a top-level fallback:false", () => {
	const route = routeFor(
		{ model: "glm-5.3-flash", fallback: false, byProvider: { zai: { model: "zai/glm-5.3-flash", fallback: true } } },
		"zai",
	);
	assert.equal(route.fallback, true);
});

test("resolved fallback: nothing configured → undefined (fallback enabled)", () => {
	const route = routeFor({ model: "zai/glm-5.3-flash" }, "zai");
	assert.equal(route.fallback, undefined);
});

test("resolved fallback: top-level false survives a shorthand byProvider entry and an empty chain", () => {
	// Shorthand string/array entries have no fallback key → the top-level false is inherited.
	assert.equal(routeFor({ model: "glm-5.3-flash", fallback: false, byProvider: { zai: "zai/glm-5.3-flash" } }, "zai").fallback, false);
	// Even an unresolvable chain carries it: index.ts checks route.fallback after a chain failure.
	const empty = resolveJudgeRoute({ model: "ghost/g-1", fallback: false }, registryView([m("zai", "glm-5.3-flash", true)]), ACTIVE_CURSOR);
	assert.equal(empty.entries.length, 0);
	assert.equal(empty.fallback, false);
});

// ---- Item 12: configurable minimum bar ----

test("resolveBarConfig defaults match the previous hardcoded behaviour", () => {
	assert.deepEqual(resolveBarConfig(undefined).bar, DEFAULT_BAR);
	assert.deepEqual(resolveBarConfig(undefined).bar, { minToolCalls: 5, ignoreTools: [] });
	assert.deepEqual(resolveBarConfig(undefined).warnings, []);
	assert.deepEqual(resolveBarConfig({}).bar, { minToolCalls: 5, ignoreTools: [] });
});

test("resolveBarConfig keeps a raised minToolCalls and ignoreTools", () => {
	const { bar, warnings } = resolveBarConfig({ minToolCalls: 9, ignoreTools: ["subagent"] });
	assert.deepEqual(bar, { minToolCalls: 9, ignoreTools: ["subagent"] });
	assert.deepEqual(warnings, []);
});

test("countBarToolCalls filters by prefix, case-sensitive", () => {
	assert.equal(countBarToolCalls(["subagent_status", "subagent", "bash", "read"], ["subagent"]), 2);
	assert.equal(countBarToolCalls(["bash"], []), 1);
	assert.equal(countBarToolCalls(["Subagent_status"], ["subagent"]), 1); // case-sensitive: no match
	assert.equal(countBarToolCalls(["edit", "write", "bash"], ["ed", "wr"]), 1);
});

test("resolveBarConfig rejects wrong types entry-by-entry with warnings", () => {
	const notObject = resolveBarConfig("nope");
	assert.deepEqual(notObject.bar, DEFAULT_BAR);
	assert.deepEqual(notObject.warnings, ["bar is not an object; ignored"]);

	for (const bad of [0, -1, 1.5, "3", null]) {
		const { bar, warnings } = resolveBarConfig({ minToolCalls: bad });
		assert.equal(bar.minToolCalls, 5, `minToolCalls ${JSON.stringify(bad)} falls back`);
		assert.deepEqual(warnings, ["bar.minToolCalls: expected an integer >= 1; default 5 used"]);
	}

	for (const bad of ["subagent", ["", "x"], [3], 5]) {
		const { bar, warnings } = resolveBarConfig({ ignoreTools: bad });
		assert.deepEqual(bar.ignoreTools, [], `ignoreTools ${JSON.stringify(bad)} falls back`);
		assert.deepEqual(warnings, ["bar.ignoreTools: expected an array of non-empty strings; default [] used"]);
	}
});

test("a valid bar field survives an invalid sibling", () => {
	const { bar, warnings } = resolveBarConfig({ minToolCalls: 7, ignoreTools: 42 });
	assert.deepEqual(bar, { minToolCalls: 7, ignoreTools: [] });
	assert.deepEqual(warnings, ["bar.ignoreTools: expected an array of non-empty strings; default [] used"]);
});

// ---- Compounded secret-like keys + log rotation ----

test("sanitizeLogText redacts compound secret keys (secret_key=, refresh_token=); plain paths still survive", () => {
	assert.equal(sanitizeLogText("secret_key=hunter2 end", 500), "secret_key=[REDACTED] end");
	assert.equal(sanitizeLogText("refresh_token=abc end", 500), "refresh_token=[REDACTED] end");
	assert.equal(sanitizeLogText('"private_key": "-----BEGIN"', 500), '"private_key": [REDACTED]');
	assert.equal(sanitizeLogText("reading /home/user/.config/app/token.json", 500), "reading /home/user/.config/app/token.json");
	// Secret-word-prefixed non-secrets keep their value (the remainder must start with a separator).
	assert.equal(sanitizeLogText("tokenizer=bpe cookieConsent=true session_id=42", 500), "tokenizer=bpe cookieConsent=true session_id=[REDACTED]");
});

test("appendJudgeDebugLog rotates to <path>.1 once maxBytes is exceeded", () => {
	const dir = scratch();
	try {
		const path = join(dir, "auto-skill.log");
		const record = { ts: 1, project: "/r", route: [], source: "none" as const, attempts: [], verdict: null, replyHead: "" };
		appendJudgeDebugLog(path, record, 64);
		appendJudgeDebugLog(path, record, 64);
		const lines = (p: string) => readFileSync(p, "utf8").split("\n").filter((l) => l.length > 0).length;
		assert.equal(lines(`${path}.1`), 1, "the oversized log moved to .1");
		assert.equal(lines(path), 1, "a fresh log started after rotation");
		assert.equal(statSync(path).mode & 0o777, 0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
