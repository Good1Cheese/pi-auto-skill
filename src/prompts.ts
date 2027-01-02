/**
 * Prompts: the judge that decides whether a finished task is worth a skill,
 * and the authoring brief the session's agent follows to write it.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExistingSkill } from "./skill-files.ts";

export const PROPOSE_TOOL = "propose_skill";

export interface TaskDigest {
	/** The user's request that started the run. */
	request: string;
	/** Real user messages from this task, clipped to 300 characters. */
	userPrompts?: string[];
	/** Tool calls in order, compact: `bash: npm run deploy:staging`. */
	steps: string[];
	/** Files written or edited. */
	changedFiles: string[];
	/** The agent's final answer, trimmed. */
	finalAnswer: string;
	/** Tool results with isError: step label → first line of the error, sanitized, ≤160 chars. Max 10. */
	errors: Array<{ step: string; firstLine: string }>;
	/** A failed operation was later retried successfully; not proof of task-level success. */
	recovered: boolean;
	/** User messages that arrived while the task was still running. ≤300 chars each, max 5. */
	corrections: string[];
	/** The last ≤3 test/check/lint/build-style tool calls with their outcome. */
	verification: Array<{ step: string; ok: boolean }>;
	/** Earlier user requests in this session sharing ≥3 significant words with `request`. */
	recurrence: { count: number; examples: string[] };
	/** The agent's own skill_hint for the CURRENT task, clipped to 300 chars. Reset with the digest. */
	hint?: string;
}

export interface Verdict {
	action: "create" | "update" | "skip";
	name?: string;
	reason?: string;
	/** The hard signal the judge relied on (only meaningful for create/update). */
	signal?: string;
}

const MAX_STEP_CHARS = 200;
const MAX_STEPS = 60;

/** Whitespace-flattened, clipped with an ellipsis — shared by prompt and digest capture. */
export function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One-line digest step label: `bash: <command>`, `edit: <path>`, or the input JSON clipped to 160 chars. */
export function describeCall(toolName: string, input: Record<string, unknown>): string {
	if (typeof input.command === "string") return `${toolName}: ${input.command}`;
	if (typeof input.path === "string") return `${toolName}: ${input.path}`;
	const json = JSON.stringify(input);
	return `${toolName}: ${json.length > 160 ? `${json.slice(0, 159)}…` : json}`;
}

// ---- Digest signals (round 2) ----

/** Words that carry no evidence of a repeated procedure; excluded from recurrence matching. */
const STOPWORDS = new Set([
	"this", "that", "with", "from", "have", "been", "were", "into", "about", "just", "some", "then", "than",
	"also", "very", "when", "your", "will", "should", "would", "there", "their", "they", "them", "these",
	"those", "what", "which", "while", "after", "before", "again", "each", "like", "make", "made", "need",
	"want", "please", "file", "files", "code", "test", "that's", "same",
]);

/** Lowercased words of length ≥4 that carry meaning (stopwords excluded) — used to compare requests. */
export function significantWords(text: string): string[] {
	const words = text.toLowerCase().match(/[a-zа-яё0-9]+/g) ?? [];
	return words.filter((word) => word.length >= 4 && !STOPWORDS.has(word));
}

export interface RecurrenceInfo {
	count: number;
	examples: string[];
}

/**
 * Counts prior user requests in this session that share ≥3 significant words with the current
 * request — evidence the procedure recurred. Up to `maxExamples` excerpts are kept, clipped.
 */
export function computeRecurrence(request: string, priorRequests: readonly string[], maxExamples = 2): RecurrenceInfo {
	const requestWords = new Set(significantWords(request));
	if (requestWords.size === 0) return { count: 0, examples: [] };
	const examples: string[] = [];
	let count = 0;
	for (const prior of priorRequests) {
		const shared = new Set(significantWords(prior).filter((word) => requestWords.has(word)));
		if (shared.size < 3) continue;
		count++;
		if (examples.length < maxExamples) examples.push(clip(prior, 160));
	}
	return { count, examples };
}

/** Steps that look like a test/check/lint/build run — their outcome is hard evidence for the judge. */
const VERIFICATION_RE = /\b(test|check|lint|build|tsc|pytest|shellcheck|vitest|jest)\b|make test|npm test|node --test|go test|cargo test/i;

export function isVerificationStep(step: string): boolean {
	return VERIFICATION_RE.test(step);
}

/** Appends verification evidence, keeping only the LAST 3 runs (recency beats volume). */
export function recordVerification(list: Array<{ step: string; ok: boolean }>, step: string, ok: boolean): void {
	if (!isVerificationStep(step)) return;
	list.push({ step, ok });
	if (list.length > 3) list.shift();
}

/** Tool name of the in-flow hint tool registered next to propose_skill. */
export const HINT_TOOL = "skill_hint";

/** System-prompt guideline bullet for skill_hint (must name the tool — see pi 1.12 promptGuidelines). */
export const HINT_GUIDELINE =
	"When a task turns out to be a reusable procedure for this project — you found the working path after errors or dead ends, the user corrected your approach, or it recurs — call skill_hint once with a one-line reason.";

export function judgePrompt(digest: TaskDigest, existing: readonly ExistingSkill[], declined: readonly string[]): string {
	const steps = digest.steps.slice(0, MAX_STEPS).map((step, index) => `${index + 1}. ${clip(step, MAX_STEP_CHARS)}`);
	if (digest.steps.length > MAX_STEPS) steps.push(`… ${digest.steps.length - MAX_STEPS} more steps`);
	const skills = existing.length > 0 ? existing.map((skill) => `- ${skill.name}: ${clip(skill.description, 220)}`) : ["- (none)"];

	return [
		"You decide whether a task an AI coding agent just finished should become a reusable skill for THIS project.",
		"",
		"Create or update is allowed ONLY when the digest proves BOTH of these:",
		"1. The procedure already repeats in this project: the steps show it was done before the same way, or the user's",
		"   request explicitly says it repeats (e.g. \"every time\", \"again\", \"each sprint\", \"как в прошлый раз\").",
		"   A guess that it MIGHT repeat later (\"will be useful\", \"could be extended to other cases\") is NOT evidence.",
		"2. It is redoable with different inputs: at least 3 distinct steps that would change with new arguments.",
		"",
		"Answer skip unless both hold. Skip in particular for: one-off config edits (a few JSON/ENV/setting changes),",
		"installation or setup done once, research or comparison answers, status/orchestration turns that only launched",
		"or checked other agents, single fixes, explanations, exploration, questions, generic programming knowledge,",
		"or anything a competent agent does correctly without guidance.",
		"",
		"If an existing project skill already covers the procedure and the task revealed new or corrected steps, answer",
		"update with that skill's exact name. If an existing skill already covers it fully, answer skip.",
		`Never propose these names; the user declined them: ${declined.length > 0 ? declined.join(", ") : "(none)"}.`,
		"",
		"## User request",
		clip(digest.request, 1500),
		"",
		"## Steps the agent took",
		...steps,
		"",
		"## Files changed",
		...(digest.changedFiles.length > 0 ? digest.changedFiles.slice(0, 40).map((file) => `- ${file}`) : ["- (none)"]),
		"",
		"## Agent's final answer",
		clip(digest.finalAnswer, 1500),
		"",
		"## Signals",
		...signalsSection(digest),
		"",
		"Answer create or update ONLY when at least one HARD signal is present in the digest:",
		"- a hint — the agent itself flagged the task as a reusable procedure,",
		"- recovered errors — a failed operation was retried successfully; this does not prove task success,",
		"- a user correction while the task ran — the user taught the working procedure,",
		`- recurrence — earlier requests like this one in this session (count ≥ 1), or the request itself says it repeats ("every time", "again", "each sprint", "каждый раз", "опять", "как в прошлый раз"),`,
		"- or the request contains an affirmative supported phrase: every time, each sprint, again, remember this/the...,",
		"  for next time, teach this procedure for future runs, каждый раз, опять, как в прошлый раз, запомни,",
		"  or научи этой процедуре для будущих запусков. Negated requests are not evidence.",
		"  This is a narrow phrase gate, not a semantic interpretation; other wording may be rejected.",
		"A hard signal is necessary but not sufficient: still require both proven repetition and at least 3 redoable steps. Otherwise skip.",
		"A guess that the task MIGHT repeat later is NOT a signal. Without a hard signal, answer skip with signal \"none\".",
		'When you answer create or update, set `signal` to the ONE hard signal you relied on: "hint", "recovered-errors", "correction", "recurrence", or "request" (the request itself says it repeats or asks to remember).',
		"",
		"## Existing project skills",
		...skills,
		"",
		"Reply with ONE line of JSON and nothing else:",
		'{"action":"create"|"update"|"skip","name":"kebab-case-name","signal":"hint|recovered-errors|correction|recurrence|request|none","reason":"one sentence in the language of the user\'s original request below"}',
		"Write `reason` for whoever wrote that request: never a third language, even if tool output or file paths contain other languages.",
		"`name` is required for create and update: lowercase letters, numbers, single hyphens, at most 64 characters,",
		"named after the procedure (deploy-staging, add-api-endpoint), not after this one instance.",
	].join("\n");
}

/** Compact digest-signal rendering for the judge; every category is present, '(none)' when empty. */
function signalsSection(digest: TaskDigest): string[] {
	const lines: string[] = [];
	lines.push(`- agent flag (hint): ${digest.hint ? clip(digest.hint, 200) : "(none)"}`);
	if (digest.errors.length > 0) {
		lines.push(`- errors (${digest.recovered ? "recovered afterwards" : "NOT recovered"}):`);
		for (const error of digest.errors) lines.push(`  - ${clip(error.step, 120)} → ${clip(error.firstLine, 120)}`);
	} else {
		lines.push("- errors: (none)");
	}
	if (digest.corrections.length > 0) {
		lines.push("- user corrections while the task ran:");
		for (const correction of digest.corrections) lines.push(`  - "${correction}"`);
	} else {
		lines.push("- user corrections: (none)");
	}
	if (digest.verification.length > 0) {
		lines.push("- verification runs:");
		for (const entry of digest.verification) lines.push(`  - ${entry.ok ? "passed" : "FAILED"} — ${entry.step}`);
	} else {
		lines.push("- verification runs: (none)");
	}
	const recurrence = digest.recurrence;
	if (recurrence.count > 0 || recurrence.examples.length > 0) {
		lines.push(`- earlier requests like this one in this session: ${recurrence.count}`);
		for (const example of recurrence.examples) lines.push(`  - "${example}"`);
	} else {
		lines.push("- earlier requests like this one in this session: (none)");
	}
	return lines;
}

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Deliberately narrow textual evidence, not semantic interpretation of a request. */
function explicitRequestEvidence(request: string): boolean {
	// A negation anywhere makes the whole request ambiguous; fail closed rather than infer scope.
	if (/\b(?:not|never|don't|dont|no|without)\b|(?:^|[^а-яё])(?:не|никогда|без)(?=$|[^а-яё])/i.test(request)) return false;
	return /\b(?:every time|each sprint|again|remember (?:this|the)|for next time|teach this procedure for future runs)\b|каждый раз|опять|как в прошлый раз|запомни|научи (?:этой|этой же) процедуре для будущих запусков/i.test(request);
}

/** Track only identical meaningful retries initiated after a failure, never parallel siblings. */
export class RecoveryEvidence {
	private failed = new Set<string>();
	private eligible = new Map<string, string>();
	private key(tool: string, input: Record<string, unknown>): string | undefined {
		const target = tool === "bash" ? input.command : ["read", "write", "edit"].includes(tool) ? input.path : undefined;
		return typeof target === "string" && target.trim() ? JSON.stringify([tool, target]) : undefined;
	}
	start(id: string, tool: string, input: Record<string, unknown>): void {
		const key = this.key(tool, input);
		if (key && this.failed.has(key)) this.eligible.set(id, key);
	}
	result(id: string, tool: string, input: Record<string, unknown>, isError: boolean): boolean {
		const key = this.key(tool, input);
		const retry = key !== undefined && this.eligible.get(id) === key;
		this.eligible.delete(id);
		if (key && isError) this.failed.add(key);
		if (key && !isError && retry) { this.failed.delete(key); return true; }
		return false;
	}
}

/** Tolerant: takes the first JSON object in the reply; anything malformed is a skip. */
export function parseVerdict(reply: string, existing: readonly ExistingSkill[], declined: readonly string[], digest: TaskDigest): Verdict {
	const match = /\{[\s\S]*?\}/.exec(reply);
	if (!match) return { action: "skip", reason: "no JSON in the judge reply" };
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(match[0]) as Record<string, unknown>;
	} catch {
		return { action: "skip", reason: "malformed JSON in the judge reply" };
	}
	const action = raw.action;
	if (action !== "create" && action !== "update") return { action: "skip", reason: typeof raw.reason === "string" ? raw.reason : undefined };
	// Hard-signal gate: create/update without a signal (or with "none") is not acceptable.
	const signal = typeof raw.signal === "string" ? raw.signal.trim() : "";
	if (signal === "" || signal === "none") return { action: "skip", reason: "no hard signal" };
	const supported = signal === "hint" ? !!digest.hint?.trim()
		: signal === "recovered-errors" ? digest.recovered && digest.errors.length > 0
		: signal === "correction" ? digest.corrections.some((text) => !!text.trim())
		: signal === "recurrence" ? digest.recurrence.count > 0 && digest.recurrence.examples.some((text) => !!text.trim())
		: signal === "request" ? explicitRequestEvidence(digest.request)
		: false;
	if (!supported) return { action: "skip", reason: "unsupported hard signal" };
	const name = typeof raw.name === "string" ? raw.name.trim().toLowerCase() : "";
	if (!NAME_PATTERN.test(name) || name.length > 64) return { action: "skip", reason: `invalid skill name "${name}"` };
	if (declined.includes(name)) return { action: "skip", reason: `"${name}" was declined before` };
	const exists = existing.some((skill) => skill.name === name);
	const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
	// The judge may confuse the two; the filesystem decides.
	return { action: exists ? "update" : "create", name, reason, signal };
}

/** Longest piece of the original answer carried into the wrap-up. */
const WRAP_UP_ANSWER_CHARS = 1500;
const WRAP_UP_MAX_LINES = 8;

export interface WrapUpInput {
	action: "create" | "update";
	name: string;
	path: string;
	edited: boolean;
	/** The task the skill came from, so the agent can restate where it stands. */
	digest: TaskDigest;
	/** Writing-standard violations that exhausted the critic rounds; the user saw them and saved anyway. */
	criticProblems?: ReadonlyArray<{ test: string; quote: string; fix: string; omission?: { anchor: string; missing: string } }>;
}

function clipText(text: string, limit: number): string {
	const trimmed = text.trim();
	return trimmed.length > limit ? `${trimmed.slice(0, limit)} …` : trimmed;
}

/**
 * The tool result the agent sees once the skill is saved. The skill work pushed the real
 * task far up the chat, so the agent restates it, from the facts the extension kept. It does
 * not mention the skill: the extension prints that itself under the recap.
 */
export function wrapUpMessage(input: WrapUpInput): string {
	// The skill's "saved, run /reload" notice is a fixed block shown under the recap (savedBlock),
	// so the agent must not repeat it.
	const { action, name, path, edited, digest, criticProblems } = input;
	const files = digest.changedFiles.slice(0, 12);
	return [
		`Saved to ${path}${edited ? " (with the user's edits)" : ""}. The skill work is done; the user's real task is not forgotten.`,
		"",
		"The skill brief pushed the task far up the chat, so restate where the task stands. Write this now, in this order:",
		`1. A short recap of the task from before the skill (at most ${WRAP_UP_MAX_LINES} lines), in the language the user wrote in, with these parts and only the ones that apply:`,
		"   - Done: what was completed.",
		"   - Not done / needs you: anything unfinished, any decision, check, or manual step the user still has to do.",
		"   - Next: the one concrete next step.",
		"   Use the facts below and your own memory of the task. Do not describe the skill here. Do not invent work that was not done.",
		"2. Stop there. Do not mention the skill or /reload: the extension shows that itself, right under your recap.",
		...(criticProblems && criticProblems.length > 0
			? [
				"",
				"The reviewer found these writing-standard violations in your draft; the user saw the list and saved anyway:",
				...criticProblems.map((problem) => problem.omission
					? `- [${problem.test}] Anchor: ${clipText(problem.omission.anchor, 160)}; missing: ${problem.omission.missing} → ${problem.fix}`
					: `- [${problem.test}] ${clipText(problem.quote, 160)} → ${problem.fix}`),
			]
			: []),
		"",
		"Facts kept from the task:",
		`- The user's request: ${clipText(digest.request, 400) || "(not recorded)"}`,
		...(files.length > 0 ? [`- Files changed: ${files.join(", ")}${digest.changedFiles.length > files.length ? ", …" : ""}`] : []),
		...(digest.finalAnswer.trim() ? [`- Your final answer then:`, ...clipText(digest.finalAnswer, WRAP_UP_ANSWER_CHARS).split("\n").map((line) => `  > ${line}`)] : []),
	].join("\n");
}

/** The fixed block shown in the chat once a skill is saved, under the agent's recap. */
export function savedBlock(action: "create" | "update", name: string, path: string): string {
	return [`🧩 Skill "${name}" ${action === "update" ? "updated" : "created"}`, `   ${path}`, "   Run /reload to use it."].join("\n");
}

export interface ReferenceSkill {
	skillPath: string;
	skill: string;
	glossaryPath?: string;
}

export function referenceSkillDir(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(agentDir, "skills", "writing-great-skills");
}

/** writing-great-skills from this machine; undefined when it is not installed. */
export function loadReferenceSkill(dir: string = referenceSkillDir()): ReferenceSkill | undefined {
	const skillPath = join(dir, "SKILL.md");
	if (!existsSync(skillPath)) return undefined;
	const glossaryPath = join(dir, "GLOSSARY.md");
	return {
		skillPath,
		skill: readFileSync(skillPath, "utf8"),
		...(existsSync(glossaryPath) ? { glossaryPath } : {}),
	};
}

// ---- The writing standard as code: shared by the authoring brief and the critic ----

export interface StandardTest {
	id: string;
	title: string;
	rule: string;
}

/**
 * The tests every proposed skill must pass. SINGLE SOURCE for both the authoring brief
 * (the agent writes against them) and the critic prompt (the judge checks them), so the
 * two can never drift apart. The description template itself lives only in the brief.
 */
export const STANDARD_TESTS: readonly StandardTest[] = [
	{
		id: "description",
		title: "Description is triggers, not identity",
		rule:
			'First sentence ≤ 12 words: start with the user\'s verbs covering every variant the steps deliver, followed by object and scope (e.g. "Add, remove or replace a forwarded port in the desktop tunnel (homelab repo)"), not the mechanism. Then use when: 3–6 triggers in the user\'s language, one per distinct situation; if a step hands work to the user, include a prepare-only request ("подготовь, desktop выключен" / "don\'t apply, just prepare"). Then avoid when: 1–3. No other sentences. Target ≤ 400 characters.',
	},
	{
		id: "inputs",
		title: "Named inputs, declared once",
		rule:
			"Check BOTH directions. A value that will change next time is declared exactly once in ## Inputs; everywhere else it appears only as a named placeholder (<port>). A value that is the same on every run is a stable fact — write it literally; a placeholder like <name> or <unit> for a stable fact is a failure.",
	},
	{
		id: "steps",
		title: "Actor + observable criterion per step",
		rule:
			"Every step names its actor (agent | user); its Done when is observable by that actor; a step that depends on the user ends with the user's confirmation as the criterion; a user hand-off states exactly what the user receives (command text or file path) and what to check after running it; no action is assigned to two actors.",
	},
	{
		id: "coverage",
		title: "Triggers and steps cover each other",
		rule: "Every use-when situation has a step whose Done when verifies its outcome, and every step serves a listed situation. If the task covered only one variant, narrow the description to what the steps deliver; a removal trigger without a removal path fails.",
	},
	{
		id: "checkable",
		title: "Completion is observable with the actor's tools",
		rule: "A Done when asserts only what the step's actor can observe using that step's tools. In a mock or dry run assert the command that would run (e.g. the script calls curl http://127.0.0.1:<port>/), never the live result (HTTP 200); the live result belongs to the live step. Do not invent service behaviour (protocol, path, status code) not established by the task: make it a named input or use a plain TCP-connect check.",
	},
	{
		id: "procedure",
		title: "A procedure, not a log",
		rule:
			'The text describes the NEXT run; what was removed or replaced is included only when the next executor needs it; no history ("no longer", "was replaced").',
	},
	{
		id: "colocation",
		title: "Reference beside the step that uses it",
		rule:
			"Every reference item (command syntax, caveat, helper note) sits next to the step that uses it; the facts live in one section, not two.",
	},
	{
		id: "leading-words",
		title: "Leading words are pre-trained concepts",
		rule: "Every bold leading word in the body is a pre-trained concept and appears in the description.",
	},
	{
		id: "positive",
		title: "Rules say what to do",
		rule: "Every rule states the target behaviour; a sentence that only forbids is rewritten positively or deleted.",
	},
	{
		id: "noop",
		title: "No no-op lines",
		rule: "Every line changes what the executor does; a line any competent executor would take anyway is deleted.",
	},
];

/** Longest common directory of the changed files ("" = the project root itself). */
export function commonDir(files: readonly string[]): string {
	if (files.length === 0) return "";
	const segmentLists = files.map((file) => {
		const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
		return dir.length > 0 ? dir.split("/") : [];
	});
	const first = segmentLists[0] ?? [];
	const common: string[] = [];
	for (let i = 0; i < first.length; i++) {
		const segment = first[i] ?? "";
		if (segmentLists.every((segments) => segments[i] === segment && segments.length > i)) common.push(segment);
		else break;
	}
	return common.join("/");
}

export interface AuthoringInput {
	verdict: Required<Pick<Verdict, "name">> & Verdict;
	reference: ReferenceSkill;
	skillsDir: string;
	/** The task the skill came from; its changedFiles set the scope hint. */
	digest: TaskDigest;
	existingContent?: string;
}

export function authoringBrief(input: AuthoringInput): string {
	const { verdict, reference, skillsDir, digest, existingContent } = input;
	const updating = verdict.action === "update";
	const scopeDir = commonDir(digest.changedFiles);
	return [
		`[auto-skill] ${updating ? `Update the project skill "${verdict.name}"` : `Write a new project skill "${verdict.name}"`} from the task you just finished.`,
		...(verdict.reason ? [`Why: ${verdict.reason}`] : []),
		"",
		"Follow the writing-great-skills reference below exactly. It defines how this skill must be shaped:",
		"invocation (model-invoked here), the description's triggers, steps with checkable completion criteria,",
		"leading words, and pruning no-ops and duplication.",
		...(reference.glossaryPath ? [`Bold terms are defined in ${reference.glossaryPath}; read it when a term matters.`] : []),
		...(digest.changedFiles.length > 0
			? [
				"",
				`Scope: the task touched files under ${scopeDir || "the project root"}; name that scope in the first clause of the description.`,
			]
			: []),
		"",
		"The draft must pass these tests of the writing standard (the proposal is checked against them):",
		...STANDARD_TESTS.map((test) => `- ${test.id} — ${test.rule}`),
		"",
		"Rules for this skill:",
		"- Declare a value that changes next time exactly once in ## Inputs; everywhere else use a named",
		"  placeholder (<port>). Keep stable facts (real paths, scripts, commands, hosts) without placeholders.",
		"- Write the procedure as it will be executed the NEXT time; what you deleted or replaced during this",
		"  task is history, not part of the procedure.",
		"- Every step names its actor (agent or user) and a Done when that actor can observe; a user-dependent",
		"  step ends with the user's confirmation as the criterion.",
		"- One trigger per situation in the description; never two synonyms for the same situation.",
		'- Description template: "<user verbs covering delivered variants> <object> (<scope>) — use when …; avoid when …", at most 400 characters',
		"  (the validator allows 1024); an avoid-when list is required.",
		"- Base it only on the task you just finished in this session.",
		"- One SKILL.md, in English. The description may include trigger phrases in the language the user speaks.",
		`- Frontmatter: name: ${verdict.name}, and a description of at most 1024 characters.`,
		`- Do NOT write the file yourself. Call the \`${PROPOSE_TOOL}\` tool with name="${verdict.name}" and the full`,
		"  SKILL.md content. The user reviews and edits it before anything is saved.",
		`- The skill will live in ${skillsDir}/${verdict.name}/SKILL.md.`,
		...(updating && existingContent
			? ["", "Current version of the skill (keep what is still right, fix what the task proved wrong, add what is missing):", "````markdown", existingContent, "````"]
			: []),
		"",
		"## writing-great-skills reference",
		"````markdown",
		reference.skill,
		"````",
	].join("\n");
}
