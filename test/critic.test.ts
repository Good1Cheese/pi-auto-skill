/**
 * Critic-loop tests for src/critic.ts + the controller's critic phase (plain node):
 *   node --experimental-strip-types --test test/critic.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import { AutoSkillController, reviewUI, type AutoSkillHost, type Proposal } from "../src/controller.ts";
import { criticPrompt, MAX_CRITIC_PROBLEMS, MAX_FINDINGS_PER_TEST, parseCriticReply, invocationPrompt, parseInvocationReply, hasStepCriterion, renderProblems, unifiedDiff, sanitizeDiff, DIFF_MAX_LINES, DIFF_MAX_CHARS, skillReadCounts } from "../src/critic.ts";
import { skillReadName } from "../src/skill-files.ts";
import { DEFAULT_CRITIC, MAX_CRITIC_ROUNDS, resolveCriticConfig, validateConfigSchema, applyVerdictToRecord } from "../src/judge-route.ts";
import { STANDARD_TESTS } from "../src/prompts.ts";
import type { ProjectState } from "../src/project-state.ts";

// ---- criticPrompt ----

test("criticPrompt lists all 8 standard test ids, the JSON contract, and the context", () => {
	const ids = ["description", "inputs", "steps", "coverage", "checkable", "procedure", "colocation", "leading-words", "positive", "noop"];
	const prompt = criticPrompt("# draft\n\nBody.", "deploy-staging", "/proj/ci");
	for (const id of ids) assert.ok(prompt.includes(`- ${id} —`), `prompt must list test ${id}`);
	assert.ok(prompt.includes('"deploy-staging"'));
	assert.ok(prompt.includes("/proj/ci"));
	assert.ok(prompt.includes('"problems"'));
	assert.ok(prompt.includes("exact substring"));
	assert.match(prompt, /ONLY this JSON object/);
	assert.match(prompt, /no markdown/);
	assert.ok(prompt.includes("# draft"));
});

test("criticPrompt omits the scope line without a scope dir", () => {
	const prompt = criticPrompt("# draft", "x", "");
	assert.doesNotMatch(prompt, /scope was/);
});

// ---- parseCriticReply ----

const DRAFT = "Deploy the tunnel with port 30141. Then nothing goes to the LAN.";

test("parseCriticReply keeps findings with a known test id, an exact quote, and a fix", () => {
	const reply = JSON.stringify({
		problems: [{ test: "inputs", quote: "port 30141", fix: "Declare it once in ## Inputs." }],
	});
	assert.deepEqual(parseCriticReply(reply, DRAFT), [
		{ test: "inputs", quote: "port 30141", fix: "Declare it once in ## Inputs." },
	]);
});

test("parseCriticReply drops findings with an unknown test id", () => {
	const reply = JSON.stringify({ problems: [{ test: "vibes", quote: "port 30141", fix: "x" }] });
	assert.deepEqual(parseCriticReply(reply, DRAFT), []);
});

test("parseCriticReply drops findings whose quote is not an exact substring of the draft", () => {
	const reply = JSON.stringify({ problems: [{ test: "noop", quote: "NOT PRESENT IN THE DRAFT", fix: "x" }] });
	assert.deepEqual(parseCriticReply(reply, DRAFT), []);
});

test("parseCriticReply drops findings with an empty fix and non-string fields", () => {
	const reply = JSON.stringify({
		problems: [
			{ test: "noop", quote: "port 30141", fix: "   " },
			{ test: "noop", quote: "port 30141" },
			"junk",
		],
	});
	assert.deepEqual(parseCriticReply(reply, DRAFT), []);
});

test("parseCriticReply collapses duplicate quotes per test and caps at the maximum", () => {
	const problems = Array.from({ length: MAX_CRITIC_PROBLEMS + 2 }, (_, i) => ({
		test: "positive",
		quote: "port 30141",
		fix: `fix ${i}`,
	}));
	const parsed = parseCriticReply(JSON.stringify({ problems }), DRAFT);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0]?.fix, "fix 0");
});

test("parseCriticReply tolerates fenced replies and returns [] for garbage", () => {
	const fenced = '```json\n{"problems":[{"test":"noop","quote":"port 30141","fix":"Delete it."}]}\n```';
	assert.equal(parseCriticReply(fenced, DRAFT)[0]?.test, "noop");
	assert.deepEqual(parseCriticReply("the draft looks fine to me", DRAFT), []);
	assert.deepEqual(parseCriticReply('{"problems":"nope"}', DRAFT), []);
});

test("null and malformed roots remain unverified without throwing", async () => {
	for (const reply of ["null", "[null]", "{}", "garbage"]) {
		const parsed = parseCriticReply(reply, DRAFT);
		assert.equal(parsed.length, 0);
		assert.ok(Object.values(parsed.verdicts).every((v) => v === null));
	}
	const { controller, proposal, calls } = await briefController({ criticReplies: ["null"] });
	await controller.onProposal(proposal);
	assert.equal(calls.edit, 1);
	assert.match(calls.notify[0]!.message, /unverified/);
});

test("coverage omission requires a bounded exact anchor and specific missing behavior", () => {
	const omission = { anchor: "port 30141", missing: "What to do when the tunnel fails" };
	const parsed = parseCriticReply(JSON.stringify({ problems: [{ test: "coverage", omission, fix: "Describe recovery." }] }), DRAFT);
	assert.deepEqual(parsed, [{ test: "coverage", quote: omission.anchor, omission, fix: "Describe recovery." }]);
	assert.deepEqual(renderProblems(parsed), ["- [coverage] Anchor: port 30141; missing: What to do when the tunnel fails → Describe recovery."]);
	for (const bad of [
		{ anchor: "not present", missing: "recovery" }, { anchor: " ", missing: "recovery" },
		{ anchor: "x".repeat(161), missing: "recovery" }, { anchor: "port 30141", missing: "  " },
		{ anchor: 42, missing: "recovery" }, null, "port 30141",
	]) {
		assert.deepEqual(parseCriticReply(JSON.stringify({ problems: [{ test: "coverage", omission: bad, fix: "Fix it." }] }), DRAFT + "x".repeat(161)), []);
	}
	assert.deepEqual(parseCriticReply(JSON.stringify({ problems: [{ test: "inputs", omission, fix: "Fix it." }] }), DRAFT), []);
	assert.match(criticPrompt(DRAFT, "x", ""), /real, consequential branch/);
});

test("renderProblems formats quote → fix", () => {
	assert.deepEqual(renderProblems([{ test: "noop", quote: "port 30141", fix: "Delete it." }]), ["- [noop] port 30141 → Delete it."]);
});

// ---- the controller's critic loop ----

const VALID_DRAFT = [
	"---",
	"name: deploy-staging",
	"description: Deploy the staging tunnel (in the homelab repo) — use when pushing ci/deploy.sh again; avoid when the tunnel host changed.",
	"---",
	"",
	"## Inputs",
	"- <port>: the tunnel port",
	"",
	"## Steps",
	"1. Run deploy.sh. Done when the tunnel answers on <port>.",
	"Additional operational detail. ".repeat(30),
].join("\n");

const VERDICT_JSON = JSON.stringify({ action: "create", name: "deploy-staging", signal: "recurrence", reason: "repeats weekly" });
const PROBLEMS_JSON = JSON.stringify({
	problems: [{ test: "description", quote: "Deploy the staging tunnel", fix: "Lead with the verb and name the scope." }],
});
const TASK_DIGEST = {
	request: "deploy feat/x to staging",
	steps: ["bash: git push"],
	changedFiles: ["ci/deploy.sh"],
	finalAnswer: "Deployed.",
	errors: [],
	recovered: false,
	corrections: [],
	verification: [],
	recurrence: { count: 1, examples: ["deploy staging again"] },
};

interface FakeHostOptions {
	criticReplies: Array<string | Error>;
	rounds?: number;
}

function fakeHost(options: FakeHostOptions) {
	const calls = {
		notify: [] as Array<{ message: string; type?: string }>,
		edit: 0,
		critic: 0,
		criticErrors: [] as string[],
		saved: [] as string[],
		briefs: [] as string[],
		proposalLogs: [] as unknown[],
	};
	let replyIndex = 0;
	const host: AutoSkillHost = {
		hasUI: true,
		isSubagent: false,
		projectRoot: "/proj",
		skillsDir: "/proj/.agents/skills",
		readState: (): ProjectState => ({ enabled: true, declined: [] }),
		writeState: () => {},
		listSkills: () => [],
		readSkill: () => undefined,
		loadReference: () => ({ skillPath: "/ref/SKILL.md", skill: "# ref" }),
		judge: async () => VERDICT_JSON,
		criticConfig: () => ({ ...DEFAULT_CRITIC, ...(options.rounds !== undefined ? { rounds: options.rounds } : {}) }),
		critic: async () => {
			calls.critic++;
			const reply = options.criticReplies[replyIndex++];
			if (reply instanceof Error) throw reply;
			return reply ?? '{"problems":[]}';
		},
		onCriticError: (message) => calls.criticErrors.push(message),
		logProposalEdit: (record) => calls.proposalLogs.push(record),
		onJudgeVerdict: () => {},
		confirm: async () => true,
		notify: (message, type) => calls.notify.push({ message, type }),
		edit: async () => {
			calls.edit++;
			return VALID_DRAFT;
		},
		sendBrief: (text) => calls.briefs.push(text),
		saveSkill: (_name, _content) => "/proj/.agents/skills/deploy-staging/SKILL.md",
	};
	return { host, calls };
}

async function briefController(options: FakeHostOptions) {
	const { host, calls } = fakeHost(options);
	const controller = new AutoSkillController(host);
	const outcome = await controller.onTaskFinished(TASK_DIGEST, 10);
	assert.equal(outcome.kind, "briefed");
	assert.equal(calls.briefs.length, 1);
	assert.match(calls.briefs[0]!, /Scope: the task touched files under ci/);
	const proposal: Proposal = { name: "deploy-staging", content: VALID_DRAFT };
	return { controller, proposal, calls };
}

test("critic problems on round 1 go back to the agent; a clean round 2 reaches the editor", async () => {
	const { controller, proposal, calls } = await briefController({ criticReplies: [PROBLEMS_JSON, '{"problems":[]}'] });

	const first = await controller.onProposal(proposal);
	assert.equal(first.ok, false);
	assert.match(first.message, /The draft fails these tests of the writing standard:/);
	assert.match(first.message, /\[description\] Deploy the staging tunnel → Lead with the verb and name the scope\./);
	assert.match(first.message, /Fix these and call propose_skill again\./);
	assert.equal(calls.edit, 0, "the editor must not open while fix rounds remain");
	assert.equal(calls.notify.length, 0);
	assert.equal(calls.critic, 1);

	const second = await controller.onProposal(proposal);
	assert.equal(second.ok, true);
	assert.match(second.message, /Saved to/);
	assert.equal(calls.edit, 1);
	assert.equal(calls.critic, 2);
	assert.match(calls.notify[0]!.message, /verdicts incomplete/);
});

test("exhausted critic rounds open the editor and warn with the problems", async () => {
	const { controller, proposal, calls } = await briefController({ criticReplies: [PROBLEMS_JSON], rounds: 1 });

	const result = await controller.onProposal(proposal);
	assert.equal(result.ok, true);
	assert.match(result.message, /writing-standard violations/);
	assert.match(result.message, /\[description\]/);
	assert.equal(calls.critic, 1);
	assert.equal(calls.edit, 1);
	assert.equal(calls.notify.length, 1);
	assert.equal(calls.notify[0]!.type, "warning");
	assert.match(calls.notify[0]!.message, /failed the writing standard checks/);
	assert.match(calls.notify[0]!.message, /\[description\]/);
});

test("a critic quote that is not a substring is dropped and incomplete verdicts warn", async () => {
	const reply = JSON.stringify({ problems: [{ test: "noop", quote: "NOT IN THE DRAFT", fix: "x" }] });
	const { controller, proposal, calls } = await briefController({ criticReplies: [reply] });
	const result = await controller.onProposal(proposal);
	assert.equal(result.ok, true);
	assert.equal(calls.edit, 1);
	assert.match(calls.notify[0]!.message, /verdicts incomplete/);
	assert.doesNotMatch(result.message, /fails these tests/);
});

test("a critic failure is fail-open: logged, editor opens anyway", async () => {
	const { controller, proposal, calls } = await briefController({ criticReplies: [new Error("model unreachable")] });
	const result = await controller.onProposal(proposal);
	assert.equal(result.ok, true);
	assert.match(result.message, /Saved to/);
	assert.equal(calls.edit, 1);
	assert.equal(calls.criticErrors.filter((message) => message.includes("model unreachable")).length, 1);
	assert.ok(calls.criticErrors.some((message) => message.includes("model unreachable")));
});

test("critic disabled skips the loop entirely", async () => {
	const { controller, proposal, calls } = await briefController({ criticReplies: [], rounds: 0 });
	const result = await controller.onProposal(proposal);
	assert.equal(result.ok, true);
	assert.equal(calls.critic, 0);
	assert.equal(calls.edit, 1);
});

test("an edited proposal is logged as a diff record", async () => {
	const { host, calls } = fakeHost({ criticReplies: [] });
	(host.edit as (title: string, text: string) => Promise<string>) = async (_title, text) => `${text}\n\nEdited line.\n`;
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished(TASK_DIGEST, 10);
	const result = await controller.onProposal({ name: "deploy-staging", content: VALID_DRAFT });
	assert.equal(result.ok, true);
	assert.equal(calls.proposalLogs.length, 1);
	const record = calls.proposalLogs[0] as { kind: string; edited: boolean; diff: string; proposalChars: number; savedChars: number };
	assert.equal(record.kind, "proposal");
	assert.equal(record.edited, true);
	assert.match(record.diff, /\+Edited line\./);
	assert.ok(record.proposalChars > 0 && record.savedChars > record.proposalChars);
});

// ---- critic config ----

test("critic config: default is enabled with 2 rounds; rounds 0..3 are valid", () => {
	assert.deepEqual(resolveCriticConfig(undefined), DEFAULT_CRITIC);
	assert.deepEqual(DEFAULT_CRITIC, { enabled: true, rounds: 2 });
	assert.equal(MAX_CRITIC_ROUNDS, 3);
	assert.equal(validateConfigSchema({}), undefined);
	assert.equal(validateConfigSchema({ critic: {} }), undefined);
	assert.equal(validateConfigSchema({ critic: { rounds: 0 } }), undefined);
	assert.equal(validateConfigSchema({ critic: { rounds: 3, enabled: false } }), undefined);
	// The critic check must fire even without a judge section (that path returns early).
	assert.equal(validateConfigSchema({ critic: { rounds: 4 } }), "critic.rounds: expected an integer between 0 and 3");
	assert.equal(validateConfigSchema({ critic: { rounds: -1 } }), "critic.rounds: expected an integer between 0 and 3");
	assert.equal(validateConfigSchema({ critic: { rounds: "x" } }), "critic.rounds: expected an integer between 0 and 3");
	assert.equal(validateConfigSchema({ critic: { enabled: "yes" } }), "critic.enabled: expected a boolean");
	assert.equal(validateConfigSchema({ critic: "x" }), "critic: expected an object");
	assert.equal(validateConfigSchema({ critic: { rounds: 2.5 } }), "critic.rounds: expected an integer between 0 and 3");
});

test("resolveCriticConfig ignores bad fields instead of failing", () => {
	assert.deepEqual(resolveCriticConfig("x"), DEFAULT_CRITIC);
	assert.deepEqual(resolveCriticConfig({ rounds: 9 }), { enabled: true, rounds: 2 });
	assert.deepEqual(resolveCriticConfig({ rounds: 1 }), { enabled: true, rounds: 1 });
	assert.deepEqual(resolveCriticConfig({ enabled: false }), { enabled: false, rounds: 2 });
});

// ---- the judge debug record keeps the signal (observability fix) ----

test("applyVerdictToRecord stores signal and sanitizes the reason", () => {
	const record = {
		ts: 1,
		project: "/p",
		route: [],
		source: "user" as const,
		attempts: [],
		verdict: null,
		replyHead: "",
	};
	applyVerdictToRecord(record, { action: "create", name: "x", reason: "a  \tb", signal: "recurrence" });
	assert.deepEqual(record.verdict, { action: "create", name: "x", reason: "a b", signal: "recurrence" });
	applyVerdictToRecord(record, null);
	assert.equal(record.verdict, null);
});

// ---- unifiedDiff ----

test("unifiedDiff renders a known hunk pair and skips identical input", () => {
	assert.equal(unifiedDiff("same\nsame\n", "same\nsame\n"), "");
	const diff = unifiedDiff("a\nb\nc\nd\ne\nf\ng\nh\n", "a\nb\nc\nD\ne\nf\ng\nh\n");
	assert.equal(diff, "@@ -1,8 +1,8 @@\n a\n b\n c\n-d\n+D\n e\n f\n g\n h\n");
	const added = unifiedDiff("one\n", "one\ntwo\n");
	assert.match(added, /\+two/);
	const removed = unifiedDiff("one\ntwo\n", "one\n");
	assert.match(removed, /-two/);
});

// ---- skill read counter ----

test("skillReadName matches <skillsDir>/<name>/SKILL.md only", () => {
	const dir = "/proj/.agents/skills";
	assert.equal(skillReadName(dir, "/proj/.agents/skills/deploy-staging/SKILL.md"), "deploy-staging");
	assert.equal(skillReadName(dir, ".agents/skills/deploy-staging/SKILL.md", "/proj"), "deploy-staging");
	assert.equal(skillReadName(dir, "/proj/.agents/skills/Deploy Staging/SKILL.md"), undefined);
	assert.equal(skillReadName(dir, "/proj/.agents/skills/deploy-staging/README.md"), undefined);
	assert.equal(skillReadName(dir, "/proj/.agents/skills/deploy-staging/nested/SKILL.md"), undefined);
	assert.equal(skillReadName(dir, "/etc/passwd"), undefined);
	assert.equal(skillReadName(dir, undefined), undefined);
});

test("skillReadCounts tallies skill_read records per name for one project", () => {
	const raw = [
		JSON.stringify({ ts: 1, project: "/p", kind: "skill_read", name: "a" }),
		JSON.stringify({ ts: 2, project: "/p", kind: "skill_read", name: "a" }),
		JSON.stringify({ ts: 3, project: "/p", kind: "skill_read", name: "b" }),
		JSON.stringify({ ts: 4, project: "/other", kind: "skill_read", name: "a" }),
		JSON.stringify({ ts: 5, project: "/p", kind: "proposal", name: "a", path: "x", proposalChars: 1, savedChars: 1, edited: true, diff: "" }),
		"not json",
	].join("\n");
	assert.deepEqual(skillReadCounts(raw, "/p"), [
		{ name: "a", count: 2 },
		{ name: "b", count: 1 },
	]);
	assert.deepEqual(skillReadCounts("", "/p"), []);
});

// ---- Plan B: two distinct findings per test (MAX_FINDINGS_PER_TEST) ----

test("parseCriticReply keeps one quote per test by default; a higher maxPerTest keeps distinct quotes", () => {
	const content = "alpha beta gamma";
	const problems = [
		{ test: "inputs", quote: "alpha", fix: "f1" },
		{ test: "inputs", quote: "gamma", fix: "f2" },
		{ test: "inputs", quote: "beta", fix: "f3" },
		{ test: "inputs", quote: "alpha", fix: "f4" },
	];
	assert.deepEqual(
		parseCriticReply(JSON.stringify({ problems }), content).map((p) => p.quote),
		["alpha"],
		"the default is first-wins, one per test",
	);
	assert.deepEqual(
		parseCriticReply(JSON.stringify({ problems }), content, 2).map((p) => p.quote),
		["alpha", "gamma"],
		"maxPerTest=2 keeps two distinct quotes; a third distinct quote and duplicate quotes are dropped",
	);
	assert.equal(MAX_FINDINGS_PER_TEST, 1);
});

test("criticPrompt keeps the one-finding-per-test cap, 4-backtick fence, and the both-directions inputs rule", () => {
	const prompt = criticPrompt("# draft", "x", "");
	assert.match(prompt, /at most one per test/);
	assert.ok(prompt.includes("````markdown"), "the draft fence must be 4 backticks");
	assert.ok(!prompt.includes("\n```markdown\n"), "no bare 3-backtick markdown fence may remain");
	// The reverse rule (stable fact vs per-run value) must be part of the inputs test text.
	assert.ok(prompt.includes("Check BOTH directions"));
	assert.ok(prompt.includes("is a stable fact"));
	assert.ok(prompt.includes("write it literally"));
});

test("the draft fence grows past any backtick run inside the draft", () => {
	// A skill teaching nested markdown carries its own 4-backtick fence; a fixed
	// fence would close early and let prompt text read as part of the draft.
	const nested = "# draft\n\n````markdown\ninner\n````\n";
	const prompt = criticPrompt(nested, "x", "");
	assert.ok(prompt.includes("\n`````markdown\n"), "fence must be one backtick longer than the longest run in the draft");
	assert.ok(prompt.endsWith("\n`````"), "closing fence matches the opening one");
	assert.equal(criticPrompt("``", "x", "").includes("\n````markdown\n"), true, "short runs keep the 4-backtick minimum");
});

test("a critic failure in round 2 does not resurrect round-1 findings (editor opens, no warning)", async () => {
	const { controller, proposal, calls } = await briefController({
		criticReplies: [PROBLEMS_JSON, new Error("model unreachable on round 2")],
	});
	const first = await controller.onProposal(proposal);
	assert.equal(first.ok, false);
	const second = await controller.onProposal(proposal);
	assert.equal(second.ok, true);
	assert.match(second.message, /Saved to/);
	assert.equal(calls.edit, 1);
	assert.match(calls.notify[0]!.message, /check failed/);
	assert.doesNotMatch(calls.notify[0]!.message, /\[description\]/);
	assert.equal(calls.criticErrors.filter((message) => message.includes("model unreachable")).length, 1);
});

// ---- sanitizeDiff caps and redaction (debug-log hygiene) ----

test("unifiedDiff skips inputs beyond 400 lines with a marker that sanitizeDiff passes through", () => {
	const a = Array.from({ length: DIFF_MAX_LINES + 1 }, (_, i) => `line ${i}`).join("\n");
	const b = `${a}\nextra`;
	const diff = unifiedDiff(a, b);
	assert.match(diff, /\(diff skipped: 401\+402 lines exceed the 400-line limit\)/);
	assert.equal(sanitizeDiff(diff), diff);
});

test("unifiedDiff truncates at 8192 characters and sanitizeDiff caps the result", () => {
	const line = "padding words to reach a realistic line length for the diff body";
	const a = Array.from({ length: 200 }, (_, i) => `${line} old ${i}`).join("\n");
	const b = Array.from({ length: 200 }, (_, i) => `${line} new ${i}`).join("\n");
	const diff = unifiedDiff(a, b);
	assert.ok(diff.length > DIFF_MAX_CHARS, "the raw diff must exceed the cap for this test to mean anything");
	assert.ok(diff.includes("(diff truncated at 8192 characters)"));
	const clean = sanitizeDiff(diff);
	assert.ok(clean.length <= DIFF_MAX_CHARS);
	assert.ok(clean.endsWith("…"));
});

test("sanitizeDiff redacts secrets line-by-line in a rendered diff", () => {
	const a = "const x = 1\ntoken: abc\nkey sk-abc123def456ghi789\n";
	const b = "const x = 2\ntoken: abc\nkey sk-abc123def456ghi789\n";
	const clean = sanitizeDiff(unifiedDiff(a, b));
	assert.ok(clean.includes("token: [REDACTED]"));
	assert.ok(!clean.includes("sk-abc123def456ghi789"));
	assert.ok(clean.includes("[REDACTED] end") === false);
	assert.ok(clean.split("\n").some((l) => l.includes("const x = 2")));
});


test("critic verdicts distinguish pass, fail, omitted, and legacy", () => {
	const parsed = parseCriticReply('{"tests":[{"id":"description","pass":true},{"id":"steps","pass":false}],"problems":[]}', DRAFT);
	assert.equal(parsed.verdicts.description, true);
	assert.equal(parsed.verdicts.steps, false);
	assert.equal(parsed.verdicts.coverage, null);
	assert.equal(parseCriticReply('{"problems":[]}', DRAFT).verdicts.description, null);
	assert.match(criticPrompt(DRAFT, "x", ""), /"tests"/);
});

test("invocation catalog is neutral, complete, ordered and bounded; replies are strict", () => {
	const old = {name:"old",description:"x".repeat(250) + "TAIL",path:"/x"};
	const prompt = invocationPrompt([old], "new", "new description", ["first", "second"]);
	assert.ok(prompt.includes(old.description));
	assert.ok(prompt.indexOf('"name":"new"') < prompt.indexOf('"name":"old"'));
	assert.doesNotMatch(prompt, /candidate|proposed/i);
	assert.equal(prompt, invocationPrompt([{name:"new",description:"new description",path:"/y"}], "old", old.description, ["first", "second"]));
	assert.throws(() => invocationPrompt([old], "new", "x".repeat(33_000), ["first"]), /payload limit/);
	assert.throws(() => invocationPrompt([{...old,name:"none"}], "new", "x", ["first"]), /ambiguous/);
	const reply = (a: string, b: string) => JSON.stringify({choices:[{prompt:1,skill:a},{prompt:2,skill:b}]});
	const parse = (s: string) => parseInvocationReply(s, "new", 2, ["new", "old"]);
	assert.deepEqual(parse(reply("new", "new")), []);
	assert.deepEqual(parse(reply("new", "old")), [2]);
	assert.deepEqual(parse(reply("none", "none")), [1,2]);
	for (const bad of ["garbage", reply("unknown", "none"), '{"choices":[{"prompt":1,"skill":"new"}]}', '{"choices":[{"prompt":1,"skill":"new"},{"prompt":1,"skill":"old"}]}', '{"choices":[{"prompt":1,"skill":"new","extra":1},{"prompt":2,"skill":"old"}]}', '{"choices":[{"prompt":1,"skill":"new"},{"prompt":2,"skill":"old"}],"extra":1}']) assert.equal(parse(bad), null);
});

test("invocation failure requests exactly one extra revision and lists every prompt", async () => {
	const clean = JSON.stringify({tests: STANDARD_TESTS.map(({id}) => ({id, pass:true})), problems:[]});
	const long = "remove the forwarded port ".repeat(12);
	const { host, calls } = fakeHost({ criticReplies: [clean, '{"choices":[{"prompt":1,"skill":"none"},{"prompt":2,"skill":"none"}]}' ], rounds: 1 });
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished({ ...TASK_DIGEST, userPrompts: [long, "prepare the tunnel only"] }, 10);
	const proposal = { name: "deploy-staging", content: VALID_DRAFT };
	const first = await controller.onProposal(proposal);
	assert.equal(first.ok, false);
	assert.match(first.message, /\[invocation\] chosen for none of the 2 recorded prompts/);
	assert.ok(first.message.includes(`1: ${long}\n2: prepare the tunnel only`), "later prompts survive the quote clip");
	assert.equal(calls.edit, 0);
	assert.equal((await controller.onProposal(proposal)).ok, true);
	assert.equal(calls.critic, 2);
	assert.equal(calls.edit, 1);
	assert.ok(calls.criticErrors.some((e) => e.includes("revised draft was not rechecked")));
	assert.match(calls.notify[0]!.message, /revised draft was not rechecked/);
});

test("debug-off interactive adapter warns before editor and cancellation prevents saving", async () => {
	const clean = JSON.stringify({ tests: STANDARD_TESTS.map(({ id }) => ({ id, pass: true })), problems: [] });
	for (const invocation of ['{"choices":[{"prompt":1,"skill":"unknown"}]}', '{"choices":[{"prompt":1,"skill":"deploy-staging"},{"prompt":2,"skill":"none"}]}']) {
		const { host } = fakeHost({ criticReplies: [clean, invocation], rounds: 1 });
		const events: string[] = [];
		let saved = false;
		host.onCriticError = undefined; // debug disabled
		Object.assign(host, reviewUI(() => ({
			notify(message: string) { events.push(message); },
			async editor() { events.push("editor"); return undefined; },
		})));
		host.saveSkill = () => { saved = true; return "/unexpected"; };
		const controller = new AutoSkillController(host);
		const prompts = invocation.includes('"prompt":2') ? ["deploy staging", "private request"] : ["deploy staging"];
		await controller.onTaskFinished({ ...TASK_DIGEST, userPrompts: prompts }, 10);
		await controller.onProposal({ name: "deploy-staging", content: VALID_DRAFT });
		assert.match(events[0]!, /Invocation check/);
		assert.equal(events[1], "editor");
		assert.ok(events.every((event) => !event.includes("private request")));
		assert.equal(saved, false);
	}
});

test("unknown invocation choice is unverified and never requests a revision", async () => {
	const clean = JSON.stringify({tests: STANDARD_TESTS.map(({id}) => ({id, pass:true})), problems:[]});
	const {host, calls} = fakeHost({criticReplies:[clean, '{"choices":[{"prompt":1,"skill":"unknown"}]}'], rounds:1});
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished({...TASK_DIGEST, userPrompts:["deploy staging"]}, 10);
	assert.equal((await controller.onProposal({name:"deploy-staging", content:VALID_DRAFT})).ok, true);
	assert.equal(calls.critic, 2);
	assert.equal(calls.edit, 1);
	assert.ok(calls.criticErrors.some((e) => e.includes("unverified: invalid reply")));
	assert.match(calls.notify[0]!.message, /Invocation check unverified/);
});

test("invocation: chosen for some prompts passes without a revision, the misses are logged", async () => {
	const clean = JSON.stringify({tests: STANDARD_TESTS.map(({id}) => ({id, pass:true})), problems:[]});
	const { host, calls } = fakeHost({ criticReplies: [clean, '{"choices":[{"prompt":1,"skill":"deploy-staging"},{"prompt":2,"skill":"none"}]}'], rounds: 1 });
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished({ ...TASK_DIGEST, userPrompts: ["deploy staging again", "unrelated request"] }, 10);
	const result = await controller.onProposal({name:"deploy-staging", content: VALID_DRAFT});
	assert.equal(result.ok, true);
	assert.equal(calls.critic, 2);
	assert.equal(calls.edit, 1);
	assert.ok(calls.criticErrors.some((e) => /chosen for 1 of 2 seen prompts.*prompt numbers 2/.test(e)));
	assert.ok(calls.criticErrors.every((e) => !e.includes("unrelated request")));
	assert.match(calls.notify[0]!.message, /chosen for 1 of 2 recorded prompts/);
	assert.equal(hasStepCriterion("## Steps\n1. Run deploy.sh. Done when the tunnel answers on <port>."), true);
	assert.equal(hasStepCriterion("## Steps\n1. Run deploy.sh.\n   **Done when**: `systemctl is-active` prints active."), true);
	assert.equal(hasStepCriterion("## Steps\n1. Run deploy.sh — Done when ok.\n2. **Sync.** Done when: grep is empty."), true);
	assert.equal(hasStepCriterion("## Done when\nEach step names its actor and a Done when that actor can observe. ".repeat(20)), false);
	assert.equal(hasStepCriterion("## Steps\n- Each step must have a Done when criterion.\n- Another rule about Done when lines."), false);
	assert.equal(hasStepCriterion("## Steps\n```\n1. Run deploy.sh. Done when ok.\n```"), false);
	assert.equal(hasStepCriterion("## Steps\n~~~~\nDone when: fenced with tildes.\n~~~~"), false);
	assert.equal(hasStepCriterion("## Steps\n````\n```\nDone when: inside the inner fence.\n```\n````"), false);
	assert.equal(hasStepCriterion("## Steps\n````bash\n```\nDone when: still inside.\n````\n1. Run it.\n   Done when: after the block."), true);
	assert.equal(hasStepCriterion("## Steps\nRun deploy.sh and make sure the tunnel answers on <port>."), false);
});

test("structural gate rejects a long body whose only Done when is prose, a heading, or fenced", async () => {
	const { controller, calls } = await briefController({criticReplies: []});
	const filler = "Additional operational detail. ".repeat(30);
	const step = "1. Run deploy.sh. Done when the tunnel answers on <port>.";
	assert.ok(VALID_DRAFT.includes(step), "fixture contains the step line");
	for (const content of [
		VALID_DRAFT.replace(step, "1. Run deploy.sh.").replace("## Steps", "## Steps\nEach step names its actor and a Done when that actor can observe."),
		VALID_DRAFT.replace(step, "1. Run deploy.sh.").replace("## Steps", "## Done when\n## Steps"),
		VALID_DRAFT.replace(step, "- Each step must have a Done when criterion."),
		VALID_DRAFT.replace(step, "````\n" + step + "\n````"),
	]) {
		assert.ok(content.includes(filler), "fixture stays long enough to reach the Done-when check");
		const result = await controller.onProposal({name:"deploy-staging", content});
		assert.equal(result.ok, false);
		assert.match(result.message, /\[structure\].*Done when/);
	}
	assert.equal(calls.critic, 0);
	assert.equal(calls.edit, 0);
});

test("structural failures block critic and editor", async () => {
	const { controller, calls } = await briefController({criticReplies: []});
	for (const content of ["collapsed", VALID_DRAFT.replace("Additional operational detail. ".repeat(30), ""), VALID_DRAFT.replace("Done when", "Finished once")]) {
		const result = await controller.onProposal({name:"deploy-staging", content});
		assert.equal(result.ok, false);
		assert.match(result.message, /\[structure\]/);
	}
	assert.equal(calls.critic, 0);
	assert.equal(calls.edit, 0);
});

test("updates reject bodies below 60 percent of previous body", async () => {
	const {host, calls} = fakeHost({criticReplies: []});
	host.listSkills = () => [{name:"deploy-staging",description:"old",path:"/old"}];
	host.readSkill = () => VALID_DRAFT;
	host.judge = async () => JSON.stringify({ action:"update", name:"deploy-staging", signal:"recurrence" });
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished(TASK_DIGEST, 10);
	const shortDraft = VALID_DRAFT.replace("Additional operational detail. ".repeat(30), "Additional operational detail. ".repeat(8));
	const result = await controller.onProposal({name:"deploy-staging",content:shortDraft});
	assert.equal(result.ok, false);
	assert.match(result.message, /\[structure\]/);
	assert.equal(calls.critic, 0);
});

test("invocation adds one revision after configured critic rounds are spent", async () => {
	const clean = JSON.stringify({tests: STANDARD_TESTS.map(({id}) => ({id, pass:true})), problems:[]});
	const {host, calls} = fakeHost({criticReplies:[PROBLEMS_JSON, clean, '{"choices":[{"prompt":1,"skill":"none"}]}'], rounds:2});
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished({...TASK_DIGEST, userPrompts:["remove port"]}, 10);
	const proposal = {name:"deploy-staging",content:VALID_DRAFT};
	assert.equal((await controller.onProposal(proposal)).ok, false);
	assert.match((await controller.onProposal(proposal)).message, /\[invocation\]/);
	assert.equal((await controller.onProposal(proposal)).ok, true);
	assert.equal(calls.critic, 3);
	assert.equal(calls.edit, 1);
});

test("empty invocation prompts skip judge call and log the skip", async () => {
	const clean = JSON.stringify({tests: STANDARD_TESTS.map(({id}) => ({id, pass:true})), problems:[]});
	const {host, calls} = fakeHost({criticReplies:[clean]});
	const controller = new AutoSkillController(host);
	await controller.onTaskFinished({...TASK_DIGEST, userPrompts:[]}, 10);
	assert.equal((await controller.onProposal({name:"deploy-staging",content:VALID_DRAFT})).ok, true);
	assert.equal(calls.critic, 1);
	assert.ok(calls.criticErrors.some((message) => message.includes("skipped: no user prompts")));
});
