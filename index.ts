/**
 * @fahrizkyputra/pi-auto-skill (local patched copy) — after a task, propose turning
 * it into a project skill, written with writing-great-skills and reviewed before saving.
 *
 * Local changes vs upstream 0.3.1:
 * - the judge's model, thinking level and per-provider routes come from a config file
 *   (see src/judge-route.ts and README.md);
 * - a process-wide guard keeps a second loaded copy of this extension idle, so the
 *   judge and the propose_skill tool can never end up in different copies.
 */

import { existsSync, readFileSync } from "node:fs";
import { Type } from "typebox";
import { Box, Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AutoSkillController, reviewUI, type AutoSkillHost } from "./src/controller.ts";
import { readState, writeState } from "./src/project-state.ts";
import { clip, computeRecurrence, describeCall, loadReferenceSkill, HINT_GUIDELINE, HINT_TOOL, PROPOSE_TOOL, recordVerification, RecoveryEvidence, savedBlock, type TaskDigest } from "./src/prompts.ts";
import { listProjectSkills, projectRoot, saveSkill, skillReadName, skillsDir } from "./src/skill-files.ts";
import { skillReadCounts } from "./src/critic.ts";
import { claimInstance } from "./src/instance-guard.ts";
import { CHILD_FLAG, isMarkedSubagent } from "./src/subagent-flag.ts";
import {
	appendJudgeDebugLog,
	applyVerdictToRecord,
	debugLogPath,
	type BarConfig,
	countBarToolCalls,
	type ConfigSource,
	DEFAULT_BAR,
	DEFAULT_CRITIC,
	type CriticConfig,
	type CriticErrorDebugRecord,
	type JudgeAttempt,
	type JudgeCallOutcome,
	type JudgeDebugRecord,
	type JudgeError,
	type JudgeRoute,
	judgeWithActiveModel,
	judgeWithRoute,
	type LoadedConfig,
	readJudgeConfig,
	REASON_CHARS,
	REPLY_HEAD_CHARS,
	resolveBarConfig,
	resolveCriticConfig,
	resolveJudgeConfigForModel,
	resolveJudgeRoute,
	type RegistryView,
	type RouteEntry,
	sanitizeLogText,
	type SkillReadDebugRecord,
	type ProposalDebugRecord,
	type ThinkingLevel,
	validateConfigSchema,
} from "./src/judge-route.ts";

const SAVED_TYPE = "auto-skill-saved";

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
		.join("");
}

function emptyDigest(request = ""): TaskDigest {
	return {
		request,
		userPrompts: request.trim() && !request.trim().startsWith("/") && !request.startsWith("[auto-skill]") ? [clip(request, 300)] : [],
		steps: [],
		changedFiles: [],
		finalAnswer: "",
		errors: [],
		recovered: false,
		corrections: [],
		verification: [],
		recurrence: { count: 0, examples: [] },
	};
}

export default function autoSkillExtension(pi: ExtensionAPI) {
	// Duplicate-instance guard, BEFORE anything registers: two copies in one process
	// (npm + local) would each register propose_skill, and the judge could run in one
	// copy while the tool answered from the other. pi 1.12 has no API to inspect other
	// extensions' tools, so the first copy claims a process-wide slot instead.
	const claim = claimInstance();
	if (!claim.ok) {
		// ctx.ui exists only inside handlers; a transient self-unsubscribing listener is
		// the earliest chance to warn, and this copy registers nothing else.
		const off = pi.on("session_start", (_event, ctx) => {
			off();
			ctx.ui.notify(`auto-skill: another copy (${claim.holder}) already owns propose_skill; this copy (${claim.self}) stays idle`, "warning");
		});
		return;
	}

	// A subagent inherits the parent's environment; the parent marks itself once loaded.
	// Only a DIRECT child of the marked process counts (see src/subagent-flag.ts).
	const isSubagent = isMarkedSubagent(process.env[CHILD_FLAG], process.pid, process.ppid);

	let digest: TaskDigest = emptyDigest();
	const recoveryByDigest = new WeakMap<TaskDigest, RecoveryEvidence>();
	const recovery = () => {
		let tracker = recoveryByDigest.get(digest);
		if (!tracker) { tracker = new RecoveryEvidence(); recoveryByDigest.set(digest, tracker); }
		return tracker;
	};
	let toolNames: string[] = [];
	// A user prompt that arrived while a run was active ("steer"/"followUp" delivery) marks the
	// follow-up run as a CONTINUATION: the digest is kept and the text becomes a correction.
	let inputDuringRun = false;
	// True once the current digest was handed to the judge (agent_settled → onTaskFinished). A later
	// custom message (no prompt string, e.g. a background-task/delegate notification) then starts a
	// fresh digest instead of continuing the already-judged task.
	let digestJudged = false;
	let writingRun = false;
	let lastCtx: ExtensionContext | undefined;
	let controller: AutoSkillController | undefined;
	// Judge-route bookkeeping for /auto-skill status and the optional debug log.
	// Reset on session_start: status must describe THIS session only.
	let lastJudgeCall: {
		route: JudgeRoute;
		routeSource: string;
		usedThinking?: ThinkingLevel;
		requestedThinking?: ThinkingLevel;
		usedFallback?: boolean;
	} | undefined;
	let pendingDebug: { debug: boolean; record: JudgeDebugRecord } | undefined;
	const sessionNotified = new Set<string>();

	const notifyOnce = (ctx: ExtensionContext, key: string, message: string, type: "info" | "warning" | "error") => {
		if (sessionNotified.has(key)) return;
		sessionNotified.add(key);
		(lastCtx ?? ctx).ui.notify(message, type);
	};

	const buildRegistryView = (ctx: ExtensionContext): RegistryView => ({
		available: ctx.modelRegistry.getAvailable().map((model) => ({
			provider: model.provider,
			modelId: model.id,
			reasoning: model.reasoning === true,
		})),
		find: (provider, modelId) => {
			const found = ctx.modelRegistry.find(provider, modelId);
			return found ? { provider: found.provider, modelId: found.id, reasoning: found.reasoning === true } : undefined;
		},
	});

	const activeModelView = (ctx: ExtensionContext) => (ctx.model ? { provider: ctx.model.provider, modelId: ctx.model.id } : undefined);

	/** Resolves the route for the ACTIVE session model (byProvider override applied) plus the debug-routeSource label. */
	const resolveRoute = (ctx: ExtensionContext, loaded: LoadedConfig): { route: JudgeRoute; routeSource: string; warnings: string[] } => {
		const judgeConfig = loaded.error === undefined ? loaded.config.judge ?? {} : {};
		const active = activeModelView(ctx);
		const picked = resolveJudgeConfigForModel(judgeConfig, active?.provider);
		const route = resolveJudgeRoute(
			picked.route,
			buildRegistryView(ctx),
			active ?? { provider: "", modelId: "" },
			loaded.source !== "none" ? loaded.source : undefined,
		);
		const routeSource = route.entries.length > 0
			? `${route.source}${picked.byProviderKey !== undefined ? `:byProvider:${picked.byProviderKey}` : ""}`
			: "active";
		return { route: { ...route, notes: [...picked.warnings, ...route.notes] }, routeSource, warnings: picked.warnings };
	};

	const flushPendingDebug = (verdict: { action: string; name?: string; reason?: string; signal?: string } | null) => {
		const pending = pendingDebug;
		pendingDebug = undefined;
		if (!pending || !pending.debug) return;
		// replyHead (the raw judge reply) only for unparsable/unusual outcomes; the verdict
		// (action/name/signal/reason, reason sanitized) is applied by applyVerdictToRecord.
		const verbose = verdict === null || (verdict.action !== "create" && verdict.action !== "skip");
		try {
			const record = applyVerdictToRecord(pending.record, verdict);
			appendJudgeDebugLog(debugLogPath(), {
				...record,
				replyHead: verbose ? record.replyHead : "",
			});
		} catch {
			// The debug log must never break judging.
		}
	};

	/** Effective minimum bar for the project (fresh read; invalid configs fall back to the defaults). */
	const effectiveBar = (root: string): BarConfig => {
		const loaded = readJudgeConfig(root);
		if (loaded.error || validateConfigSchema(loaded.config) !== undefined) return { ...DEFAULT_BAR, ignoreTools: [] };
		return resolveBarConfig(loaded.config.bar).bar;
	};

	/** Effective draft-critic config for the project (fresh read; invalid configs fall back to the defaults). */
	const effectiveCriticConfig = (root: string): CriticConfig => {
		const loaded = readJudgeConfig(root);
		if (loaded.error || validateConfigSchema(loaded.config) !== undefined) return { ...DEFAULT_CRITIC };
		return resolveCriticConfig(loaded.config.critic);
	};

	/** True when the (fresh) config enables the debug log; every debug write is gated on this. */
	const debugLogEnabledFor = (root: string): boolean => {
		const loaded = readJudgeConfig(root);
		return loaded.error === undefined && validateConfigSchema(loaded.config) === undefined && loaded.config.debug === true;
	};

	/** Writes a non-judge debug record (proposal diff / skill read / critic error) when debug is on. */
	const logDebugRecord = (root: string, record: ProposalDebugRecord | SkillReadDebugRecord | CriticErrorDebugRecord): void => {
		if (!debugLogEnabledFor(root)) return;
		try {
			appendJudgeDebugLog(debugLogPath(), record);
		} catch {
			// The debug log must never break the flow it observes.
		}
	};

	const hostFor = (ctx: ExtensionContext): AutoSkillHost => {
		const root = projectRoot(ctx.cwd);
		return {
			hasUI: ctx.hasUI,
			isSubagent,
			projectRoot: root,
			skillsDir: skillsDir(root),
			readState: () => readState(root),
			writeState: (state) => writeState(root, state),
			listSkills: () => listProjectSkills(root),
			readSkill: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
			loadReference: () => loadReferenceSkill(),
			bar: () => effectiveBar(root),
			criticConfig: () => effectiveCriticConfig(root),
			critic: async (prompt) => {
				// Fresh read like judge: config edits apply without a restart. Schema-invalid
				// configs resolve against empty (same rule as the judge route).
				const loaded = readJudgeConfig(root);
				const schemaError = validateConfigSchema(loaded.config);
				const effective: LoadedConfig = schemaError === undefined ? loaded : { ...loaded, config: {}, source: "none" };
				const { route } = resolveRoute(ctx, effective);
				const judgeCtx = { model: ctx.model, modelRegistry: ctx.modelRegistry };
				if (route.entries.length === 0) return judgeWithActiveModel(judgeCtx, prompt);
				// The critic is a cheap review pass: thinking low on every route entry that supports it.
				const criticRoute: JudgeRoute = { ...route, entries: route.entries.map((entry) => ({ ...entry, thinking: "low" })) };
				const outcome = await judgeWithRoute(judgeCtx, criticRoute, prompt);
				return outcome.reply;
			},
			onCriticError: (message) => {
				logDebugRecord(root, { ts: Date.now(), project: root, kind: "critic_error", error: sanitizeLogText(message, REASON_CHARS) });
			},
			logProposalEdit: (record) => logDebugRecord(root, record),
			judge: async (prompt) => {
				// Read fresh on every call, so config edits apply without a restart.
				const loaded = readJudgeConfig(root);
				if (loaded.error) {
					notifyOnce(ctx, `config-parse:${loaded.error.split(":")[0] ?? ""}`, `auto-skill: judge config invalid (${loaded.error}); using upstream behaviour (the active model).`, "warning");
				}
				const schemaError = validateConfigSchema(loaded.config);
				if (schemaError) {
					notifyOnce(ctx, `config-schema:${loaded.error ?? schemaError}`, `auto-skill: judge config schema invalid (${schemaError}); using the built-in defaults (the active model).`, "warning");
				}
				// A schema-invalid config must not route with the invalid values: resolve against empty.
				const effective: LoadedConfig = schemaError === undefined ? loaded : { ...loaded, config: {}, source: "none" };
				const { route, routeSource, warnings } = resolveRoute(ctx, effective);
				if (effective.source !== "none" && route.entries.length === 0) {
					notifyOnce(ctx, "judge-unresolved", `auto-skill: judge model from the ${effective.source} config could not be resolved; using the active model.`, "warning");
				}
				// The fallback passes the real Model object to modelRegistry.complete/streamSimple; the plain
				// {provider, modelId} view (activeModelView) is only for route resolution ordering.
				const judgeCtx = { model: ctx.model, modelRegistry: ctx.modelRegistry };
				const debugEnabled = loaded.error === undefined && schemaError === undefined && loaded.config.debug === true;
				const chainAttempts: JudgeAttempt[] = [];
				try {
					let outcome: JudgeCallOutcome;
					let usedFallback = false;
					if (route.entries.length > 0) {
						try {
							outcome = await judgeWithRoute(judgeCtx, route, prompt);
						} catch (chainError) {
							chainAttempts.push(...((chainError as JudgeError).judgeAttempts ?? []));
							// The RESOLVED route's fallback: a byProvider entry can override the top-level switch.
							if (route.fallback === false) throw chainError;
							// An exhausted chain is NOT fatal: fall back to the active model, warning first.
							const failedModels = ((chainError as JudgeError).judgeAttempts ?? []).map((attempt) => attempt.model).join(", ");
							notifyOnce(ctx, `judge-chain-fallback:${failedModels}`, `auto-skill: judge chain failed (${failedModels}); falling back to the active model.`, "warning");
							usedFallback = true;
							outcome = await judgeWithActiveModel(judgeCtx, prompt);
						}
					} else {
						outcome = await judgeWithActiveModel(judgeCtx, prompt);
					}
					lastJudgeCall = {
						route,
						routeSource,
						usedThinking: outcome.usedThinking,
						requestedThinking: outcome.requestedThinking,
						...(usedFallback ? { usedFallback: true } : {}),
					};
					pendingDebug = {
						debug: debugEnabled,
						record: {
							ts: Date.now(),
							project: root,
							route: route.entries,
							source: route.source,
							routeSource,
							...(route.notes.length > 0 ? { notes: route.notes.map((note) => sanitizeLogText(note, 200)) } : {}),
							attempts: [...chainAttempts, ...outcome.attempts],
							verdict: null,
							replyHead: sanitizeLogText(outcome.reply, REPLY_HEAD_CHARS),
						},
					};
					return outcome.reply;
				} catch (error) {
					pendingDebug = {
						debug: debugEnabled,
						record: {
							ts: Date.now(),
							project: root,
							route: route.entries,
							source: route.source,
							routeSource,
							...(route.notes.length > 0 ? { notes: route.notes.map((note) => sanitizeLogText(note, 200)) } : {}),
							attempts: [...chainAttempts, ...((error as JudgeError).judgeAttempts ?? [])],
							verdict: null,
							replyHead: "",
						},
					};
					flushPendingDebug(null);
					throw error;
				}
			},
			onJudgeVerdict: (verdict) => {
				flushPendingDebug({
					action: verdict.action,
					...(verdict.name !== undefined ? { name: verdict.name } : {}),
					...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
					...(verdict.signal !== undefined ? { signal: verdict.signal } : {}),
				});
			},
			confirm: (title, message) => ctx.ui.confirm(title, message),
			...reviewUI(() => ctx.ui),
			sendBrief: (text) => {
				writingRun = true;
				pi.sendUserMessage(text);
			},
			saveSkill: (name, content) => saveSkill(skillsDir(root), name, content),
		};
	};

	const judgeStatusLines = (ctx: ExtensionContext): string[] => {
		const root = projectRoot(ctx.cwd);
		const loaded = readJudgeConfig(root);
		const schemaError = validateConfigSchema(loaded.config);
		// Show the config actually used: a schema-invalid config is resolved against empty.
		const effective: LoadedConfig = schemaError === undefined ? loaded : { ...loaded, config: {}, source: "none" };
		const active = activeModelView(ctx);
		const picked = resolveJudgeConfigForModel(effective.config.judge ?? {}, active?.provider);
		const freshRoute = resolveJudgeRoute(
			picked.route,
			buildRegistryView(ctx),
			active ?? { provider: "", modelId: "" },
			effective.source !== "none" ? effective.source : undefined,
		);
		const chainOf = (route: JudgeRoute) => route.entries.length > 0
			? route.entries
				.map((entry: RouteEntry, index: number) => `${index + 1}. ${entry.provider}/${entry.modelId}${entry.thinking ? ` (thinking ${entry.thinking})` : ""}`)
				.join("  ")
			: "(none — the session's active model)";
		const source = loaded.error
			? `invalid (${loaded.error}) — ignored`
			: schemaError
				? `schema-invalid (${schemaError}) — ignored`
				: effective.source === "none"
					? `none (looked at ${effective.userPath}, ${effective.projectPath})`
					: `${effective.source}: ${effective.source === ("project" satisfies ConfigSource) ? effective.projectPath : effective.userPath}`;
		const lines = [
			`judge config: ${source}`,
			// Which per-provider route will fire for THIS session's model (byProvider key or default).
			`session model: ${active ? `${active.provider}/${active.modelId}` : "(none)"} → route: ${picked.byProviderKey !== undefined ? `byProvider.${picked.byProviderKey}` : "default"}`,
		];
		// The bar the controller enforces (defaults when the config is unreadable/schema-invalid;
		// invalid bar FIELDS fall back to defaults with a note).
		const bar = effectiveBar(root);
		const ignorePart = bar.ignoreTools.length > 0 ? ` (ignoring: ${bar.ignoreTools.join(", ")})` : "";
		lines.push(`bar: ≥${bar.minToolCalls} tool calls${ignorePart} or ≥1 changed file`);
		for (const warning of resolveBarConfig(loaded.config.bar).warnings) lines.push(`bar note: ${warning}`);
		const critic = resolveCriticConfig(effective.config.critic);
		lines.push(critic.enabled ? `critic: enabled, ${critic.rounds} round(s)` : "critic: off");
		for (const note of freshRoute.notes) lines.push(`judge note: ${note}`);
		// Route/thinking claims only from a judge call in THIS session (reset on session_start;
		// pi 1.12 fires session_start for startup | reload | new | resume | fork — there is no
		// session_switch/session_fork event to also handle).
		if (lastJudgeCall) {
			lines.push(`last judge call (this session): ${chainOf(lastJudgeCall.route)}`);
			if (lastJudgeCall.usedFallback) {
				lines.push("judge note: the configured chain failed; the active model was used as fallback");
			}
			const used = lastJudgeCall.usedThinking;
			if (used !== undefined) {
				const requested = lastJudgeCall.requestedThinking;
				lines.push(requested !== undefined && requested !== used
					? `judge thinking: ${used} applied (requested ${requested} clamped)`
					: `judge thinking: ${used} applied`);
			}
			// No thinking requested (or the config was invalid): say nothing about reasoning.
		} else {
			lines.push("judge has not run in this session");
		}
		return lines;
	};

	const controllerFor = (ctx: ExtensionContext): AutoSkillController => {
		lastCtx = ctx;
		controller = new AutoSkillController({
			...hostFor(ctx),
			// Always resolve against the latest context, so UI calls never hit a stale one.
			confirm: (title, message) => (lastCtx ?? ctx).ui.confirm(title, message),
			...reviewUI(() => (lastCtx ?? ctx).ui),
		});
		return controller;
	};

	pi.on("session_start", (_event, ctx) => {
		if (!isSubagent) process.env[CHILD_FLAG] = String(process.pid);
		// A new/resumed session judges fresh: notify-once keys and the last-judge-call
		// bookkeeping must not leak across sessions.
		sessionNotified.clear();
		lastJudgeCall = undefined;
		pendingDebug = undefined;
		digest = emptyDigest();
		toolNames = [];
		inputDuringRun = false;
		digestJudged = false;
		controllerFor(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		lastCtx = ctx;
		// A run started by a custom message (pi.sendMessage with triggerTurn, e.g. a background-task or
		// delegate notification) has messageType "custom" and no prompt: it is not a new request, so
		// the current task's digest stays — unless that task was already judged, in which case the
		// notification must not re-judge it: start fresh instead.
		if (typeof event.prompt !== "string") {
			if (digestJudged) {
				digest = emptyDigest();
				toolNames = [];
				digestJudged = false;
			}
			return;
		}
		const isBrief = event.prompt.startsWith("[auto-skill]");
		if (!isBrief) {
			controller?.onUserPrompt();
			if (writingRun) {
				// The user moved on before the agent proposed the skill.
				controller?.cancelPending();
				writingRun = false;
			}
		}
		// Reset the digest only when no run is active (previous run settled). A prompt delivered
		// during an active run was recorded as a correction on the "input" event; its follow-up run
		// continues the SAME task, so the digest survives.
		if (inputDuringRun) {
			inputDuringRun = false;
		} else {
			digest = emptyDigest(event.prompt);
			toolNames = [];
			digestJudged = false;
		}
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === PROPOSE_TOOL) return undefined;
		recovery().start(event.toolCallId, event.toolName, event.input as Record<string, unknown>);
		toolNames.push(event.toolName);
		digest.steps.push(describeCall(event.toolName, event.input as Record<string, unknown>));
		// Per-skill read counter: a read of skills/<name>/SKILL.md counts as "the skill was used".
		// Nothing else — no decay, no other tools. The record itself is gated on debug being on.
		if (!isSubagent && event.toolName === "read" && ctx) {
			try {
				const candidate = (event.input as Record<string, unknown>).path;
				if (typeof candidate === "string") {
					const root = projectRoot(ctx.cwd);
					const name = skillReadName(skillsDir(root), candidate, ctx.cwd);
					if (name) logDebugRecord(root, { ts: Date.now(), project: root, kind: "skill_read", name });
				}
			} catch {
				// Best effort: a statSync race on the skills dir must not break the tool call.
			}
		}
		return undefined;
	});

	pi.on("input", (event) => {
		// streamingBehavior is set only when input arrives while the agent is running: that is a
		// correction to the CURRENT task, not a new request. The extension's own [auto-skill]
		// brief never counts.
		if (event.streamingBehavior === undefined) return undefined;
		if (typeof event.text !== "string" || event.text.startsWith("[auto-skill]")) return undefined;
		inputDuringRun = true;
		if (event.text.trim() && !event.text.trim().startsWith("/") && (digest.userPrompts?.length ?? 0) < 5) digest.userPrompts?.push(clip(event.text, 300));
		digest.corrections.push(clip(event.text, 300));
		if (digest.corrections.length > 5) digest.corrections.shift();
		return undefined;
	});

	pi.on("tool_result", (event) => {
		const input = event.input as Record<string, unknown>;
		if (recovery().result(event.toolCallId, event.toolName, input, event.isError)) digest.recovered = true;
		if (event.toolName === "write" || event.toolName === "edit") {
			const path = input.path;
			if (!event.isError && typeof path === "string" && !digest.changedFiles.includes(path)) digest.changedFiles.push(path);
		}
		const step = describeCall(event.toolName, input);
		if (event.isError) {
			// Error evidence: step label + first non-empty result line, sanitized for the log/prompt.
			const firstLine = textOf(event.content).split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
			digest.errors.push({ step, firstLine: sanitizeLogText(firstLine) });
			if (digest.errors.length > 10) digest.errors.shift();
		}
		// Verification evidence for BOTH outcomes: a failed test/build run is evidence too.
		recordVerification(digest.verification, step, !event.isError);
		return undefined;
	});

	pi.on("message_end", (event) => {
		const message = event.message as { role?: string; content?: unknown };
		if (message.role === "assistant") {
			const text = textOf(message.content).trim();
			if (text.length > 0) digest.finalAnswer = text;
		}
	});

	/** Prior user messages in this session (skips the [auto-skill] briefs and only the LAST
	 * occurrence of the current request — an exact earlier repeat still counts as recurrence). */
	const priorUserRequests = (ctx: ExtensionContext): string[] => {
		try {
			const requests: string[] = [];
			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "message") continue;
				const message = (entry as { message?: { role?: string; content?: unknown } }).message;
				if (!message || message.role !== "user") continue;
				const text = textOf(message.content).trim();
				if (!text || text.startsWith("[auto-skill]")) continue;
				requests.push(text);
			}
			const last = requests.lastIndexOf(digest.request);
			if (last >= 0) requests.splice(last, 1);
			return requests;
		} catch {
			return [];
		}
	};

	pi.on("agent_settled", async (event, ctx) => {
		lastCtx = ctx;
		const instance = controller ?? controllerFor(ctx);
		if (event.aborted) {
			if (writingRun) instance.cancelPending();
			// An aborted run judged nothing: drop its partial digest and continuation state so the next
			// user prompt starts fresh instead of inheriting the aborted request/corrections.
			writingRun = false;
			inputDuringRun = false;
			digest = emptyDigest();
			toolNames = [];
			digestJudged = false;
			return;
		}
		// A successful retry is recorded at tool_result; it does not prove task success.
		digest.recurrence = computeRecurrence(digest.request, priorUserRequests(ctx));
		inputDuringRun = false;
		if (writingRun) {
			// This run was the agent writing the skill; it is never judged itself.
			writingRun = false;
			instance.onWritingRunEnded();
			return;
		}
		// The run that saved the skill has ended: its recap of the task is now the last thing in
		// the chat, so the fixed "saved, run /reload" block goes right under it. Never judged.
		const saved = instance.takeSaved();
		if (saved) {
			const block = savedBlock(saved.action, saved.name, saved.path);
			if (typeof pi.sendMessage === "function") pi.sendMessage({ customType: SAVED_TYPE, content: block, display: true });
			else ctx.ui.notify(block, "info");
			return;
		}
		// A run with no request behind it (e.g. a bare notification run) has nothing to judge.
		if (!digest.request) return;
		digestJudged = true;
		await instance.onTaskFinished(
			{ ...digest, steps: [...digest.steps], changedFiles: [...digest.changedFiles] },
			countBarToolCalls(toolNames, effectiveBar(projectRoot(ctx.cwd)).ignoreTools),
		);
	});

	pi.registerMessageRenderer?.(SAVED_TYPE, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : textOf(message.content);
		const [head = "", ...rest] = raw.split("\n");
		const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
		box.addChild(new Text([theme.fg("accent", theme.bold(head)), ...rest.map((line) => theme.fg("dim", line))].join("\n"), 0, 0));
		return box;
	});

	pi.registerTool({
		name: PROPOSE_TOOL,
		label: "Propose skill",
		description:
			"Submit a drafted project skill (full SKILL.md content) for the user to review. Use only after an [auto-skill] brief asks for it; the user edits and saves it.",
		parameters: Type.Object({
			name: Type.String({ description: "Skill name, exactly as given in the [auto-skill] brief" }),
			content: Type.String({ description: "Complete SKILL.md content, starting with the --- frontmatter block" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const instance = controller ?? controllerFor(ctx);
			const result = await instance.onProposal({ name: params.name, content: params.content });
			if (result.ok) writingRun = false;
			return { content: [{ type: "text", text: result.message }], details: undefined, ...(result.ok ? {} : { isError: true }) };
		},
	});

	pi.registerCommand("auto-skill", {
		description: "Turn the last task into a project skill now, or toggle suggestions for this project (on | off | status)",
		getArgumentCompletions: (prefix) => {
			const options = [
				{ value: "on", label: "on — suggest skills after tasks in this project" },
				{ value: "off", label: "off — stop suggesting in this project" },
				{ value: "status", label: "status — project, skills folder, declined names, judge route" },
			];
			const filtered = options.filter((option) => option.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const instance = controller ?? controllerFor(ctx);
			const host = hostFor(ctx);
			const action = args.trim().toLowerCase();

			if (action === "on" || action === "off") {
				host.writeState({ ...host.readState(), enabled: action === "on" });
				ctx.ui.notify(`auto-skill ${action === "on" ? "on" : "off"} for ${host.projectRoot}.`, "info");
				return;
			}

			if (action === "status") {
				const state = host.readState();
				const skills = host.listSkills();
				// Per-skill read counts from the debug log (only present when debug is on).
				let readLines: string[] = [];
				try {
					readLines = skillReadCounts(readFileSync(debugLogPath(), "utf8"), host.projectRoot).map((entry) => `${entry.name}: reads: ${entry.count}`);
				} catch {
					// No log yet (debug off or no reads) — fine.
				}
				ctx.ui.notify(
					[
						`auto-skill: ${state.enabled ? "on" : "off"} for ${host.projectRoot}`,
						`skills folder: ${host.skillsDir}`,
						`project skills: ${skills.length > 0 ? skills.map((skill) => skill.name).join(", ") : "(none)"}`,
						`declined: ${state.declined.length > 0 ? state.declined.join(", ") : "(none)"}`,
						`writing-great-skills: ${host.loadReference() ? "found" : "NOT FOUND (~/.pi/agent/skills/writing-great-skills)"}`,
						...(digest.hint ? [`hint: ${digest.hint}`] : []),
					...judgeStatusLines(ctx),
					...readLines,
					].join("\n"),
					"info",
				);
				return;
			}

			if (action.length > 0) {
				ctx.ui.notify(`Unknown argument "${action}". Use /auto-skill, /auto-skill on | off | status.`, "warning");
				return;
			}

			if (digest.steps.length === 0 && digest.finalAnswer.length === 0) {
				ctx.ui.notify("auto-skill: no finished task in this session yet.", "info");
				return;
			}
			await instance.onTaskFinished(
				{ ...digest, steps: [...digest.steps], changedFiles: [...digest.changedFiles] },
				countBarToolCalls(toolNames, effectiveBar(projectRoot(ctx.cwd)).ignoreTools),
				{ force: true },
			);
		},
	});

	// In-flow hint: the agent flags the CURRENT task as skill-worthy while it works. The hint is
	// a hard signal for the judge and bypasses the minimum bar (still judged, still confirmed).
	// Not registered for subagents — they never judge or propose.
	if (!isSubagent) {
		pi.registerTool({
			name: HINT_TOOL,
			label: "Flag reusable task",
			description:
				"Flag the CURRENT task as a candidate for a reusable project skill. Call it once, right when you realize: you found the working path after errors or dead ends, the user corrected your approach, or this multi-step procedure recurs. auto-skill reviews the task when it finishes; nothing is written without the user approval.",
			promptGuidelines: [HINT_GUIDELINE],
			parameters: Type.Object({
				reason: Type.String({ description: "One line: why this task is worth a reusable skill" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				lastCtx = ctx;
				if (!ctx.hasUI) {
					return { content: [{ type: "text", text: "auto-skill is not active here (no interactive UI); hint ignored." }], details: undefined, isError: true };
				}
				digest.hint = clip(params.reason, 300);
				return { content: [{ type: "text", text: "Noted — auto-skill will review this task when it finishes." }], details: undefined };
			},
		});
	}
}
