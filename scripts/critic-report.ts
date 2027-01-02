#!/usr/bin/env node
/**
 * Critic variant report: measures the draft critic against the fixtures in
 * test/fixtures/drafts/ with the real model (pi -p, the same model family the
 * critic route uses — zai/glm-5.3-flash, thinking low). The prompt(s) per variant
 * are built with the extension's own criticPrompt() — no prompt text is duplicated
 * here except the V1 candidate rule, which lives in src/prompts.ts once shipped.
 *
 * Variants:
 *   current — the product prompt exactly as criticPrompt() builds it today.
 *   v1      — single pass, inputs test rule replaced by V1_INPUTS_RULE below
 *             (reverse rule with concrete example + "check BOTH directions").
 *   v2      — two passes over disjoint test subsets (4 + 4), findings merged.
 *
 * Scoring (per fixture sidecar *.expected.json):
 *   A mustFind entry is FOUND when some kept finding has the same test id and a
 *   quote containing the hint substring; otherwise MISSED.
 *   A kept finding matching no mustFind entry counts as a FALSE finding.
 *   A finding whose quote contains a mustNotFind substring also counts as false.
 *
 * Usage:
 *   node --experimental-strip-types scripts/critic-report.ts [--variant current|v1|v2|all] [--out DIR]
 *   node --experimental-strip-types scripts/critic-report.ts --check
 *
 * --check runs the CURRENT product prompt against all sidecars and exits non-zero
 * on any missed mustFind or false positive. It needs network access + the model —
 * it is a repeatable report, not a hermetic unit-test gate.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { criticPrompt, MAX_CRITIC_PROBLEMS, parseCriticReply, type CriticProblem } from "../src/critic.ts";
import { STANDARD_TESTS, type StandardTest } from "../src/prompts.ts";

const REPO_ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const FIXTURES_DIR = join(REPO_ROOT, "test", "fixtures", "drafts");
const DEFAULT_OUT_DIR = join(tmpdir(), "autoskill-critic2-results");

/** Candidate V1 rule: task-specified reverse rule with concrete example. */
const V1_INPUTS_RULE =
	"Check BOTH directions. A value that will change next time is declared exactly once in " +
	"## Inputs; everywhere else it appears only as a named placeholder (<port>). A value that " +
	"is the same on every run is a stable fact — write it literally; a placeholder like <name> " +
	"or <unit> for a stable fact is a failure.";

const V2_PASS_A_IDS = ["description", "inputs", "steps", "procedure"];
const V2_PASS_B_IDS = ["colocation", "leading-words", "positive", "noop"];

const MODEL_ARGS = ["--model", "zai/glm-5.3-flash", "--thinking", "low"];
const PI_TIMEOUT_MS = 180_000;

interface PiCallResult {
	text: string;
	usage: { input: number; output: number; cacheRead: number; totalTokens: number };
	durationMs: number;
}

export async function callPi(prompt: string): Promise<PiCallResult> {
	const env = { ...process.env };
	delete env.PI_AUTO_SKILL_PARENT; // never route back into the extension under test
	const args = [
		"-p",
		"--mode", "json",
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-tools",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		...MODEL_ARGS,
		prompt,
	];
	return await new Promise((resolve, reject) => {
		const child = spawn("pi", args, { env, cwd: tmpdir(), stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`pi timed out after ${PI_TIMEOUT_MS}ms`));
		}, PI_TIMEOUT_MS);
		child.stdout.on("data", (chunk) => { stdout += chunk; });
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.on("error", (err) => { clearTimeout(timer); reject(err); });
		child.on("close", (code) => {
			clearTimeout(timer);
			let text = "";
			const usage = { input: 0, output: 0, cacheRead: 0, totalTokens: 0 };
			let durationMs = 0;
			for (const line of stdout.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed.startsWith("{")) continue;
				let event: any;
				try { event = JSON.parse(trimmed); } catch { continue; }
				if (event?.type !== "message_end") continue;
				const message = event.message ?? event;
				if (message?.role !== "assistant") continue;
				const parts = Array.isArray(message.content) ? message.content : [];
				const partText = parts
					.filter((part: any) => part?.type === "text" && typeof part.text === "string")
					.map((part: any) => part.text)
					.join("");
				if (!partText) continue; // thinking-only ends carry no critic JSON
				text = partText; // last assistant text wins
				const u = message.usage ?? event.usage ?? {};
				usage.input += u.input ?? 0;
				usage.output += u.output ?? 0;
				usage.cacheRead += u.cacheRead ?? 0;
				usage.totalTokens += u.totalTokens ?? 0;
				durationMs = message.durationMs ?? event.durationMs ?? durationMs;
			}
			if (code !== 0 && !text) {
				reject(new Error(`pi exited ${code}: ${stderr.slice(0, 500)}`));
				return;
			}
			if (!text) {
				reject(new Error(`pi produced no assistant text (exit ${code}): ${stderr.slice(0, 500)}`));
				return;
			}
			resolve({ text, usage, durationMs });
		});
	});
}

interface Sidecar {
	draft: string;
	mustFind: { test: string; hint: string; flaky?: boolean }[];
	mustNotFind: string[];
}

interface Fixture {
	name: string;
	content: string;
	sidecar: Sidecar;
}

function loadFixtures(): Fixture[] {
	const fixtures: Fixture[] = [];
	for (const entry of readdirSync(FIXTURES_DIR).sort()) {
		if (!entry.endsWith(".expected.json")) continue;
		const sidecar: Sidecar = JSON.parse(readFileSync(join(FIXTURES_DIR, entry), "utf8"));
		const content = readFileSync(join(FIXTURES_DIR, sidecar.draft), "utf8");
		fixtures.push({ name: sidecar.draft.replace(/\.md$/, ""), content, sidecar });
	}
	return fixtures;
}

function matchesEntry(finding: CriticProblem, entry: { test: string; hint: string }): boolean {
	return finding.test === entry.test && finding.quote.includes(entry.hint);
}

function scoreFindings(findings: CriticProblem[], sidecar: Sidecar) {
	const entryHits = sidecar.mustFind.map((entry) => findings.some((f) => matchesEntry(f, entry)));
	// A finding matching no mustFind entry is a false positive. A quote hitting a
	// mustNotFind substring is a false positive even when it matched an entry
	// (mustNotFind is an absolute prohibition on that text being quoted).
	const falseFindings = findings.filter((f) => !sidecar.mustFind.some((entry) => matchesEntry(f, entry)));
	const mustNotFindHits = findings.filter((f) => sidecar.mustNotFind.some((bait) => f.quote.includes(bait)));
	const falseCount = falseFindings.length + mustNotFindHits.filter((f) => !falseFindings.includes(f)).length;
	return { entryHits, falseFindings, mustNotFindHits, falseCount };
}

function mergeCriticProblems(passes: CriticProblem[][]): CriticProblem[] {
	const merged: CriticProblem[] = [];
	const seen = new Set<string>();
	for (const problems of passes) {
		for (const problem of problems) {
			if (seen.has(problem.test)) continue;
			seen.add(problem.test);
			merged.push(problem);
		}
	}
	return merged.slice(0, MAX_CRITIC_PROBLEMS);
}

function testsForVariant(variant: string): { prompts: { label: string; tests: readonly StandardTest[] }[] } {
	if (variant === "v1") {
		const tests = STANDARD_TESTS.map((test) =>
			test.id === "inputs" ? { ...test, rule: V1_INPUTS_RULE } : test,
		);
		return { prompts: [{ label: "single", tests }] };
	}
	if (variant === "v2") {
		const pick = (ids: string[]) => STANDARD_TESTS.filter((test) => ids.includes(test.id));
		return {
			prompts: [
				{ label: "passA", tests: pick(V2_PASS_A_IDS) },
				{ label: "passB", tests: pick(V2_PASS_B_IDS) },
			],
		};
	}
	return { prompts: [{ label: "single", tests: STANDARD_TESTS }] };
}

interface CellResult {
	variant: string;
	fixture: string;
	repeat: number;
	findings: CriticProblem[];
	rawReplies: string[];
	entryHits: boolean[];
	falseFindings: CriticProblem[];
	mustNotFindHits: CriticProblem[];
	found: number;
	expected: number;
	missed: number;
	falseCount: number;
	wallMs: number;
	modelMs: number;
	tokens: { input: number; output: number; cacheRead: number; totalTokens: number };
	error?: string;
}

async function runCell(variant: string, fixture: Fixture, repeat: number): Promise<CellResult> {
	const started = Date.now();
	const findings: CriticProblem[][] = [];
	const rawReplies: string[] = [];
	const errors: string[] = [];
	const usage = { input: 0, output: 0, cacheRead: 0, totalTokens: 0 };
	let modelMs = 0;
	for (const { label, tests } of testsForVariant(variant).prompts) {
		const prompt = criticPrompt(fixture.content, fixture.name, "", tests);
		try {
			const result = await callPi(prompt);
			rawReplies.push(result.text);
			findings.push(parseCriticReply(result.text, fixture.content));
			usage.input += result.usage.input;
			usage.output += result.usage.output;
			usage.cacheRead += result.usage.cacheRead;
			usage.totalTokens += result.usage.totalTokens;
			modelMs += result.durationMs;
		} catch (err) {
			errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	const wallMs = Date.now() - started;
	const merged = mergeCriticProblems(findings);
	const score = scoreFindings(merged, fixture.sidecar);
	const found = score.entryHits.filter(Boolean).length;
	return {
		variant,
		fixture: fixture.name,
		repeat,
		findings: merged,
		rawReplies,
		entryHits: score.entryHits,
		falseFindings: score.falseFindings,
		mustNotFindHits: score.mustNotFindHits,
		found,
		expected: fixture.sidecar.mustFind.length,
		missed: fixture.sidecar.mustFind.length - found,
		falseCount: errors.length > 0 && findings.length === 0 ? -1 : score.falseCount,
		wallMs,
		modelMs,
		tokens: usage,
		error: errors.length > 0 ? errors.join("; ") : undefined,
	};
}

function printCellDetails(cell: CellResult, fixture: Fixture): void {
	console.log(`\n## ${cell.variant} × ${cell.fixture}`);
	if (cell.error) console.log(`  ERROR: ${cell.error}`);
	console.log(`  found ${cell.found}/${cell.expected}, false ${cell.falseCount}, wall ${cell.wallMs}ms, model ${cell.modelMs}ms, tokens ${cell.tokens.totalTokens} (in ${cell.tokens.input}, out ${cell.tokens.output})`);
	fixture.sidecar.mustFind.forEach((entry, i) => {
		const hit = cell.entryHits[i];
		console.log(`  ${hit ? "FOUND " : "MISSED"} [${entry.test}] hint "${entry.hint}"`);
	});
	for (const finding of cell.findings) {
		const matched = fixture.sidecar.mustFind.some((entry) => matchesEntry(finding, entry));
		const baited = fixture.sidecar.mustNotFind.some((bait) => finding.quote.includes(bait));
		const tag = baited ? "FALSE(bait)" : matched ? "ok" : "FALSE";
		console.log(`  ${tag} [${finding.test}] "${finding.quote}"`);
		if (finding.omission) console.log(`         missing: ${finding.omission.missing}`);
		console.log(`         fix: ${finding.fix}`);
	}
}

interface CliOptions {
	variant: string;
	outDir: string;
	check: boolean;
	repeat: number;
	fixtures: string[] | null;
}

function parseArgs(argv: string[]): CliOptions {
	const options: CliOptions = { variant: "current", outDir: DEFAULT_OUT_DIR, check: false, repeat: 1, fixtures: null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--variant") options.variant = argv[++i] ?? options.variant;
		else if (arg === "--out") options.outDir = argv[++i] ?? options.outDir;
		else if (arg === "--check") options.check = true;
		else if (arg === "--repeat") options.repeat = Math.max(1, Number(argv[++i]) || 1);
		else if (arg === "--fixtures") options.fixtures = (argv[++i] ?? "").split(",").filter(Boolean);
		else throw new Error(`unknown argument: ${arg}`);
	}
	if (!options.variant.split(",").every((v) => ["current", "v1", "v2", "all"].includes(v))) {
		throw new Error(`--variant must be current|v1|v2|all or a comma list, got: ${options.variant}`);
	}
	return options;
}

const VARIANTS = ["current", "v1", "v2"] as const;

async function main(): Promise<number> {
	const options = parseArgs(process.argv.slice(2));
	const fixtures = loadFixtures();
	if (fixtures.length === 0) {
		console.error("no fixtures found in", FIXTURES_DIR);
		return 2;
	}
	const variants = [...new Set(options.variant.split(",").flatMap((v) => (v === "all" ? [...VARIANTS] : [v])))];
	const selected = options.fixtures
		? fixtures.filter((fixture) => options.fixtures!.some((name) => fixture.name.includes(name)))
		: fixtures;
	if (selected.length === 0) {
		console.error("no fixtures match --fixtures", options.fixtures);
		return 2;
	}
	const cells: CellResult[] = [];
	for (const variant of variants) {
		for (const fixture of selected) {
			for (let repeat = 1; repeat <= options.repeat; repeat++) {
				process.stderr.write(`running ${variant} × ${fixture.name} #${repeat}...\n`);
				cells.push(await runCell(variant, fixture, repeat));
			}
		}
	}

	console.log("\nvariant  fixture                       rep  found/exp  missed  false  wallMs  tokens");
	for (const cell of cells) {
		const name = cell.fixture.padEnd(30);
		const err = cell.error ? " ERR " : "";
		console.log(
			`${cell.variant.padEnd(8)} ${name} ${String(cell.repeat).padStart(2)}   ${String(cell.found).padStart(2)}/${String(cell.expected).padEnd(2)}     ` +
				`${String(cell.missed).padStart(3)}     ${String(cell.falseCount).padStart(3)}${err}  ${String(cell.wallMs).padStart(6)}  ${String(cell.tokens.totalTokens).padStart(6)}`,
		);
	}
	if (options.variant === "all") {
		for (const cell of cells) printCellDetails(cell, fixtures.find((f) => f.name === cell.fixture)!);
	}

	mkdirSync(options.outDir, { recursive: true });
	const outFile = join(options.outDir, `report-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
	writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), model: MODEL_ARGS.join(" "), cells }, null, 2));
	console.log(`\nresults written to ${outFile}`);

	if (options.check) {
		// --check is a regression REPORT against the sidecars, not a best-of-N gate:
		//   * a cell error in any repeat fails;
		//   * quoting a mustNotFind bait in ANY repeat fails;
		//   * a non-flaky mustFind entry with zero hits across ALL repeats fails.
		// Flaky entries (noisy model calls, e.g. noop/steps on the long draft) are
		// reported but do not fail. Needs network + a live model.
		const byKey = new Map<string, { cells: CellResult[]; sidecar: Sidecar }>();
		let errored = false;
		for (const cell of cells) {
			const key = `${cell.variant} × ${cell.fixture}`;
			const fixture = fixtures.find((f) => f.name === cell.fixture);
			if (!fixture) continue;
			const group = byKey.get(key) ?? { cells: [], sidecar: fixture.sidecar };
			group.cells.push(cell);
			byKey.set(key, group);
			if (cell.error) {
				console.error(`CHECK FAILED: ${key} errored in rep ${cell.repeat}: ${cell.error}`);
				errored = true;
			}
		}
		if (errored) return 1;
		const failures: string[] = [];
		for (const [key, { cells: group, sidecar }] of byKey) {
			for (const cell of group) {
				if (cell.mustNotFindHits.length > 0) {
					failures.push(`${key}: bait quoted in rep ${cell.repeat}: ${cell.mustNotFindHits.map((f) => f.quote).join(" | ")}`);
				}
			}
			sidecar.mustFind.forEach((entry, i) => {
				const hit = group.some((c) => c.entryHits[i]);
				if (!hit && entry.flaky) console.log(`check: flaky entry missed in every rep: ${key} [${entry.test}] "${entry.hint}"`);
				else if (!hit) failures.push(`${key}: never found [${entry.test}] "${entry.hint}" in ${group.length} rep(s)`);
			});
		}
		if (failures.length > 0) {
			console.error(`CHECK FAILED: ${failures.join("; ")}`);
			return 1;
		}
		console.log("check passed: no errors, no bait quotes, every non-flaky expectation hit at least once");
	}
	return 0;
}

function invokedDirectly(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (invokedDirectly()) process.exitCode = await main();
