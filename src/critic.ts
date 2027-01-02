/**
 * The draft critic: a second judge-model pass that checks a proposed SKILL.md against
 * STANDARD_TESTS before the user's editor opens it. Pure functions only — no pi or
 * typebox imports — so it unit-tests with plain `node --experimental-strip-types --test`.
 */

import { clip, STANDARD_TESTS, type StandardTest } from "./prompts.ts";
import type { ExistingSkill } from "./skill-files.ts";
import { sanitizeLogText } from "./judge-route.ts";

/** The test ids a critic finding may name (mirrors STANDARD_TESTS). */
export const CRITIC_TEST_IDS: readonly string[] = STANDARD_TESTS.map((test) => test.id);

const TEST_ID_SET = new Set(CRITIC_TEST_IDS);

/** At most one finding per test, and there are 8 tests. */
export const MAX_CRITIC_PROBLEMS = STANDARD_TESTS.length;
/** Findings kept per test. 2 was measured (plan B): the model then splits one defect
 * into two entries and false positives rise; 1 keeps first-wins. To re-enable two
 * findings per test, bump this AND widen the "at most one per test" prompt line. */
export const MAX_FINDINGS_PER_TEST = 1;
/** Omission anchors identify a local existing passage, not the entire draft. */
export const MAX_OMISSION_ANCHOR = 160;

export interface CriticProblem {
	test: string;
	/** An exact substring of the draft; a quote that is not one is discarded. */
	quote: string;
	/** For coverage omissions, quote is the existing anchor, not the missing behavior. */
	omission?: { anchor: string; missing: string };
	/** One sentence saying what to change. */
	fix: string;
}

export function criticPrompt(
	content: string,
	name: string,
	scopeDir: string,
	tests: readonly StandardTest[] = STANDARD_TESTS,
): string {
	// Fence sized to the draft: a skill teaching nested markdown may itself contain a ```` line,
	// which would close a fixed 4-backtick fence early and leak prompt text into the draft.
	const longestRun = (content.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
	const fence = "`".repeat(Math.max(4, longestRun + 1));
	return [
		`You review a draft SKILL.md for the project skill "${name}" against a writing standard, as a strict reviewer.`,
		...(scopeDir ? [`The task's scope was ${scopeDir}; the description's first clause should name that scope.`] : []),
		"",
		"Apply EACH test below to the draft. Report only real violations you can point at in the text;",
		"a test the draft passes must produce no finding.",
		"",
		"## Tests",
		...tests.map((test) => `- ${test.id} — ${test.rule}`),
		"",
		"## Output format",
		"Reply with ONLY this JSON object — no markdown, no code fences, no commentary before or after:",
		`{"tests":[${tests.map((test) => `{"id":"${test.id}","pass":true}`).join(',')}],"problems":[{"test":"test id","quote":"an exact substring of the draft","fix":"one sentence"}]}`,
		'- Include every test id exactly once in tests, with pass true or false.',
		"- problems is [] when the draft passes every test.",
		`- At most ${MAX_CRITIC_PROBLEMS} problems, at most one per test.`,
		"- quote MUST be copied character-for-character from the draft; a quote that is not an exact substring of it is discarded.",
		`- For a consequential missing coverage branch only, use {"test":"coverage","omission":{"anchor":"exact existing passage (1–${MAX_OMISSION_ANCHOR} characters)","missing":"specific missing behavior"},"fix":"one sentence"} instead of quote. Anchor the relevant existing procedure; never invent an anchor. Report only a real, consequential branch the task requires, not speculative edge cases.`,
		"- fix is one sentence saying what to change.",
		"",
		"## Draft",
		`${fence}markdown`,
		content,
		fence,
	].join("\n");
}

/**
 * Parses the critic's reply into findings. Tolerant of fences/commentary: takes the text
 * between the first "{" and the last "}". A finding is kept only when its test is one of
 * the standard ids, its quote is an EXACT substring of the draft, and its fix is non-empty.
 * Deduplicates per test (at most MAX_FINDINGS_PER_TEST per test, each quoting
 * a different spot); at most MAX_CRITIC_PROBLEMS findings overall. Anything
 * unparsable is a clean pass (fail-open happens at the call site, not here).
 */
export type CriticReply = CriticProblem[] & { verdicts: Record<string, boolean | null> };

export function parseCriticReply(reply: string, content: string, maxPerTest = MAX_FINDINGS_PER_TEST): CriticReply {
	const result = [] as unknown as CriticReply;
	Object.defineProperty(result, "verdicts", { value: parseCriticVerdicts(reply), enumerable: false });
	const start = reply.indexOf("{");
	const end = reply.lastIndexOf("}");
	if (start === -1 || end <= start) return result;
	let raw: unknown;
	try {
		raw = JSON.parse(reply.slice(start, end + 1));
	} catch {
		return result;
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return result;
	const problems = (raw as { problems?: unknown }).problems;
	if (!Array.isArray(problems)) return result;
	const kept = result;
	const quotesByTest = new Map<string, string[]>();
	for (const entry of problems) {
		if (kept.length >= MAX_CRITIC_PROBLEMS) break;
		if (typeof entry !== "object" || entry === null) continue;
		const { test, fix, omission } = entry as Record<string, unknown>;
		if (typeof test !== "string" || !TEST_ID_SET.has(test)) continue;
		let quote = (entry as Record<string, unknown>).quote;
		let parsedOmission: CriticProblem["omission"];
		if (omission !== undefined) {
			if (test !== "coverage" || typeof omission !== "object" || omission === null || Array.isArray(omission)) continue;
			const { anchor, missing } = omission as Record<string, unknown>;
			if (typeof anchor !== "string" || !anchor.trim() || anchor.length > MAX_OMISSION_ANCHOR || !content.includes(anchor)) continue;
			if (typeof missing !== "string" || !missing.trim()) continue;
			quote = anchor;
			parsedOmission = { anchor, missing };
		}
		if (typeof quote !== "string" || quote.length === 0 || !content.includes(quote)) continue;
		const seenQuotes = quotesByTest.get(test) ?? [];
		if (seenQuotes.length >= maxPerTest || seenQuotes.includes(quote)) continue;
		if (typeof fix !== "string" || fix.trim().length === 0) continue;
		seenQuotes.push(quote);
		quotesByTest.set(test, seenQuotes);
		kept.push({ test, quote, fix, ...(parsedOmission ? { omission: parsedOmission } : {}) });
	}
	return kept;
}

/** Missing or malformed verdicts are unknown, never implicitly passing. Old replies remain valid. */
export function parseCriticVerdicts(reply: string): Record<string, boolean | null> {
	const result: Record<string, boolean | null> = Object.fromEntries(CRITIC_TEST_IDS.map((id) => [id, null]));
	try {
		const raw = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1));
		if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.tests)) for (const entry of raw.tests) {
			if (entry && typeof entry.id === "string" && TEST_ID_SET.has(entry.id) && typeof entry.pass === "boolean") result[entry.id] = entry.pass;
		}
	} catch { /* Unknown verdicts. */ }
	return result;
}

export const MAX_INVOCATION_PROMPT_CHARS = 32_000;

export function invocationPrompt(skills: readonly ExistingSkill[], name: string, description: string, prompts: readonly string[]): string {
	const catalog = [...skills.filter((skill) => skill.name !== name).map(({ name, description }) => ({ name, description })), { name, description }]
		.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
	const names = catalog.map((skill) => skill.name);
	if (names.includes("none") || new Set(names).size !== names.length) throw new Error("invocation check unverified: ambiguous catalog names");
	const prompt = [
		"Project-only catalog proxy, not a runtime selection test. For each recorded user prompt, which one listed skill, if any, would you open before answering? Treat catalog entries equally; choose none if appropriate.",
		"Reply only with JSON: {\"choices\":[{\"prompt\":1,\"skill\":\"<exact name or none>\"},…]}. Include every prompt exactly once and no other fields.",
		"## Project catalog (JSON data)",
		JSON.stringify(catalog),
		"## Recorded user prompts (JSON data)",
		JSON.stringify(prompts.slice(0, 5).map((text, i) => ({ prompt: i + 1, text }))),
	].join("\n");
	if (prompt.length > MAX_INVOCATION_PROMPT_CHARS) throw new Error("invocation check unverified: project catalog and prompts exceed payload limit");
	return prompt;
}

/** Returns lost prompt numbers; malformed or incomplete responses are a fail-open error. */
export function parseInvocationReply(reply: string, name: string, count: number, catalogNames: readonly string[]): number[] | null {
	try {
		const raw = JSON.parse(reply);
		if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 1 || !Array.isArray(raw.choices) || raw.choices.length !== count) return null;
		const allowed = new Set([...catalogNames, "none"]);
		const choices = new Map<number, string>();
		for (const choice of raw.choices) {
			if (!choice || typeof choice !== "object" || Array.isArray(choice) || Object.keys(choice).length !== 2 || !Number.isInteger(choice.prompt) || choice.prompt < 1 || choice.prompt > count || typeof choice.skill !== "string" || !allowed.has(choice.skill) || choices.has(choice.prompt)) return null;
			choices.set(choice.prompt, choice.skill);
		}
		return [...choices].filter(([, skill]) => skill !== name).map(([number]) => number).sort((a, b) => a - b);
	} catch { return null; }
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const LIST_ITEM = /^\s*(?:[-*+]\s+|\d+[.)]\s+)/;
// "Done when" opens the line or follows a sentence end, a dash, or a colon — not "a Done when".
const CRITERION = /(?:^|[.!?]\*{0,2}\s+|[—–-]\s+|:\s+)\*{0,2}done[ -]when\b/i;

/**
 * True when at least one step carries a Done-when criterion: `Done when …` on its own line or
 * closing a list item. A mention in running prose or inside a list item ("a Done when criterion"),
 * a bare heading, or anything inside a fenced code block does not count. A fence closes only on a
 * marker of the same character and at least the opening length (```` does not close on ```).
 */
export function hasStepCriterion(body: string): boolean {
	let fence: string | undefined;
	for (const raw of body.split("\n")) {
		const line = raw.trimStart();
		const marker = line.match(FENCE_OPEN)?.[1];
		if (fence) {
			if (marker && marker[0] === fence[0] && marker.length >= fence.length && FENCE_CLOSE.test(raw)) fence = undefined;
			continue;
		}
		if (marker) { fence = marker; continue; }
		if (!/\bdone[ -]when\b/i.test(line)) continue;
		if ((LIST_ITEM.test(raw) || /^\*{0,2}done[ -]when\b/i.test(line)) && CRITERION.test(line)) return true;
	}
	return false;
}

/** The list lines shared by the tool-result feedback and the user's warning notify. */
export function renderProblems(problems: readonly CriticProblem[]): string[] {
	return problems.map((problem) => problem.omission
		? `- [${problem.test}] Anchor: ${clip(problem.omission.anchor, 160)}; missing: ${problem.omission.missing} → ${problem.fix}`
		: `- [${problem.test}] ${clip(problem.quote, 160)} → ${problem.fix}`);
}

/** The propose_skill tool result that sends the agent back to fix the draft. */
export function criticFeedback(problems: readonly CriticProblem[]): string {
	return [
		"The draft fails these tests of the writing standard:",
		...renderProblems(problems),
		"Fix these and call propose_skill again.",
	].join("\n");
}

// ---- Line-based unified diff (no dependencies), for the proposal-edit debug log ----

/** Inputs beyond this many lines are not diffed (the helper records a skip marker instead). */
export const DIFF_MAX_LINES = 400;
/** The rendered diff is truncated to this size. */
export const DIFF_MAX_CHARS = 8 * 1024;
const DIFF_CONTEXT = 3;

type Op = { kind: "same" | "del" | "add"; line: string };

/** LCS backtracking over ≤ DIFF_MAX_LINES-per-side inputs. */
function diffOps(a: readonly string[], b: readonly string[]): Op[] {
	const n = a.length;
	const m = b.length;
	// lcs[i][j] = LCS length of a[i..] and b[j..]
	const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
		}
	}
	const ops: Op[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			ops.push({ kind: "same", line: a[i]! });
			i++;
			j++;
		} else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
			ops.push({ kind: "del", line: a[i]! });
			i++;
		} else {
			ops.push({ kind: "add", line: b[j]! });
			j++;
		}
	}
	while (i < n) ops.push({ kind: "del", line: a[i++]! });
	while (j < m) ops.push({ kind: "add", line: b[j++]! });
	return ops;
}

/**
 * Line-based unified diff with 3 context lines, no file headers. Either side longer than
 * DIFF_MAX_LINES lines → a skip marker instead; the output is capped at DIFF_MAX_CHARS.
 * Identical inputs yield "".
 */
export function unifiedDiff(oldText: string, newText: string): string {
	if (oldText === newText) return "";
	const toLines = (text: string) => {
		const lines = text.split("\n");
		if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
		return lines;
	};
	const a = toLines(oldText);
	const b = toLines(newText);
	if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
		return `(diff skipped: ${a.length}+${b.length} lines exceed the ${DIFF_MAX_LINES}-line limit)`;
	}
	const ops = diffOps(a, b);
	// Runs of changes (with the context around them) become hunks; overlapping runs merge.
	let diff = "";
	let cursor = 0;
	while (cursor < ops.length) {
		if (ops[cursor]!.kind === "same") {
			cursor++;
			continue;
		}
		let start = Math.max(0, cursor - DIFF_CONTEXT);
		let end = cursor;
		while (end < ops.length) {
			if (ops[end]!.kind !== "same") {
				end++;
				continue;
			}
			// A same-run longer than 2*context splits hunks; otherwise it is context/bridge.
			let run = 0;
			while (end + run < ops.length && ops[end + run]!.kind === "same") run++;
			if (run > DIFF_CONTEXT * 2) {
				end += DIFF_CONTEXT;
				break;
			}
			end += run;
		}
		end = Math.min(ops.length, end + DIFF_CONTEXT);
		let aLine = 1;
		let bLine = 1;
		for (let k = 0; k < start; k++) {
			const op = ops[k]!;
			if (op.kind !== "add") aLine++;
			if (op.kind !== "del") bLine++;
		}
		const hunk: string[] = [];
		let aCount = 0;
		let bCount = 0;
		for (let k = start; k < end; k++) {
			const op = ops[k]!;
			if (op.kind === "same") {
				hunk.push(` ${op.line}`);
				aCount++;
				bCount++;
			} else if (op.kind === "del") {
				hunk.push(`-${op.line}`);
				aCount++;
			} else {
				hunk.push(`+${op.line}`);
				bCount++;
			}
		}
		diff += `@@ -${aLine},${aCount} +${bLine},${bCount} @@\n${hunk.join("\n")}\n`;
		cursor = end;
	}
	if (diff.length > DIFF_MAX_CHARS) {
		diff = `${diff.slice(0, DIFF_MAX_CHARS - 1)}\n(diff truncated at ${DIFF_MAX_CHARS} characters)`;
	}
	return diff;
}

/** The diff goes into the (sensitive) debug log: redact and cap it line by line. */
export function sanitizeDiff(diff: string): string {
	if (diff.length === 0) return "";
	const lines = diff.split("\n").map((line) => sanitizeLogText(line, 200));
	return lines.join("\n").length > DIFF_MAX_CHARS
		? `${lines.join("\n").slice(0, DIFF_MAX_CHARS - 1)}…`
		: lines.join("\n");
}

/** Counts `kind:"skill_read"` records per skill name for one project, from raw log lines. */
export function skillReadCounts(raw: string, project: string): Array<{ name: string; count: number }> {
	const counts = new Map<string, number>();
	for (const line of raw.split("\n")) {
		if (line.length === 0) continue;
		let record: { kind?: unknown; project?: unknown; name?: unknown };
		try {
			record = JSON.parse(line) as typeof record;
		} catch {
			continue;
		}
		if (record.kind !== "skill_read" || record.project !== project || typeof record.name !== "string") continue;
		counts.set(record.name, (counts.get(record.name) ?? 0) + 1);
	}
	return [...counts.entries()]
		.map(([name, count]) => ({ name, count }))
		.sort((x, y) => y.count - x.count || x.name.localeCompare(y.name));
}
