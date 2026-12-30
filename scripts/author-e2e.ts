#!/usr/bin/env node
/**
 * Author E2E: drives the REAL authoring pipeline (authoringBrief → drafter →
 * criticPrompt/parseCriticReply → criticFeedback revision) offline, over a digest
 * produced by scripts/digest-replay.ts.
 *
 * One deviation from production, logged as deviation "output-channel" in summary.json:
 * the brief's "call the propose_skill tool" bullet is replaced with an instruction to
 * return the full SKILL.md in a markdown fence, because these runs call `pi -p` with
 * --no-tools, so the drafter cannot call the tool.
 *
 * Usage:
 *   node scripts/author-e2e.ts --digest <digest.json> --name <skill-name> \
 *     --reason "<verdict reason>" --skills-dir <dir> --drafter <provider/model> \
 *     --out <dir> --watch-dir <project-dir> [--rounds 2] \
 *     [--judge <provider/model>] [--judge-thinking <level>]
 *
 * Judge model/thinking default to ~/.pi/agent/auto-skill.json (judge.model, judge.thinking).
 *
 * SAFETY (read before relaxing any of this): the offline drafter is a full agent
 * handed a record of a FINISHED task — it may try to finish the task itself
 * instead of drafting. The production brief forbids writing the skill file,
 * but an offline replay also needs to protect the underlying project. Hardening:
 *   - drafter calls run with `--tools read` (read-only; the changed files are
 *     READ by absolute path) and a FRESH `--agent-dir` scratch config per call;
 *   - judge/critic calls run with `--no-tools` (they only reply with text);
 *   - the repo selected by --watch-dir is checksummed before and after EVERY model call and
 *     the run aborts if the checksum changes.
 *
 * Artifacts in --out: brief.txt, draft-round-N.md, critic-round-N.txt, critic-round-N.json,
 * final.md, summary.json. On a model-call failure the partial artifacts and the error
 * (exit code + stderr head) are still written; the script exits 1.
 */

import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authoringBrief, clip, commonDir, loadReferenceSkill, PROPOSE_TOOL, type TaskDigest } from "../src/prompts.ts";
import { criticFeedback, criticPrompt, parseCriticReply, type CriticProblem } from "../src/critic.ts";
import { revisionCollapsed } from "./author-revision-guard.ts";

const CALL_TIMEOUT_MS = 10 * 60_000;
const STDERR_HEAD_CHARS = 2000;

interface CallError extends Error {
	call: string;
	exitCode: number | null;
	stderrHead: string;
	elapsedMs: number;
}

interface CallResult {
	text: string;
	elapsedMs: number;
}

interface PiCallOptions {
	prompt: string;
	model: string;
	thinking?: string;
	/** Read-only tool allowlist for the drafter; omit for the judge (tools off). */
	tools?: string;
	cwd: string;
	/** Scratch config dir passed as --agent-dir (drafter calls only). */
	agentDir?: string;
}

/** Content checksum of every file under dir, order-independent (first hex field). */
function repoChecksum(dir: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("bash", ["-c", `cd "$1" && find . -type f -exec sha256sum {} + | sort -k2 | sha256sum`, "watch", dir], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
		child.on("close", (code) => code === 0 ? resolve(out.trim().split(/\s/)[0] ?? "") : reject(new Error(`checksum failed in ${dir} (exit ${code})`)));
		child.on("error", reject);
	});
}

/** Runs one model call wrapped in the repo-modification guard (see header SAFETY note). */
async function guardedCall<T>(watchDir: string, label: string, model: string, run: () => Promise<T>): Promise<T> {
	const before = await repoChecksum(watchDir);
	let result: T | undefined;
	try {
		result = await run();
	} finally {
		// Guard even when the call fails: a model that edited the repo and then
		// errored must still abort the run.
		const after = await repoChecksum(watchDir);
		if (before !== after) {
			const error = new Error(`SAFETY GUARD: watched repo changed during ${label} call (${model}): checksum ${before} -> ${after}. The model may have modified the repo; run aborted, inspect git status of the watched repo.`) as CallError;
			error.call = label;
			error.exitCode = null;
			error.stderrHead = `before=${before}\nafter=${after}`;
			error.elapsedMs = 0;
			throw error;
		}
	}
	return result as T;
}

/** Findings from the previous critic round; drives the revision prompt. */
let lastProblems: CriticProblem[] = [];

/** One pi -p call for both drafter and judge: prompt on stdin, JSON events on stdout. */
function callPi(options: PiCallOptions): Promise<CallResult> {
	const { prompt, model, thinking, tools, cwd, agentDir } = options;
	const env = { ...process.env };
	delete env.PI_AUTO_SKILL_PARENT; // never route back into the extension under test
	const args = [
		"-p",
		"--mode", "json",
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--model", model,
		...(thinking ? ["--thinking", thinking] : []),
		...(tools ? ["--tools", tools] : ["--no-tools"]),
		...(agentDir ? ["--agent-dir", agentDir] : []),
	];
	return new Promise((resolve, reject) => {
		const started = Date.now();
		let child: ChildProcessByStdio<Writable, Readable, Readable>;
		try {
			if (typeof prompt !== "string" || prompt.length === 0) throw new Error(`empty or non-string prompt (${typeof prompt})`);
			child = spawn("pi", args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
		} catch (error) {
			// Synchronous spawn/stdin throws (e.g. transient stream TypeErrors): keep the
			// stack in stderrHead so the failure stays debuggable in summary.json.
			const err = error as Error;
			const result = new Error(err.message) as CallError;
			result.call = model;
			result.exitCode = null;
			result.stderrHead = err.stack ?? "";
			result.elapsedMs = Date.now() - started;
			reject(result);
			return;
		}
		let stdout = "";
		let stderr = "";
		let settled = false;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, CALL_TIMEOUT_MS);
		const fail = (message: string, exitCode: number | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const error = new Error(message) as CallError;
			error.call = model;
			error.exitCode = exitCode;
			error.stderrHead = stderr.slice(0, STDERR_HEAD_CHARS);
			error.elapsedMs = Date.now() - started;
			reject(error);
		};
		child.stdin.on("error", () => {}); // EPIPE if pi exits early; the close handler reports it
		child.stdin.write(prompt);
		child.stdin.end();
		child.stdout.on("data", (chunk: Buffer) => { stdout += chunk; });
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
		child.on("close", (code) => {
			if (settled) return;
			let text = "";
			let modelError = "";
			for (const line of stdout.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed.startsWith("{")) continue;
				let event: any;
				try { event = JSON.parse(trimmed); } catch { continue; }
				if (event?.type !== "message_end") continue;
				const message = event.message ?? event;
				if (message?.role !== "assistant") continue;
				if (typeof message.errorMessage === "string") modelError = message.errorMessage;
				const parts = Array.isArray(message.content) ? message.content : [];
				const partText = parts
					.filter((part: any) => part?.type === "text" && typeof part.text === "string")
					.map((part: any) => part.text)
					.join("");
				if (partText) text = partText; // last assistant text wins
			}
			const elapsedMs = Date.now() - started;
			if (!text) {
				if (modelError) stderr += `\n${modelError}`;
				fail(timedOut ? `pi timed out after ${CALL_TIMEOUT_MS}ms` : code === 0 ? "pi produced no assistant text" : `pi exited ${code}`, code);
				return;
			}
			settled = true;
			clearTimeout(timer);
			resolve({ text, elapsedMs });
		});
		child.on("error", (err) => fail(err.message, null));
	});
}

/** Draft inside a fence sized to the content (same rule as criticPrompt). */
function fenceFor(content: string): string {
	const longestRun = (content.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
	return "`".repeat(Math.max(4, longestRun + 1));
}

/** The fenced SKILL.md the drafter was asked to return; falls back to the whole text. */
function extractFenced(raw: string): string {
	const lines = raw.trim().split("\n");
	const first = lines.findIndex((line) => /^`{3,}/.test(line));
	if (first === -1) return raw.trim();
	for (let i = lines.length - 1; i > first; i--) {
		if (/^`{3,}$/.test(lines[i] ?? "")) return lines.slice(first + 1, i).join("\n").trim();
	}
	return lines.slice(first + 1).join("\n").trim();
}

async function callWithRetry(watchDir: string, label: string, model: string, options: PiCallOptions): Promise<CallResult> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await guardedCall(watchDir, label, model, () => callPi(options));
		} catch (error) {
			const err = error as CallError;
			if (err.message.includes("SAFETY GUARD")) throw err;
			const network = /proxy.reset|circuit.open/i.test(`${err.message} ${err.stderrHead}`);
			if (attempt || (!network && err.message !== "pi produced no assistant text")) throw err;
			console.error(`author-e2e: ${label} ${err.message}; retrying once${network ? " after 120s" : ""}`);
			if (network) await new Promise((resolve) => setTimeout(resolve, 120_000));
		}
	}
}

interface RoundRecord {
	round: number;
	call: string;
	draftChars: number;
	problems: CriticProblem[];
	elapsedMs: { draft: number; critic: number };
}

interface CallErrorRecord {
	call: string;
	model: string;
	message: string;
	exitCode: number | null;
	stderrHead: string;
	elapsedMs: number;
}

interface Summary {
	name: string;
	drafter: string;
	judge: string;
	judgeThinking?: string;
	deviation: string;
	/** false only for --no-task-record runs (the no-context baseline). */
	taskRecord?: boolean;
	rounds: RoundRecord[];
	finalChars: number;
	totalElapsedMs: number;
	errors: CallErrorRecord[];
}

function fail(message: string): never {
	console.error(`author-e2e: ${message}`);
	process.exit(1);
}

interface Options {
	digestPath: string;
	name: string;
	reason: string;
	skillsDir: string;
	drafter: string;
	outDir: string;
	rounds: number;
	judge: string | undefined;
	judgeThinking: string | undefined;
	taskRecord: boolean;
	watchDir: string;
}

function parseArgs(argv: string[]): Options {
	const options: Options = { digestPath: "", name: "", reason: "", skillsDir: "", drafter: "", outDir: "", rounds: 2, judge: undefined, judgeThinking: undefined, taskRecord: true, watchDir: "" };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--digest") options.digestPath = argv[++i] ?? "";
		else if (arg === "--name") options.name = argv[++i] ?? "";
		else if (arg === "--reason") options.reason = argv[++i] ?? "";
		else if (arg === "--skills-dir") options.skillsDir = argv[++i] ?? "";
		else if (arg === "--drafter") options.drafter = argv[++i] ?? "";
		else if (arg === "--out") options.outDir = argv[++i] ?? "";
		else if (arg === "--rounds") options.rounds = Number(argv[++i]) || 2;
		else if (arg === "--judge") options.judge = argv[++i] || undefined;
		else if (arg === "--judge-thinking") options.judgeThinking = argv[++i] || undefined;
		else if (arg === "--task-record") options.taskRecord = true;
		else if (arg === "--no-task-record") options.taskRecord = false;
		else if (arg === "--watch-dir") options.watchDir = argv[++i] ?? options.watchDir;
		else fail(`unknown argument: ${arg}`);
	}
	if (!options.digestPath || !options.name || !options.skillsDir || !options.drafter || !options.outDir || !options.watchDir) {
		fail("required: --digest <json> --name <skill-name> --skills-dir <dir> --drafter <provider/model> --out <dir> --watch-dir <project-dir>");
	}
	return options;
}

/**
 * Task facts the offline drafter otherwise lacks (production: the main session
 * still holds the task in context). Pure digest replay — no production changes.
 */
function taskRecordSection(digest: TaskDigest): string {
	const lines: string[] = [];
	lines.push("Request: " + digest.request);
	lines.push("Changed files:");
	for (const file of digest.changedFiles) lines.push("- " + file);
	lines.push("Steps (in order):");
	for (const step of digest.steps) lines.push("- " + clip(step, 300));
	lines.push(digest.errors.length === 0 ? "Errors: none" : "Errors:");
	for (const error of digest.errors) lines.push("- " + error.step + ": " + clip(error.firstLine, 300));
	lines.push(digest.verification.length === 0 ? "Verification: none" : "Verification:");
	for (const entry of digest.verification) lines.push("- " + (entry.ok ? "passed" : "FAILED") + " — " + clip(entry.step, 300));
	lines.push("Final answer:");
	lines.push(digest.finalAnswer);
	lines.push("");
	return "\n\n## Task record (what happened in the finished task; the only source of facts for the draft)\n" + lines.join("\n");
}

function judgeDefaults(): { model: string | undefined; thinking: string | undefined } {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	try {
		const config = JSON.parse(readFileSync(join(agentDir, "auto-skill.json"), "utf8")) as { judge?: { model?: unknown; thinking?: unknown } };
		return {
			model: typeof config.judge?.model === "string" ? config.judge.model : undefined,
			thinking: typeof config.judge?.thinking === "string" ? config.judge.thinking : undefined,
		};
	} catch {
		return { model: undefined, thinking: undefined };
	}
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const judge = options.judge ?? judgeDefaults().model;
	const judgeThinking = options.judgeThinking ?? judgeDefaults().thinking;
	if (!judge) fail("no judge model: pass --judge or configure judge.model in ~/.pi/agent/auto-skill.json");
	const judgeLabel = judgeThinking ? `${judge} (thinking ${judgeThinking})` : (judge as string);

	const digest = JSON.parse(readFileSync(options.digestPath, "utf8")) as TaskDigest;
	const reference = loadReferenceSkill();
	if (!reference) fail("writing-great-skills reference is not installed");

	// (a) The real brief.
	const brief = authoringBrief({ verdict: { action: "create", name: options.name, reason: options.reason }, reference, skillsDir: options.skillsDir, digest });

	// (b) The one deviation: swap the propose_skill bullet for a fenced-output instruction.
	const proposeBullet = `- Do NOT write the file yourself. Call the \`${PROPOSE_TOOL}\` tool with name="${options.name}" and the full\n  SKILL.md content. The user reviews and edits it before anything is saved.`;
	if (!brief.includes(proposeBullet)) fail("the propose_skill bullet was not found in the brief; prompts.ts drifted");
	// Drafter base prompt for round 1 AND revision rounds. --no-task-record reproduces
	// production's implicit context (brief only); the default adds the digest as the
	// factual source, because the offline drafter has no task in context.
	const drafterCwd = dirname(dirname(fileURLToPath(import.meta.url))); // the auto-skill extension dir
	const drafterTools = "read"; // read-only: the drafter READS the changed files by absolute path, touches nothing
	const watchDir = options.watchDir; // repo checksummed before/after every model call
	// A fresh --agent-dir has no provider auth; bring the real auth.json along.
	const sourceAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	const authSource = join(sourceAgentDir, "auth.json");
	let draftPrompt0 = brief.replace(proposeBullet, "Return the full SKILL.md content in a markdown fence and nothing else.");
	if (options.taskRecord) draftPrompt0 += taskRecordSection(digest);

	const scopeDir = commonDir(digest.changedFiles);
	mkdirSync(options.outDir, { recursive: true });
	writeFileSync(join(options.outDir, "brief.txt"), draftPrompt0);

	const summary: Summary = { name: options.name, drafter: options.drafter, judge: judgeLabel, deviation: "output-channel", rounds: [], finalChars: 0, totalElapsedMs: 0, errors: [] };
	if (!options.taskRecord) summary.taskRecord = false;
	const started = Date.now();
	let draft = "";

	const record = (name: string, path: string, content: string): void => {
		writeFileSync(join(options.outDir, path), content);
		console.error(`author-e2e: wrote ${name}`);
	};
	const recordError = (call: string, model: string, error: CallError): void => {
		summary.errors.push({ call, model, message: error.message, exitCode: error.exitCode, stderrHead: error.stderrHead, elapsedMs: error.elapsedMs });
	};

	let fatal = false;
	for (let round = 1; round <= options.rounds && !fatal; round++) {
		const fence = fenceFor(draft);
		const prompt = round === 1
			? draftPrompt0
			: `${brief}\n\nYour previous draft:\n${fence}\n${draft}\n${fence}\n\n${criticFeedback(lastProblems)}`;
		const draftLabel = round === 1 ? `draft-${round}` : `revision-${round}`;
		let draftMs = 0;
		try {
			const agentDir = mkdtempSync(join(tmpdir(), "ab-drafter-agent-")); // fresh config per call
			if (existsSync(authSource)) copyFileSync(authSource, join(agentDir, "auth.json"));
			const modelsSource = join(sourceAgentDir, "models.json");
			if (existsSync(modelsSource)) copyFileSync(modelsSource, join(agentDir, "models.json"));
			let collapsed = false;
			for (;;) {
				const result = await callWithRetry(watchDir, draftLabel, options.drafter, { prompt, model: options.drafter, tools: drafterTools, cwd: drafterCwd, agentDir });
				draftMs += result.elapsedMs;
				const next = extractFenced(result.text);
				if (round > 1 && revisionCollapsed(draft, next)) {
					if (collapsed) {
						const error = new Error("revision collapsed after retry") as CallError;
						error.call = draftLabel; error.exitCode = null; error.stderrHead = ""; error.elapsedMs = draftMs;
						throw error;
					}
					collapsed = true;
					console.error(`author-e2e: ${draftLabel} revision collapsed; retrying once`);
					continue;
				}
				draft = next;
				record(draftLabel, `draft-round-${round}.md`, draft);
				break;
			}
		} catch (error) {
			recordError(draftLabel, options.drafter, error as CallError);
			fatal = true;
			break;
		}
		let criticMs = 0;
		let problems: CriticProblem[] = [];
		try {
			const result = await callWithRetry(watchDir, `critic-${round}`, judgeLabel, { prompt: criticPrompt(draft, options.name, scopeDir), model: judge as string, thinking: judgeThinking, cwd: tmpdir() });
			criticMs = result.elapsedMs;
			record(`critic-${round} raw`, `critic-round-${round}.txt`, result.text);
			problems = parseCriticReply(result.text, draft);
			record(`critic-${round} parsed`, `critic-round-${round}.json`, JSON.stringify(problems, null, 2));
		} catch (error) {
			recordError(`critic-${round}`, judgeLabel, error as CallError);
			fatal = true;
			break;
		}
		summary.rounds.push({ round, call: draftLabel, draftChars: draft.length, problems, elapsedMs: { draft: draftMs, critic: criticMs } });
		console.error(`author-e2e: round ${round}: ${draft.length} chars, ${problems.length} findings`);
		if (problems.length === 0) break;
		lastProblems = problems;
	}

	summary.finalChars = draft.length;
	summary.totalElapsedMs = Date.now() - started;
	if (!fatal && draft) record("final", "final.md", draft);
	record("summary", "summary.json", JSON.stringify(summary, null, 2));
	if (fatal) process.exit(1);
}

await main();
