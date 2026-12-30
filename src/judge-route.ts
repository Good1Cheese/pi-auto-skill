/**
 * Judge routing: which model (and which thinking level) judges a finished task.
 *
 * Everything here is intentionally free of pi and typebox imports so it can be
 * unit-tested with plain `node --experimental-strip-types --test`. Shapes mirror
 * pi 1.12.0 / pi-ai 1.12.0:
 *
 * - ModelRegistry: getAvailable(): Model[], find(provider, modelId): Model | undefined,
 *   complete(model, context, options?), streamSimple(model, context, options?) whose
 *   event stream resolves via result(): Promise<AssistantMessage>. (pi 1.12.0 has no
 *   completeSimple on ModelRegistry; the simple path is streamSimple().result().)
 * - pi-ai's simple path maps options.reasoning (ThinkingLevel) onto the provider's
 *   reasoning effort; the plain path ignores `reasoning`. Thinking is therefore only
 *   ever sent through the simple path, and only for models with reasoning: true.
 */

import { existsSync, appendFileSync, chmodSync, readFileSync, statSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** `"provider/model-id"`, a bare model id, or a list of those tried in order. */
export type JudgeModelSpec = string | string[];

export interface JudgeConfig {
	/** The model (chain) that judges; missing → upstream behaviour (active model). */
	model?: JudgeModelSpec;
	/** Applied only to models with reasoning: true; otherwise ignored with a note. */
	thinking?: string;
	/** false disables the active-model fallback when the whole configured chain fails (default true). */
	fallback?: boolean;
	/** Route override keyed by the ACTIVE session model's BASE provider (see resolveJudgeConfigForModel). */
	byProvider?: unknown;
}

/** judge.byProvider entry object form: overrides for that provider's route only. */
export interface ByProviderOverride {
	model?: JudgeModelSpec;
	thinking?: string;
	fallback?: boolean;
}

/** judge.byProvider value: a shorthand spec (string | string[]) or an override object. */
export type ByProviderEntry = JudgeModelSpec | ByProviderOverride;

export interface AutoSkillConfig {
	judge?: JudgeConfig;
	/** Append one JSON line per judge call to $PI_CODING_AGENT_DIR/auto-skill.log. */
	debug?: boolean;
	/** Configurable minimum bar: { minToolCalls?, ignoreTools? } — validated entry-wise, see resolveBarConfig. */
	bar?: unknown;
	/** Draft-critic loop: { enabled?, rounds? } — validated with an error (blocks judging), see validateConfigSchema. */
	critic?: unknown;
}

export interface CriticConfig {
	/** Critic pass before the editor opens (default true). */
	enabled: boolean;
	/** Max critique→fix rounds before the draft goes to the editor anyway (default 2, cap 3). */
	rounds: number;
}

export const MAX_CRITIC_ROUNDS = 3;
export const DEFAULT_CRITIC: CriticConfig = { enabled: true, rounds: 2 };

/** Defensive resolve of a possibly-invalid critic config value; defaults win on any bad shape. */
export function resolveCriticConfig(critic: unknown): CriticConfig {
	const resolved: CriticConfig = { ...DEFAULT_CRITIC };
	if (!isPlainObject(critic)) return resolved;
	if (typeof critic.enabled === "boolean") resolved.enabled = critic.enabled;
	if (typeof critic.rounds === "number" && Number.isInteger(critic.rounds) && critic.rounds >= 0 && critic.rounds <= MAX_CRITIC_ROUNDS) {
		resolved.rounds = critic.rounds;
	}
	return resolved;
}

export const USER_CONFIG_FILE = "auto-skill.json";
/** Project-level override; deliberately NOT `<root>/.pi/auto-skill.json` (that is the extension's state file). */
export const PROJECT_CONFIG_FILE = join(".pi", "auto-skill.config.json");
export const DEBUG_LOG_FILE = "auto-skill.log";
/** Size-based rotation: past this many bytes the log becomes `${path}.1` (overwritten) and a fresh file starts. */
export const DEBUG_LOG_MAX_BYTES = 5 * 1024 * 1024;

export function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

export function userConfigPath(dir: string = agentDir()): string {
	return join(dir, USER_CONFIG_FILE);
}

export function projectConfigPath(root: string): string {
	return join(root, PROJECT_CONFIG_FILE);
}

export function debugLogPath(dir: string = agentDir()): string {
	return join(dir, DEBUG_LOG_FILE);
}

export type ConfigSource = "project" | "user" | "none";

export interface LoadedConfig {
	config: AutoSkillConfig;
	/** Where judge.model came from after deep-merge (project > user). */
	source: ConfigSource;
	userPath: string;
	projectPath: string;
	/** Set when a config file existed but was unusable; `config` is then treated as absent. */
	error?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(path: string): { ok: true; value: unknown } | { ok: false; error: string } | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const value = JSON.parse(readFileSync(path, "utf8"));
		if (!isPlainObject(value)) return { ok: false, error: "not a JSON object" };
		return { ok: true, value };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function deepMerge(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const existing = out[key];
		out[key] = isPlainObject(existing) && isPlainObject(value) ? deepMerge(existing, value) : value;
	}
	return out;
}

function hasModel(config: Record<string, unknown> | undefined): boolean {
	const model = (config?.judge as Record<string, unknown> | undefined)?.model;
	return typeof model === "string" ? model.length > 0 : Array.isArray(model) && model.length > 0;
}

// ---- Schema validation (moved here from index.ts so it stays unit-testable without typebox) ----

/**
 * Validates the merged config shape. Returns the first problem as
 * "<path>: <message>", or undefined when valid. Unknown keys are allowed.
 *
 * judge.byProvider is deliberately NOT checked here: a bad byProvider value only
 * disables that override (resolveJudgeConfigForModel warns and ignores it), it must
 * not invalidate the whole config, which would also drop the default route.
 */
export function validateConfigSchema(config: unknown): string | undefined {
	if (!isPlainObject(config)) return "(root): expected an object";
	const debug = config.debug;
	if (debug !== undefined && typeof debug !== "boolean") return "debug: expected boolean";
	// Must run BEFORE the judge early-return below: a critic typo must still surface.
	const critic = config.critic;
	if (critic !== undefined) {
		if (!isPlainObject(critic)) return "critic: expected an object";
		if (critic.enabled !== undefined && typeof critic.enabled !== "boolean") return "critic.enabled: expected a boolean";
		if (critic.rounds !== undefined && !(typeof critic.rounds === "number" && Number.isInteger(critic.rounds) && critic.rounds >= 0 && critic.rounds <= MAX_CRITIC_ROUNDS)) {
			return `critic.rounds: expected an integer between 0 and ${MAX_CRITIC_ROUNDS}`;
		}
	}
	const judge = config.judge;
	if (judge === undefined) return undefined;
	if (!isPlainObject(judge)) return "judge: expected an object";
	const model = judge.model;
	if (model !== undefined && typeof model !== "string" && !(Array.isArray(model) && model.length > 0 && model.every((entry) => typeof entry === "string"))) {
		return "judge.model: expected a string or a non-empty array of strings";
	}
	const thinking = judge.thinking;
	if (thinking !== undefined && typeof thinking !== "string") return "judge.thinking: expected a string";
	const fallback = judge.fallback;
	if (fallback !== undefined && typeof fallback !== "boolean") return "judge.fallback: expected a boolean";
	return undefined;
}

// ---- Configurable minimum bar (top-level "bar" config key) ----

export interface BarConfig {
	/** Minimum tool calls; skip judging when below AND no changed files. */
	minToolCalls: number;
	/** Tool-name prefixes that do NOT count against the bar (case-sensitive). */
	ignoreTools: string[];
}

/** Defaults = the behaviour before the bar was configurable. */
export const DEFAULT_BAR: BarConfig = { minToolCalls: 5, ignoreTools: [] };

/**
 * Validates the top-level "bar" config key. Wrong types are entry-level problems:
 * the invalid field is ignored (its default used) with a warning — NOT a schema
 * failure that would drop the judge route too.
 */
export function resolveBarConfig(bar: unknown): { bar: BarConfig; warnings: string[] } {
	const resolved: BarConfig = { ...DEFAULT_BAR, ignoreTools: [...DEFAULT_BAR.ignoreTools] };
	const warnings: string[] = [];
	if (bar === undefined) return { bar: resolved, warnings };
	if (!isPlainObject(bar)) {
		warnings.push("bar is not an object; ignored");
		return { bar: resolved, warnings };
	}
	const minToolCalls = bar.minToolCalls;
	if (minToolCalls !== undefined) {
		if (typeof minToolCalls === "number" && Number.isInteger(minToolCalls) && minToolCalls >= 1) {
			resolved.minToolCalls = minToolCalls;
		} else {
			warnings.push("bar.minToolCalls: expected an integer >= 1; default 5 used");
		}
	}
	const ignoreTools = bar.ignoreTools;
	if (ignoreTools !== undefined) {
		if (Array.isArray(ignoreTools) && ignoreTools.every((entry) => typeof entry === "string" && entry.length > 0)) {
			resolved.ignoreTools = [...(ignoreTools as string[])];
		} else {
			warnings.push("bar.ignoreTools: expected an array of non-empty strings; default [] used");
		}
	}
	return { bar: resolved, warnings };
}

/** Tool calls that count against the bar: names NOT starting with any ignoreTools prefix (case-sensitive). */
export function countBarToolCalls(toolNames: readonly string[], ignoreTools: readonly string[]): number {
	return toolNames.filter((name) => !ignoreTools.some((prefix) => name.startsWith(prefix))).length;
}

// ---- Debug-log hygiene: one line, redacted, truncated ----

const ERROR_DETAIL_CHARS = 160;
export const REPLY_HEAD_CHARS = 200;
export const REASON_CHARS = 200;

/** Long unbroken token runs (base64/hex ≥24 chars) — key/token material. "/" excluded so file paths survive. */
const KEY_LIKE_RUN = /[A-Za-z0-9+=_-]{24,}/g;

/** Secret-like KEY names (case-insensitive); only their key=value / "key": "value" forms are redacted.
 * The remainder after the secret word must start with a separator, so `session_id` and `refresh_token`
 * are redacted while `tokenizer=bpe` or `cookieConsent=true` keep their diagnostic value. */
const SECRET_KV =
	/("?[\w-]*(?:password|passwd|pwd|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|session)(?:[_-][\w-]*)?"?)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"'&]+)/gi;

/**
 * First line of `raw`, whitespace-collapsed, with anything shaped like a key or
 * token redacted (sk-… keys, `Bearer …` credentials, long base64/hex runs),
 * then truncated to `maxChars`. Used for EVERY free-text field of the debug log.
 */
export function sanitizeLogText(raw: string, maxChars: number): string {
	let line = (raw.split("\n", 1)[0] ?? "").replace(/\s+/g, " ").trim();
	line = line
		.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
		.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
		.replace(SECRET_KV, (_match, key: string, sep: string) => `${key}${sep}[REDACTED]`)
		.replace(KEY_LIKE_RUN, "[REDACTED]");
	return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

// ---- pi-ai assistant-message failure detection + thinking clamping ----

type AssistantShape = { content?: unknown; stopReason?: unknown; errorMessage?: unknown };

/**
 * pi-ai resolves provider failures to an AssistantMessage (stopReason "error"/
 * "aborted", errorMessage set) instead of rejecting (pi-ai utils/event-stream.js).
 * Such a message is a FAILED attempt, not a verdict; returns the errorKind label
 * (stopReason or "errorMessage") or undefined for a usable reply.
 */
function failedAssistantKind(response: unknown): string | undefined {
	const message = response as AssistantShape | undefined;
	if (message?.stopReason === "error" || message?.stopReason === "aborted") return `stopReason:${String(message.stopReason)}`;
	if (typeof message?.errorMessage === "string" && message.errorMessage.length > 0) return "errorMessage";
	return undefined;
}

/**
 * Mirrors pi-ai's clampThinkingLevel (dist/models.js): the nearest level the model
 * actually supports — searched UP from the requested level, then DOWN — so a config
 * asking for a level a model cannot do still gets reasoning instead of none.
 */
export function clampJudgeThinking(
	model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> } | undefined,
	requested: ThinkingLevel,
): ThinkingLevel {
	if (!model?.reasoning) return "off";
	const map = model.thinkingLevelMap ?? {};
	const supported = THINKING_LEVELS.filter((level) => {
		const mapped = map[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
	if (supported.length === 0) return "off";
	if (supported.includes(requested)) return requested;
	const index = THINKING_LEVELS.indexOf(requested);
	if (index === -1) return supported[0];
	for (let i = index; i < THINKING_LEVELS.length; i++) {
		if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
	}
	for (let i = index - 1; i >= 0; i--) {
		if (supported.includes(THINKING_LEVELS[i])) return THINKING_LEVELS[i];
	}
	return supported[0];
}

/**
 * Reads the user-level and project-level judge configs fresh. Any unreadable or
 * non-object file makes the whole config fall back to upstream behaviour, with the
 * parse error surfaced via `error` (the caller notifies once per session).
 */
export function readJudgeConfig(projectRootPath: string, dir: string = agentDir()): LoadedConfig {
	const userPath = userConfigPath(dir);
	const projectPath = projectConfigPath(projectRootPath);
	const user = readJsonFile(userPath);
	const project = readJsonFile(projectPath);

	const userInvalid = user !== undefined && !user.ok ? `${userPath}: ${user.error}` : undefined;
	const projectInvalid = project !== undefined && !project.ok ? `${projectPath}: ${project.error}` : undefined;
	const invalid = userInvalid ?? projectInvalid;
	if (invalid !== undefined) {
		return { config: {}, source: "none", userPath, projectPath, error: invalid };
	}

	const userObject = user?.ok && isPlainObject(user.value) ? user.value : undefined;
	const projectObject = project?.ok && isPlainObject(project.value) ? project.value : undefined;
	const merged = userObject && projectObject ? deepMerge(userObject, projectObject) : projectObject ?? userObject ?? {};

	let source: ConfigSource = "none";
	if (hasModel(projectObject)) source = "project";
	else if (hasModel(userObject)) source = "user";

	return { config: merged as AutoSkillConfig, source, userPath, projectPath };
}

export interface RegistryModelView {
	provider: string;
	modelId: string;
	/** pi-ai Model.reasoning — thinking is only applied when true. */
	reasoning: boolean;
}

/** Minimal view of pi's ModelRegistry, so this module stays testable without pi. */
export interface RegistryView {
	/** ctx.modelRegistry.getAvailable() mapped, in registry order. */
	available: readonly RegistryModelView[];
	/** ctx.modelRegistry.find(provider, modelId), mapped; undefined when not in the registry. */
	find(provider: string, modelId: string): RegistryModelView | undefined;
}

export interface ActiveModelView {
	provider: string;
	modelId: string;
}

export interface RouteEntry {
	provider: string;
	modelId: string;
	thinking?: ThinkingLevel;
}

export interface JudgeRoute {
	entries: RouteEntry[];
	source: ConfigSource;
	notes: string[];
	/** Resolved fallback switch (top-level config, byProvider override applied): false disables the
	 * active-model fallback when the whole chain fails; undefined = fallback enabled. */
	fallback?: boolean;
}

/** pi-multi-account style numbered alias, e.g. `cursor-account-2` for base `cursor`. */
const ACCOUNT_ALIAS = /-account-\d+$/;

export function isAccountAlias(provider: string): boolean {
	return ACCOUNT_ALIAS.test(provider);
}

export function baseProvider(provider: string): string {
	return provider.replace(ACCOUNT_ALIAS, "");
}

function splitProviderModel(spec: string): { provider: string; modelId: string } | undefined {
	const index = spec.indexOf("/");
	if (index <= 0 || index === spec.length - 1) return undefined;
	return { provider: spec.slice(0, index), modelId: spec.slice(index + 1) };
}

function thinkingFor(config: JudgeConfig, model: RegistryModelView, label: string, notes: string[]): ThinkingLevel | undefined {
	const requested = config.thinking;
	if (requested === undefined) return undefined;
	if (!THINKING_LEVELS.includes(requested as ThinkingLevel)) {
		notes.push(`thinking "${requested}" is not one of ${THINKING_LEVELS.join("|")}; ignored`);
		return undefined;
	}
	if (!model.reasoning) {
		notes.push(`thinking ${requested} ignored: ${label} has no reasoning`);
		return undefined;
	}
	return requested as ThinkingLevel;
}

/** (1) same provider as the active model, (2) base providers before numbered aliases, (3) registry order. */
function candidateRank(provider: string, activeProvider: string, basesPresent: Set<string>): number {
	if (provider === activeProvider) return 0;
	if (isAccountAlias(provider) && basesPresent.has(baseProvider(provider))) return 2;
	return 1;
}

/**
 * Resolves the judge chain. `sourceHint` is the config-file origin from readJudgeConfig
 * (project > user); without it, a resolved chain reports source "user" (a config was given).
 */
export function resolveJudgeRoute(
	config: JudgeConfig,
	registryView: RegistryView,
	activeModel: ActiveModelView,
	sourceHint?: ConfigSource,
): JudgeRoute {
	const notes: string[] = [];
	const specs: unknown[] = config.model === undefined ? [] : Array.isArray(config.model) ? config.model : [config.model];

	const entries: RouteEntry[] = [];
	const seen = new Set<string>();
	const add = (provider: string, modelId: string, model: RegistryModelView) => {
		const key = `${provider}/${modelId}`;
		if (seen.has(key)) return;
		seen.add(key);
		const thinking = thinkingFor(config, model, key, notes);
		entries.push(thinking !== undefined ? { provider, modelId, thinking } : { provider, modelId });
	};

	for (const spec of specs) {
		if (typeof spec !== "string" || spec.length === 0) {
			notes.push(`invalid judge model entry ${JSON.stringify(spec)}; dropped`);
			continue;
		}
		const pair = splitProviderModel(spec);
		if (pair) {
			const inRegistry = registryView.find(pair.provider, pair.modelId);
			if (inRegistry) {
				add(pair.provider, pair.modelId, inRegistry);
				continue;
			}
			notes.push(`${spec}: not in registry`);
			const available = registryView.available.find((model) => model.provider === pair.provider && model.modelId === pair.modelId);
			if (available) add(pair.provider, pair.modelId, available);
			else notes.push(`${spec}: not available either; dropped`);
			continue;
		}
		// Bare model id: every available model with that id becomes a chain entry,
		// ordered for account failover (stock pi 1.12.0 has no completion router).
		const candidates = registryView.available.filter((model) => model.modelId === spec);
		const basesPresent = new Set(candidates.map((model) => model.provider).filter((provider) => !isAccountAlias(provider)));
		if (candidates.length === 0) {
			notes.push(`model "${spec}" not available; dropped`);
			continue;
		}
		const ordered = [...candidates].sort(
			(a, b) => candidateRank(a.provider, activeModel.provider, basesPresent) - candidateRank(b.provider, activeModel.provider, basesPresent),
		);
		for (const model of ordered) add(model.provider, model.modelId, model);
	}

	// The resolved fallback rides on the route so callers (index.ts) enforce the byProvider
	// override, not just the top-level judge.fallback.
	const fallback = config.fallback !== undefined ? { fallback: config.fallback } : {};
	if (specs.length === 0) {
		notes.push("no judge model configured; using the active model");
		return { entries: [], source: "none", notes, ...fallback };
	}
	if (entries.length === 0) {
		notes.push("no judge model could be resolved; using the active model");
		return { entries: [], source: "none", notes, ...fallback };
	}
	return { entries, source: sourceHint ?? "user", notes, ...fallback };
}

export interface ResolvedJudgeConfig {
	/** The judge config the active session model's route uses (byProvider override applied, rest inherited). */
	route: JudgeConfig;
	/** The byProvider key that fired (base provider of the active model); undefined → default route. */
	byProviderKey?: string;
	/** Non-fatal problems: invalid byProvider entries are ignored, not schema failures. */
	warnings: string[];
}

function byProviderEntryError(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry.length > 0 ? undefined : "empty string";
	if (Array.isArray(entry)) {
		return entry.length > 0 && entry.every((spec) => typeof spec === "string") ? undefined : "expected a non-empty array of strings";
	}
	if (!isPlainObject(entry)) return "expected a string, an array of strings, or an object";
	const unknownKeys = Object.keys(entry).filter((key) => key !== "model" && key !== "thinking" && key !== "fallback");
	if (unknownKeys.length > 0) return `unknown key(s) ${unknownKeys.join(", ")}`;
	const model = entry.model;
	if (model !== undefined && typeof model !== "string" && !(Array.isArray(model) && model.length > 0 && model.every((spec) => typeof spec === "string"))) {
		return "model: expected a string or a non-empty array of strings";
	}
	if (entry.thinking !== undefined && typeof entry.thinking !== "string") return "thinking: expected a string";
	if (entry.fallback !== undefined && typeof entry.fallback !== "boolean") return "fallback: expected a boolean";
	return undefined;
}

/**
 * Picks the judge route for the ACTIVE session model (item: per-provider judge routes).
 *
 * - Key = baseProvider(ctx.model.provider), so `openai-codex-account-2` matches an
 *   `openai-codex` entry (case-sensitive exact match after stripping `-account-<n>`).
 * - Entry value: shorthand (string = one model, array = chain) or an object
 *   `{ model, thinking?, fallback? }` whose fields override the top-level ones for
 *   that route only; missing fields inherit the top-level ones.
 * - byProvider[base] missing → the top-level route. Invalid byProvider value type →
 *   treated as absent. Invalid ENTRY → that entry ignored, default route still used.
 *   Neither is a schema failure: the top-level route keeps working either way.
 */
export function resolveJudgeConfigForModel(judge: JudgeConfig, activeProvider: string | undefined): ResolvedJudgeConfig {
	const warnings: string[] = [];
	const route: JudgeConfig = {};
	if (judge.model !== undefined) route.model = judge.model;
	if (judge.thinking !== undefined) route.thinking = judge.thinking;
	if (judge.fallback !== undefined) route.fallback = judge.fallback;

	const byProvider = judge.byProvider;
	if (byProvider !== undefined) {
		if (!isPlainObject(byProvider)) {
			warnings.push("judge.byProvider is not an object; ignored");
		} else {
			const base = activeProvider !== undefined && activeProvider.length > 0 ? baseProvider(activeProvider) : undefined;
			if (base !== undefined && Object.prototype.hasOwnProperty.call(byProvider, base)) {
				const entry = (byProvider as Record<string, unknown>)[base];
				const entryError = byProviderEntryError(entry);
				if (entryError !== undefined) {
					warnings.push(`judge.byProvider.${base} is invalid (${entryError}); entry ignored`);
				} else if (typeof entry === "string") {
					route.model = entry;
					return { route, byProviderKey: base, warnings };
				} else if (Array.isArray(entry)) {
					route.model = entry;
					return { route, byProviderKey: base, warnings };
				} else {
					const override = entry as ByProviderOverride;
					if (override.model !== undefined) route.model = override.model;
					if (override.thinking !== undefined) route.thinking = override.thinking;
					if (override.fallback !== undefined) route.fallback = override.fallback;
					return { route, byProviderKey: base, warnings };
				}
			}
		}
	}
	return { route, warnings };
}

export interface JudgeAttempt {
	/** "provider/model" label. */
	model: string;
	/** "streamSimple" = registry.streamSimple().result() (the simple path, honors reasoning); "complete" = plain complete(). */
	via: "streamSimple" | "complete";
	/** The REQUESTED thinking level (what the config asked for), if any. */
	reasoning?: ThinkingLevel;
	/** The thinking level actually applied after clamping, when it differs from `reasoning`. */
	thinkingApplied?: ThinkingLevel;
	ok: boolean;
	ms: number;
	/** Why a resolved AssistantMessage counted as failed: `stopReason:<x>` or `errorMessage`. */
	errorKind?: string;
	/** Sanitized first line (≤160 chars, redacted) — never raw exception text. */
	error?: string;
}

/** Error carrying the per-attempt record so the debug log can still be written. */
export interface JudgeError extends Error {
	judgeAttempts?: JudgeAttempt[];
}

function judgeError(message: string, attempts: JudgeAttempt[]): JudgeError {
	const error: JudgeError = new Error(message);
	error.judgeAttempts = attempts;
	return error;
}

/** pi-ai Model shape subset — the REAL object (ctx.model), not the {provider, modelId} view. */
export interface JudgeModelObject {
	provider: string;
	id: string;
	reasoning?: boolean;
	thinkingLevelMap?: Record<string, string | null | undefined>;
}

export interface JudgeContextLike {
	model?: JudgeModelObject | undefined;
	modelRegistry: {
		find(provider: string, modelId: string): unknown;
		getAvailable(): ArrayLike<{ provider: string; id: string }>;
		complete(model: unknown, context: unknown, options?: unknown): Promise<unknown>;
		// pi-coding-agent's ModelRegistry exposes the simple path as a stream; result() resolves
		// to the final AssistantMessage (pi-ai utils/event-stream.d.ts:14).
		streamSimple(model: unknown, context: unknown, options?: unknown): { result(): Promise<unknown> };
	};
}

export interface JudgeCallOutcome {
	reply: string;
	attempts: JudgeAttempt[];
	/** Thinking level actually applied by the successful attempt, if any. */
	usedThinking?: ThinkingLevel;
	/** The level the config requested, only when it was clamped to `usedThinking`. */
	requestedThinking?: ThinkingLevel;
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
		.join("");
}

function judgeContext(prompt: string) {
	return { messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] };
}

function resolveModelObject(ctx: JudgeContextLike, entry: RouteEntry): unknown | undefined {
	const found = ctx.modelRegistry.find(entry.provider, entry.modelId);
	if (found) return found;
	const available = ctx.modelRegistry.getAvailable();
	for (let i = 0; i < available.length; i++) {
		const model = available[i];
		if (model.provider === entry.provider && model.id === entry.modelId) return model;
	}
	return undefined;
}

async function attempt(
	ctx: JudgeContextLike,
	entry: RouteEntry,
	prompt: string,
): Promise<{ reply: string; record: JudgeAttempt }> {
	const label = `${entry.provider}/${entry.modelId}`;
	const started = Date.now();
	const model = resolveModelObject(ctx, entry) as JudgeModelObject | undefined;
	if (!model) {
		return {
			reply: "",
			record: {
				model: label,
				via: "streamSimple",
				...(entry.thinking ? { reasoning: entry.thinking } : {}),
				ok: false,
				ms: Date.now() - started,
				error: "model not found in registry",
			},
		};
	}
	// pi-ai clamps the requested level to what the model supports; mirror it so the log
	// and the status line can show the effective level (and that a clamp happened).
	const reasoning = entry.thinking !== undefined
		? { requested: entry.thinking, applied: clampJudgeThinking(model, entry.thinking) }
		: undefined;
	const attemptFields = () => ({
		model: label,
		via: "streamSimple" as const,
		...(reasoning ? { reasoning: reasoning.requested } : {}),
		...(reasoning && reasoning.applied !== reasoning.requested ? { thinkingApplied: reasoning.applied } : {}),
	});
	try {
		// via labels the simple completion path (reasoning is honored there): registry.streamSimple().result()
		const stream = ctx.modelRegistry.streamSimple(
			model,
			judgeContext(prompt),
			reasoning ? { reasoning: reasoning.applied } : undefined,
		);
		const response = (await stream.result()) as AssistantShape;
		const failure = failedAssistantKind(response);
		if (failure) {
			const detail = typeof response.errorMessage === "string" && response.errorMessage.length > 0
				? sanitizeLogText(response.errorMessage, ERROR_DETAIL_CHARS)
				: undefined;
			return {
				reply: "",
				record: { ...attemptFields(), ok: false, ms: Date.now() - started, errorKind: failure, ...(detail ? { error: detail } : {}) },
			};
		}
		return {
			reply: textOf(response.content),
			record: { ...attemptFields(), ok: true, ms: Date.now() - started },
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			reply: "",
			record: {
				...attemptFields(),
				ok: false,
				ms: Date.now() - started,
				errorKind: error instanceof Error ? error.name : "Error",
				error: sanitizeLogText(message, ERROR_DETAIL_CHARS),
			},
		};
	}
}

/** Tries the route's chain in order; on any error records it and moves to the next entry. */
export async function judgeWithRoute(ctx: JudgeContextLike, route: JudgeRoute, prompt: string): Promise<JudgeCallOutcome> {
	const attempts: JudgeAttempt[] = [];
	for (const entry of route.entries) {
		const { reply, record } = await attempt(ctx, entry, prompt);
		attempts.push(record);
		if (record.ok) {
			const used = record.thinkingApplied ?? entry.thinking;
			const clamped = used !== undefined && entry.thinking !== undefined && entry.thinking !== used;
			return {
				reply,
				attempts,
				...(used !== undefined ? { usedThinking: used } : {}),
				...(clamped ? { requestedThinking: entry.thinking } : {}),
			};
		}
	}
	const summary = attempts.map((a) => `${a.model}: ${a.error ?? a.errorKind ?? "failed"}`).join("; ");
	throw judgeError(summary, attempts);
}

/** Upstream behaviour: one call with the session's active model and no options. */
export async function judgeWithActiveModel(ctx: JudgeContextLike, prompt: string): Promise<JudgeCallOutcome> {
	const attempts: JudgeAttempt[] = [];
	const model = ctx.model;
	if (!model) throw judgeError("no active model", attempts);
	// The real Model object carries `id`, not `modelId` (pi-ai types.d.ts) — reading modelId
	// here once produced "cursor/undefined" labels; the old test fake masked this.
	const label = `${model.provider}/${model.id}`;
	const started = Date.now();
	let response: AssistantShape;
	try {
		response = (await ctx.modelRegistry.complete(model, judgeContext(prompt))) as AssistantShape;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		attempts.push({
			model: label,
			via: "complete",
			ok: false,
			ms: Date.now() - started,
			errorKind: error instanceof Error ? error.name : "Error",
			error: sanitizeLogText(message, ERROR_DETAIL_CHARS),
		});
		throw judgeError(`${label}: ${sanitizeLogText(message, ERROR_DETAIL_CHARS)}`, attempts);
	}
	// Same rule as the chain path: a resolved AssistantMessage with a failure stopReason
	// or a set errorMessage is a FAILED attempt, not a verdict.
	const failure = failedAssistantKind(response);
	if (failure) {
		const detail = typeof response.errorMessage === "string" && response.errorMessage.length > 0
			? sanitizeLogText(response.errorMessage, ERROR_DETAIL_CHARS)
			: undefined;
		attempts.push({ model: label, via: "complete", ok: false, ms: Date.now() - started, errorKind: failure, ...(detail ? { error: detail } : {}) });
		throw judgeError(`${label}: ${failure}${detail ? `: ${detail}` : ""}`, attempts);
	}
	attempts.push({ model: label, via: "complete", ok: true, ms: Date.now() - started });
	return { reply: textOf(response.content), attempts };
}

export interface JudgeDebugRecord {
	ts: number;
	project: string;
	route: RouteEntry[];
	source: ConfigSource;
	/** Which route fired: "user" | "project" | "<source>:byProvider:<key>" | "active". */
	routeSource?: string;
	/** Resolution notes (config warnings, dropped entries) — only present when non-empty. */
	notes?: string[];
	attempts: JudgeAttempt[];
	/** `reason` is always recorded (sanitized); `replyHead` only when the verdict could not be parsed or the action is not create/skip. */
	verdict: { action: string; name?: string; reason?: string; signal?: string } | null;
	replyHead: string;
}

/** A proposal-edit diff record (kind:"proposal", written after the user edited a draft in the editor). */
export interface ProposalDebugRecord {
	ts: number;
	project: string;
	kind: "proposal";
	name: string;
	path: string;
	proposalChars: number;
	savedChars: number;
	edited: boolean;
	diff: string;
}

/** A skills/<name>/SKILL.md read by the session (kind:"skill_read") — the usage counter. */
export interface SkillReadDebugRecord {
	ts: number;
	project: string;
	kind: "skill_read";
	name: string;
}

/** Critic-call failure (kind:"critic_error") — fail-open, never blocks the editor. */
export interface CriticErrorDebugRecord {
	ts: number;
	project: string;
	kind: "critic_error";
	error: string;
}

export type DebugRecord = JudgeDebugRecord | ProposalDebugRecord | SkillReadDebugRecord | CriticErrorDebugRecord;

/**
 * Fills a judge record's verdict from a parsed verdict, sanitizing `reason` and keeping
 * `signal` (steering observability fix: the signal used to be lost between parse and log).
 */
export function applyVerdictToRecord(
	record: JudgeDebugRecord,
	verdict: { action: string; name?: string; reason?: string; signal?: string } | null,
	reasonChars = REASON_CHARS,
): JudgeDebugRecord {
	if (verdict === null) {
		record.verdict = null;
		return record;
	}
	record.verdict = {
		action: verdict.action,
		...(verdict.name ? { name: verdict.name } : {}),
		...(verdict.reason ? { reason: sanitizeLogText(verdict.reason, reasonChars) } : {}),
		...(verdict.signal ? { signal: verdict.signal } : {}),
	};
	return record;
}

/** Appends one JSON line, file mode 0600 (kept private on EVERY write; only when the caller enabled `debug`). */
export function appendJudgeDebugLog(path: string, record: DebugRecord, maxBytes = DEBUG_LOG_MAX_BYTES): void {
	// Rotate once: past maxBytes the current log is renamed to `${path}.1` (overwriting
	// any previous rotation) and a fresh file starts.
	try {
		if (statSync(path).size >= maxBytes) {
			rmSync(`${path}.1`, { force: true });
			renameSync(path, `${path}.1`);
		}
	} catch {
		// No log yet, or rotation failed — just append.
	}
	appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	// `mode` only applies on create; an existing file could have wider permissions.
	try {
		chmodSync(path, 0o600);
	} catch {
		// Best effort; the debug log must never break judging.
	}
}
