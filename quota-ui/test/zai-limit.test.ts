import test from "node:test";
import assert from "node:assert/strict";

import { parseZaiLimitError } from "../src/zai-limit.ts";

// GLM 5h-limit error as pi surfaces it: "<status>: <body>" (formatProviderError).
const LIMIT_1308 =
	'429: {"error":{"code":"1308","message":"您在5小时内的用量已达上限，请等待资源恢复"},"requestId":"req-1"}';

test("recognizes the GLM 429 code 1308 limit error", () => {
	const hit = parseZaiLimitError(LIMIT_1308);
	assert.equal(hit.hit, true);
});

test("extracts reset_at when present", () => {
	const withReset =
		'429: {"error":{"code":"1308","message":"limit reached"},"reset_at":1760017000,"requestId":"x"}';
	const hit = parseZaiLimitError(withReset);
	assert.equal(hit.hit, true);
	assert.equal(hit.resetAt, 1_760_017_000_000); // seconds → ms
});

test("retry_after without an epoch value yields no resetAt (epoch-only)", () => {
	const withRetry = '429: {"error":{"code":"1308"},"retry_after":120,"requestId":"x"}';
	const hit2 = parseZaiLimitError(withRetry);
	assert.equal(hit2.hit, true);
	assert.equal(hit2.resetAt, undefined);
});

test("non-429 errors are not limit hits", () => {
	assert.equal(parseZaiLimitError('500: {"error":{"code":"1308"}}').hit, false);
	assert.equal(parseZaiLimitError(undefined).hit, false);
	assert.equal(parseZaiLimitError("").hit, false);
});

test("429 without limit wording is not a limit hit", () => {
	assert.equal(parseZaiLimitError('429: {"error":{"code":"5003","message":"server busy"}}').hit, false);
});

test("plain-text quota wording on 429 counts as a hit", () => {
	assert.equal(parseZaiLimitError("429: usage limit exceeded for this plan").hit, true);
	assert.equal(parseZaiLimitError("429: quota exhausted").hit, true);
});

test("code 1308 in a nested JSON body counts as a hit", () => {
	const hit = parseZaiLimitError(
		'429: {"data":{"usage":{"limit_code":"1308"}},"message":"weekly limit"}',
	);
	assert.equal(hit.hit, true);
});
