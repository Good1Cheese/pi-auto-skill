/**
 * Prompt-content tests for src/prompts.ts (plain node):
 *   node --experimental-strip-types --test test/prompts.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
	authoringBrief,
	commonDir,
	computeRecurrence,
	describeCall,
	HINT_GUIDELINE,
	judgePrompt,
	parseVerdict,
	recordVerification,
	RecoveryEvidence,
	significantWords,
	STANDARD_TESTS,
	type ReferenceSkill,
	wrapUpMessage,
} from "../src/prompts.ts";

const DIGEST = {
	request: "deploy feat/x to staging",
	steps: ["bash: git push", "bash: ssh deploy"],
	changedFiles: ["ci/deploy.sh"],
	finalAnswer: "Deployed.",
	errors: [],
	recovered: false,
	corrections: [],
	verification: [],
	recurrence: { count: 0, examples: [] },
};

test("judgePrompt demands a proven repeat: prior occurrence or an explicit repeat phrase", () => {
	const prompt = judgePrompt(DIGEST, [], []);
	assert.match(prompt, /already repeats in this project/);
	assert.match(prompt, /done before the same way/);
	assert.match(prompt, /"every time"/);
	assert.match(prompt, /"again"/);
	assert.match(prompt, /"each sprint"/);
	assert.match(prompt, /как в прошлый раз/);
	assert.match(prompt, /MIGHT repeat later .* is NOT evidence/);
});

test("judgePrompt demands redoable steps (at least 3) with different inputs", () => {
	const prompt = judgePrompt(DIGEST, [], []);
	assert.match(prompt, /redoable with different inputs/);
	assert.match(prompt, /at least 3 distinct steps/);
});

test("judgePrompt lists the one-off skip examples", () => {
	const prompt = judgePrompt(DIGEST, [], []);
	assert.match(prompt, /one-off config edits \(a few JSON\/ENV\/setting changes\)/);
	assert.match(prompt, /installation or setup done once/);
	assert.match(prompt, /research or comparison answers/);
	assert.match(prompt, /only launched\nor checked other agents/);
	assert.match(prompt, /"will be useful", "could be extended to other cases"/);
});

test("judgePrompt keeps the JSON output contract and the reason language rule", () => {
	const prompt = judgePrompt(DIGEST, [], []);
	assert.match(prompt, /Reply with ONE line of JSON and nothing else:/);
	assert.match(prompt, /"reason":"one sentence in the language of the user's original request/);
	assert.match(prompt, /never a third language/);
});

test("parseVerdict still maps the JSON reply to a create verdict", () => {
	// Note: parseVerdict lowercases but does not kebab-case; "Deploy Staging" would be skipped.
	// Round 2: the hard-signal gate — create/update must carry a signal, which is echoed back.
	const verdict = parseVerdict('{"action":"create","name":"Deploy-Staging","signal":"request","reason":"repeats weekly"}', [], [], { ...DIGEST, request: "deploy to staging every time" });
	assert.deepEqual(verdict, { action: "create", name: "deploy-staging", reason: "repeats weekly", signal: "request" });
});

// ---- Round 2: digest signals ----

test("significantWords drops short words and stopwords", () => {
	assert.deepEqual(significantWords("Deploy feat/x to staging again, please"), ["deploy", "feat", "staging"]);
	assert.deepEqual(significantWords("What is this? It is THE same."), []);
	assert.deepEqual(significantWords("Обновить конфиг деплоя"), ["обновить", "конфиг", "деплоя"]);
});

test("computeRecurrence counts prior requests sharing >=3 significant words", () => {
	const request = "deploy feat/x to staging";
	const matches = [
		"please deploy feat/y to staging like before",
		"deploy feat/z to staging every time",
	];
	const misses = [
		"rotate the app logs now",
		"deploy the api to staging", // only 2 shared significant words
	];
	const info = computeRecurrence(request, [...matches, ...misses]);
	assert.equal(info.count, 2);
	assert.equal(info.examples.length, 2);
	assert.match(info.examples[0], /deploy/);
	assert.deepEqual(computeRecurrence(request, ["a request about something else entirely"]), { count: 0, examples: [] });
});

test("computeRecurrence clips examples to 160 chars", () => {
	const long = "deploy to staging and the pipeline " + "x".repeat(400);
	const info = computeRecurrence("deploy to staging with the pipeline", [long]);
	assert.equal(info.count, 1);
	assert.ok(info.examples[0].length <= 160);
	assert.ok(info.examples[0].endsWith("…"));
});

test("recordVerification keeps only the last 3 verification-style steps", () => {
	const list: Array<{ step: string; ok: boolean }> = [];
	recordVerification(list, "bash: npm run build", true);
	recordVerification(list, "bash: make test", false);
	recordVerification(list, "bash: node --test", true);
	recordVerification(list, "bash: git push", true); // not verification — ignored
	assert.equal(list.length, 3);
	recordVerification(list, "bash: pytest -q", true); // pushes out the oldest
	assert.deepEqual(
		list.map((entry) => entry.step),
		["bash: make test", "bash: node --test", "bash: pytest -q"],
	);
	assert.equal(list[0].ok, false);
});

test("recordVerification matches the documented command patterns", () => {
	const list: Array<{ step: string; ok: boolean }> = [];
	for (const step of ["bash: make test", "bash: npm test", "bash: node --test", "bash: go test ./...", "bash: cargo test", "bash: tsc --noEmit", "bash: shellcheck ci.sh", "bash: vitest run", "bash: jest", "bash: check the output", "bash: docker build -t x ."]) {
		recordVerification(list, step, true);
	}
	// "eslint" must NOT match \blint\b (no word boundary inside the word).
	recordVerification(list, "bash: eslint .", true);
	assert.equal(list.length, 3); // eslint was ignored — still the 3 matches before it
	assert.deepEqual(
		list.map((entry) => entry.step),
		["bash: jest", "bash: check the output", "bash: docker build -t x ."],
	);
});

test("judgePrompt renders the Signals section compactly, with (none) when empty", () => {
	const empty = judgePrompt(DIGEST, [], []);
	assert.match(empty, /## Signals/);
	assert.match(empty, /- agent flag \(hint\): \(none\)/);
	assert.match(empty, /- errors: \(none\)/);
	assert.match(empty, /- user corrections: \(none\)/);
	assert.match(empty, /- verification runs: \(none\)/);
	assert.match(empty, /- earlier requests like this one in this session: \(none\)/);

	const rich = judgePrompt(
		{
			...DIGEST,
			errors: [{ step: "bash: npm run deploy:staging", firstLine: "ECONNREFUSED 127.0.0.1:5432" }],
			recovered: true,
			corrections: ["use port 5433, not 5432"],
			verification: [{ step: "bash: make test", ok: false }],
			recurrence: { count: 1, examples: ["deploy feat/y to staging"] },
			hint: "found the working path after the port fix",
		},
		[],
		[],
	);
	assert.match(rich, /- agent flag \(hint\): found the working path after the port fix/);
	assert.match(rich, /- errors \(recovered afterwards\):/);
	assert.match(rich, /ECONNREFUSED 127\.0\.0\.1:5432/);
	assert.match(rich, /- "use port 5433, not 5432"/);
	assert.match(rich, /- FAILED — bash: make test/);
	assert.match(rich, /- earlier requests like this one in this session: 1/);
});

test("judgePrompt states the hard-signal rule and the signal field", () => {
	const prompt = judgePrompt(DIGEST, [], []);
	assert.match(prompt, /at least one HARD signal/);
	assert.match(prompt, /"hint", "recovered-errors", "correction", "recurrence"/);
	assert.match(prompt, /каждый раз/);
	assert.match(prompt, /"signal":"hint\|recovered-errors\|correction\|recurrence\|request\|none"/);
});

test("HINT_GUIDELINE names skill_hint and the trigger conditions", () => {
	assert.match(HINT_GUIDELINE, /call skill_hint once with a one-line reason/);
	assert.match(HINT_GUIDELINE, /errors or dead ends/);
	assert.match(HINT_GUIDELINE, /user corrected your approach/);
});

// ---- Round 2: parseVerdict hard-signal gate ----

test("parseVerdict: create/update without a signal (or signal none) is a skip", () => {
	assert.deepEqual(parseVerdict('{"action":"create","name":"a-b","reason":"r"}', [], [], DIGEST), {
		action: "skip",
		reason: "no hard signal",
	});
	assert.deepEqual(parseVerdict('{"action":"create","name":"a-b","signal":"none","reason":"r"}', [], [], DIGEST), {
		action: "skip",
		reason: "no hard signal",
	});
	assert.deepEqual(parseVerdict('{"action":"update","name":"a-b","signal":"  ","reason":"r"}', [], [], DIGEST), {
		action: "skip",
		reason: "no hard signal",
	});
});

test("parseVerdict: a real signal is kept on the verdict", () => {
	const verdict = parseVerdict('{"action":"create","name":"a-b","signal":"recovered-errors","reason":"r"}', [], [], { ...DIGEST, recovered: true, errors: [{ step: "bash: test", firstLine: "failed" }] });
	assert.deepEqual(verdict, { action: "create", name: "a-b", reason: "r", signal: "recovered-errors" });
});

test("parseVerdict: skip verdicts are unaffected by the signal gate", () => {
	const verdict = parseVerdict('{"action":"skip","reason":"one-off config edit"}', [], [], DIGEST);
	assert.deepEqual(verdict, { action: "skip", reason: "one-off config edit" });
});

// ---- Round 3: the writing standard as code + the authoring brief ----

const REFERENCE: ReferenceSkill = { skillPath: "/ref/SKILL.md", skill: "# writing great skills\n\nBe terse." };

const testIds = () => STANDARD_TESTS.map((entry) => entry.id);

test("STANDARD_TESTS defines the standard tests with unique ids and a rule each", () => {
	assert.deepEqual(testIds().sort(), [
		"checkable",
		"colocation",
		"coverage",
		"description",
		"inputs",
		"leading-words",
		"noop",
		"positive",
		"procedure",
		"steps",
	]);
	for (const entry of STANDARD_TESTS) {
		assert.equal(typeof entry.title, "string");
		assert.ok(entry.title.length > 0, `${entry.id} needs a title`);
		assert.ok(entry.rule.length > 20, `${entry.id} needs a real rule`);
	}
});

test("authoringBrief lists every standard test, the avoid-when rule, and the description template", () => {
	const brief = authoringBrief({
		verdict: { action: "create", name: "deploy-staging", reason: "repeats weekly", signal: "recurrence" },
		reference: REFERENCE,
		skillsDir: "/proj/.agents/skills",
		digest: { ...DIGEST, changedFiles: ["ci/deploy.sh", "ci/check.sh"] },
	});
	for (const id of testIds()) assert.ok(brief.includes(`- ${id} —`), `brief must list test ${id}`);
	assert.match(brief, /avoid when/);
	assert.match(brief, /<user verbs covering delivered variants> <object> \(<scope>\)/);
	assert.match(brief, /at most 400 characters/);
	assert.match(brief, /Why: repeats weekly/);
	assert.match(brief, /writing-great-skills reference/);
	assert.match(brief, /# writing great skills/);
});

test("authoringBrief adds the scope hint from the changed files' common directory", () => {
	const brief = authoringBrief({
		verdict: { action: "create", name: "deploy-staging", signal: "recurrence" },
		reference: REFERENCE,
		skillsDir: "/proj/.agents/skills",
		digest: { ...DIGEST, changedFiles: ["ci/deploy.sh", "ci/check.sh"] },
	});
	assert.match(brief, /Scope: the task touched files under ci; name that scope in the first clause of the description\./);
});

test("authoringBrief omits the scope hint when nothing changed", () => {
	const brief = authoringBrief({
		verdict: { action: "create", name: "deploy-staging", signal: "recurrence" },
		reference: REFERENCE,
		skillsDir: "/proj/.agents/skills",
		digest: { ...DIGEST, changedFiles: [] },
	});
	assert.doesNotMatch(brief, /Scope: the task touched files/);
});

test("commonDir returns the longest shared directory, '' for the project root", () => {
	assert.equal(commonDir(["ci/deploy.sh", "ci/check.sh"]), "ci");
	assert.equal(commonDir(["a/b/c.ts", "a/b/d.ts", "a/b/e/f.ts"]), "a/b");
	assert.equal(commonDir(["README.md", "ci/deploy.sh"]), "");
	assert.equal(commonDir(["ci/deploy.sh"]), "ci");
	assert.equal(commonDir([]), "");
});

test("judgePrompt requires repetition and redoable steps despite a signal", () => {
	const prompt = judgePrompt(DIGEST, [], []);
	assert.match(prompt, /hard signal is necessary but not sufficient/);
	assert.match(prompt, /proven repetition and at least 3 redoable steps/);
});

test("judge gate verifies the claimed signal against the digest", () => {
	for (const signal of ["invented", "hint", "recovered-errors", "correction", "recurrence", "request"]) {
		assert.equal(parseVerdict(JSON.stringify({ action: "create", name: "a-b", signal }), [], [], DIGEST).action, "skip", signal);
	}
	for (const [signal, digest] of [
		["hint", { ...DIGEST, hint: "reusable" }],
		["correction", { ...DIGEST, corrections: ["use staging"] }],
		["recurrence", { ...DIGEST, recurrence: { count: 1, examples: ["deploy staging again"] } }],
		["request", { ...DIGEST, request: "deploy again" }],
	] as const) {
		assert.equal(parseVerdict(JSON.stringify({ action: "create", name: "a-b", signal }), [], [], digest).action, "create", signal);
	}
});

test("request evidence recognizes supported affirmative phrases but rejects negation", () => {
	const reply = '{"action":"create","name":"a-b","signal":"request"}';
	for (const request of ["teach this procedure for future runs", "Please remember this", "научи этой процедуре для будущих запусков", "Запомни это", "делай каждый раз"]) {
		assert.equal(parseVerdict(reply, [], [], { ...DIGEST, request }).action, "create", request);
	}
	for (const request of ["do not remember this", "don't remember this", "never do this again", "не запомни это", "никогда не делай это опять", "do not teach this procedure for future runs"]) {
		assert.equal(parseVerdict(reply, [], [], { ...DIGEST, request }).action, "skip", request);
	}
});

test("recovery requires a later initiated matching successful retry", () => {
	const r = new RecoveryEvidence();
	const input = { command: "npm test" };
	r.start("a", "bash", input);
	r.start("parallel", "bash", input);
	assert.equal(r.result("a", "bash", input, true), false);
	assert.equal(r.result("parallel", "bash", input, false), false);
	r.start("other", "bash", { command: "echo ok" });
	assert.equal(r.result("other", "bash", { command: "echo ok" }, false), false);
	r.start("retry", "bash", input);
	assert.equal(r.result("retry", "bash", input, false), true);
});

test("describeCall: command branch wins, then path, then clipped JSON", () => {
	assert.equal(describeCall("bash", { command: "git push", cwd: "/tmp" }), "bash: git push");
	assert.equal(describeCall("edit", { path: "ci/deploy.sh", oldText: "x" }), "edit: ci/deploy.sh");
	const big = { values: "x".repeat(150) };
	const json = JSON.stringify(big);
	assert.ok(json.length > 160);
	assert.equal(describeCall("read", big), `read: ${json.slice(0, 159)}…`);
	assert.equal(describeCall("read", { n: 5 }), "read: {\"n\":5}");
});

test("wrapUpMessage renders exhausted critic problems for the agent's recap", () => {
	const message = wrapUpMessage({
		action: "create",
		name: "deploy-staging",
		path: "/proj/.agents/skills/deploy-staging/SKILL.md",
		edited: true,
		digest: DIGEST,
		criticProblems: [
			{ test: "inputs", quote: "port 30141 appears twice", fix: "Use <port> after the Inputs section." },
			{ test: "coverage", quote: "Deploy", omission: { anchor: "Deploy", missing: "failed deployment recovery" }, fix: "Add recovery." },
		],
	});
	assert.match(message, /writing-standard violations/);
	assert.match(message, /\[inputs\] port 30141 appears twice → Use <port> after the Inputs section\./);
	assert.match(message, /\[coverage\] Anchor: Deploy; missing: failed deployment recovery → Add recovery\./);
});
