import test from "node:test";
import assert from "node:assert/strict";
import { reviewUI } from "../src/controller.ts";

test("interactive host adapter forwards warnings before editor and preserves cancellation", async () => {
	const events: string[] = [];
	const ui = {
		notify(message: string, type: "info" | "warning" | "error") { events.push(`${type}: ${message}`); },
		async editor(title: string, text: string) { events.push(`editor: ${title}: ${text}`); return undefined; },
	};
	const host = reviewUI(() => ui);
	host.notify("Invocation check unverified", "warning");
	assert.equal(await host.edit("Review skill", "draft"), undefined);
	assert.deepEqual(events, ["warning: Invocation check unverified", "editor: Review skill: draft"]);
});
