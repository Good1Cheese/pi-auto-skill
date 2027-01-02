#!/usr/bin/env node
/**
 * Digest replay: rebuilds the TaskDigest the real recorder (index.ts) would have
 * produced for a slice of a pi session JSONL, so the authoring pipeline can be
 * driven offline from a real task.
 *
 * Rules mirror the recorder exactly:
 * - steps in order via describeCall (the propose_skill tool call is skipped, its result is not);
 * - changedFiles: paths of non-error write/edit calls, unique;
 * - errors: { step, firstLine } (sanitizeLogText of the first non-empty result line), max 10;
 * - verification via recordVerification for EVERY result;
 * - finalAnswer: text of the last assistant message that has a text block, trimmed;
 * - request: the user text at --from; corrections: later in-slice user texts not
 *   starting with "[auto-skill]", clip(300), max 5;
 * - recovered uses observed matching retries from in-slice tool calls and results;
 *   recurrence is left empty (replay sees only the slice). Incomplete event histories
 *   can miss recovery; final answer text is never evidence of recovery.
 *
 * Usage:
 *   node scripts/digest-replay.ts --session <jsonl> --from <line> --to <line>
 *
 * --from/--to are 0-based line numbers; the slice is [from, to): it starts at a user
 * prompt line and ends right before the next user prompt. Prints the digest JSON.
 */

import { readFileSync } from "node:fs";
import { clip, describeCall, PROPOSE_TOOL, recordVerification, RecoveryEvidence, type TaskDigest } from "../src/prompts.ts";
import { sanitizeLogText } from "../src/judge-route.ts";

interface SessionEntry {
	type?: string;
	message?: {
		role?: string;
		content?: unknown;
	};
}

interface ToolCallItem {
	type: string;
	id?: string;
	name?: string;
	arguments?: unknown;
}

interface ToolResultMessage {
	role: "toolResult";
	toolCallId?: string;
	toolName?: string;
	content?: unknown;
	isError?: boolean;
}

/** Same flattening as the recorder's textOf: joined text of string/text-block content. */
function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
		.join("");
}

function fail(message: string): never {
	console.error(`digest-replay: ${message}`);
	process.exit(1);
}

function parseArgs(argv: string[]): { session: string; from: number; to: number } {
	const options = { session: "", from: -1, to: -1 };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--session") options.session = argv[++i] ?? "";
		else if (arg === "--from") options.from = Number(argv[++i]);
		else if (arg === "--to") options.to = Number(argv[++i]);
		else fail(`unknown argument: ${arg}`);
	}
	if (!options.session || !Number.isInteger(options.from) || options.from < 0 || !Number.isInteger(options.to) || options.to <= options.from) {
		fail("usage: digest-replay.ts --session <jsonl> --from <0-based line> --to <0-based line, exclusive>");
	}
	return options;
}

function main(): void {
	const { session, from, to } = parseArgs(process.argv.slice(2));
	const lines = readFileSync(session, "utf8").split("\n");
	const entries: SessionEntry[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		entries.push(JSON.parse(trimmed) as SessionEntry);
	}
	if (to > entries.length) fail(`--to ${to} exceeds the file's ${entries.length} entries`);

	const slice = entries.slice(from, to);
	const first = slice[0]?.message;
	if (!first || first.role !== "user") fail(`line ${from} is not a user message`);

	const digest: TaskDigest = {
		request: textOf(first.content).trim(),
		steps: [],
		changedFiles: [],
		finalAnswer: "",
		errors: [],
		recovered: false,
		corrections: [],
		verification: [],
		recurrence: { count: 0, examples: [] },
	};

	// toolCall id → arguments, so a separate toolResult message can be joined back
	// to the input the recorder saw on its tool_result event.
	const calls = new Map<string, ToolCallItem>();
	const recovery = new RecoveryEvidence();
	for (const entry of slice) {
		const message = entry.message;
		if (!message) continue;
		if (message.role === "assistant") {
			if (!Array.isArray(message.content)) continue;
			for (const part of message.content as ToolCallItem[]) {
				if (!part || part.type !== "toolCall") continue;
				if (typeof part.id === "string") {
					calls.set(part.id, part);
					if (typeof part.name === "string") recovery.start(part.id, part.name, (part.arguments ?? {}) as Record<string, unknown>);
				}
				// The recorder drops propose_skill from steps/toolNames but still processes its result.
				if (part.name !== PROPOSE_TOOL && typeof part.name === "string") {
					digest.steps.push(describeCall(part.name, (part.arguments ?? {}) as Record<string, unknown>));
				}
			}
			const text = textOf(message.content).trim();
			if (text.length > 0) digest.finalAnswer = text;
		} else if (message.role === "toolResult") {
			const result = message as ToolResultMessage;
			const call = calls.get(result.toolCallId ?? "");
			const input = (call?.arguments ?? {}) as Record<string, unknown>;
			const toolName = result.toolName ?? call?.name ?? "";
			if (call && result.toolCallId && recovery.result(result.toolCallId, toolName, input, !!result.isError)) digest.recovered = true;
			if ((toolName === "write" || toolName === "edit") && !result.isError) {
				const path = input.path;
				if (typeof path === "string" && !digest.changedFiles.includes(path)) digest.changedFiles.push(path);
			}
			const step = describeCall(toolName, input);
			if (result.isError) {
				// Error evidence: step label + first non-empty result line, sanitized for the log/prompt.
				// The recorder calls sanitizeLogText(firstLine) without a bound (index.ts tool_result
				// handler), which redacts but does not truncate — mirrored here with a large bound.
				const firstLine = textOf(result.content).split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
				digest.errors.push({ step, firstLine: sanitizeLogText(firstLine, 10_000) });
				if (digest.errors.length > 10) digest.errors.shift();
			}
			// Verification evidence for BOTH outcomes: a failed test/build run is evidence too.
			recordVerification(digest.verification, step, !result.isError);
		} else if (message.role === "user" && entry !== slice[0]) {
			const text = textOf(message.content).trim();
			if (!text || text.startsWith("[auto-skill]")) continue;
			digest.corrections.push(clip(text, 300));
			if (digest.corrections.length > 5) digest.corrections.shift();
		}
	}
	console.log(JSON.stringify(digest, null, 2));
}

main();
