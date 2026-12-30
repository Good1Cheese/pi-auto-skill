import test from "node:test";
import assert from "node:assert/strict";

import { sanitizeLogText } from "../src/redact.ts";

test("keeps the first line only and collapses whitespace", () => {
	assert.equal(sanitizeLogText("line one\nline two\n\tline\tthree"), "line one");
});

test("redacts sk- keys, Bearer tokens, and key=value secrets", () => {
	assert.equal(sanitizeLogText("failed with sk-abcdefghijklmnop1234"), "failed with sk-…");
	assert.equal(sanitizeLogText("Authorization: Bearer abc.def.ghi denied"), "Authorization: Bearer … denied");
	assert.equal(sanitizeLogText("access_token: eyJhbGciOiJIUzI1NiJ9.xyz expired"), "access_token … expired");
});

test("redacts long key-like runs", () => {
	assert.equal(sanitizeLogText("token abcdefghijklmnopqrstuvwxyz012345 rejected"), "token … rejected");
});

test("caps length at maxChars with ellipsis", () => {
	const long = "error path ".repeat(30).trim(); // long, but not a key-like run
	assert.equal(sanitizeLogText(long).length, 161);
	assert.ok(sanitizeLogText(long).endsWith("…"));
	assert.equal(sanitizeLogText(long, 20).length, 21);
});

test("non-strings and errors are handled", () => {
	assert.equal(sanitizeLogText(undefined), "");
	assert.equal(sanitizeLogText(42), "");
	assert.equal(sanitizeLogText(new Error("boom at sk-1234567890ab")), "boom at sk-…");
});

test("does not mangle normal text", () => {
	assert.equal(sanitizeLogText("HTTP 429"), "HTTP 429");
});
