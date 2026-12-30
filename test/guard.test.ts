/**
 * Duplicate-instance guard tests (plain node):
 *   node --experimental-strip-types --test test/guard.test.ts
 *
 * Incident this guards against: two copies of the extension loaded in one pi
 * process (npm + local) — the judge ran in one copy while the propose_skill
 * tool belonged to the other. The guard is a process-wide globalThis slot keyed
 * by Symbol.for, holding the holder's module path.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { claimInstance } from "../src/instance-guard.ts";

const SLOT = Symbol.for("pi-auto-skill.instance");

const slotValue = () => (globalThis as Record<symbol, string | undefined>)[SLOT];

test("first claim wins; the slot records the holder's module path", () => {
	const first = claimInstance();
	assert.equal(first.ok, true);
	assert.equal(slotValue(), first.self);
});

test("a copy at a DIFFERENT module path is refused and reports the holder", async () => {
	// Same file through a second specifier → a distinct module instance with a
	// distinct import.meta.url (query string kept), simulating the npm + local
	// double-load inside one process.
	const second = await import("../src/instance-guard.ts?second-copy");
	const claim = second.claimInstance();
	assert.equal(claim.ok, false);
	assert.notEqual(claim.holder, claim.self);
	assert.equal(claim.holder, slotValue());
});

test("re-claiming with the SAME path keeps the claim (module re-evaluation is fine)", () => {
	const again = claimInstance();
	assert.equal(again.ok, true);
	assert.equal(again.self, slotValue());
});
