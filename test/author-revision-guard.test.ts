import test from "node:test";
import assert from "node:assert/strict";
import { revisionCollapsed } from "../scripts/author-revision-guard.ts";

const previous = `---\nname: example\ndescription: example\n---\n\n## Steps\n${"Do the work. ".repeat(20)}`;

test("revision length threshold is strictly below 60 percent", () => {
	assert.equal(revisionCollapsed("x".repeat(100), "x".repeat(59)), true);
	assert.equal(revisionCollapsed("x".repeat(100), "x".repeat(60)), false);
});

test("revision must preserve frontmatter and steps when previously present", () => {
	assert.equal(revisionCollapsed(previous, previous.replace("\n---\n\n## Steps", "\nmissing\n\n## Steps")), true);
	assert.equal(revisionCollapsed(previous, previous.replace("## Steps", "## Procedure")), true);
	assert.equal(revisionCollapsed(previous, previous.replace("## Steps", "## Steps to follow")), false);
	assert.equal(revisionCollapsed("x".repeat(100), "y".repeat(100)), false);
});
