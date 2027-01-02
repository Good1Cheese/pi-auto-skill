import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const user = { message: { role: "user", content: "run tests" } };
const call = (id: string) => ({ message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: "npm test" } }] } });
const result = (id: string, isError: boolean) => ({ message: { role: "toolResult", toolCallId: id, toolName: "bash", isError, content: "result" } });
const answer = { message: { role: "assistant", content: [{ type: "text", text: "Done" }] } };

function replay(entries: object[]): boolean {
	const dir = mkdtempSync(join(tmpdir(), "digest-replay-"));
	try {
		const file = join(dir, "session.jsonl");
		writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
		const output = execFileSync(process.execPath, ["--experimental-strip-types", "scripts/digest-replay.ts", "--session", file, "--from", "0", "--to", String(entries.length)], { encoding: "utf8" });
		return JSON.parse(output).recovered;
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

test("replay recovery requires an observed later retry, not a final answer or parallel call", () => {
	assert.equal(replay([user, call("a"), result("a", true), answer]), false);
	assert.equal(replay([user, call("a"), call("b"), result("a", true), result("b", false), answer]), false);
	assert.equal(replay([user, call("a"), result("a", true), call("b"), result("b", false), answer]), true);
});
