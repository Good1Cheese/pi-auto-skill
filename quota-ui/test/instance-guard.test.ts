import test from "node:test";
import assert from "node:assert/strict";

import { claimInstance } from "../src/instance-guard.ts";

test("claimInstance is idempotent for the same module copy", () => {
	const first = claimInstance();
	assert.equal(first.ok, true);
	const again = claimInstance();
	assert.equal(again.ok, true);
	assert.equal(again.self, first.self);
});
