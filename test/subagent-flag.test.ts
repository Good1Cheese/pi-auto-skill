/**
 * Subagent detection through the inherited flag (plain node):
 *   node --experimental-strip-types --test test/subagent-flag.test.ts
 *
 * Incident this guards against: a pi-web started from a subagent's bash
 * inherited PI_AUTO_SKILL_PARENT=<parent pid> and classified every session as
 * a subagent (no skill_hint, no judge). Only a DIRECT child of the marked
 * process is a subagent.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { CHILD_FLAG, isMarkedSubagent } from "../src/subagent-flag.ts";

test("no flag → not a subagent (fresh top-level session)", () => {
	assert.equal(isMarkedSubagent(undefined, 10, 1), false);
	assert.equal(isMarkedSubagent("", 10, 1), false);
	assert.equal(isMarkedSubagent("   ", 10, 1), false);
});

test("flag pointing at the direct OS parent → subagent", () => {
	assert.equal(isMarkedSubagent("7", 10, 7), true);
	assert.equal(isMarkedSubagent(" 7 ", 10, 7), true);
});

test("the marked process itself is never its own subagent", () => {
	assert.equal(isMarkedSubagent("10", 10, 1), false);
});

test("a flag inherited from a grandparent or an unrelated process is a leak, not a subagent", () => {
	// pi-web under a subagent's bash: flag = the parent pi, OS parent = the shell.
	assert.equal(isMarkedSubagent("7", 10, 9), false);
	// pi-web reparented to init after the shell exited.
	assert.equal(isMarkedSubagent("7", 10, 1), false);
});

test("real process: a direct child sees the spawner's pid as its OS parent", () => {
	const modulePath = new URL("../src/subagent-flag.ts", import.meta.url).href;
	const script = `import { isMarkedSubagent } from ${JSON.stringify(modulePath)};
console.log(isMarkedSubagent(process.env[${JSON.stringify(CHILD_FLAG)}], process.pid, process.ppid));`;
	const run = (flag: string) =>
		execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
			env: { ...process.env, [CHILD_FLAG]: flag },
			encoding: "utf-8",
		}).trim();
	assert.equal(run(String(process.pid)), "true"); // we spawned it directly, like pi-subagents does
	assert.equal(run(String(process.ppid)), "false"); // inherited from OUR parent: a leak
});
