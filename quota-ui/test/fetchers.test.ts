import test from "node:test";
import assert from "node:assert/strict";

import { classifyFetchError, QuotaHttpError, QuotaNetworkError } from "../src/fetchers.ts";

test("classifyFetchError maps error classes to stable kinds", () => {
	assert.equal(classifyFetchError(new QuotaHttpError(401)), "auth");
	assert.equal(classifyFetchError(new QuotaHttpError(403)), "auth");
	assert.equal(classifyFetchError(new QuotaHttpError(-1)), "parse");
	assert.equal(classifyFetchError(new QuotaHttpError(429)), "http-429");
	assert.equal(classifyFetchError(new QuotaNetworkError("timeout")), "timeout");
	assert.equal(classifyFetchError(new QuotaNetworkError("network")), "network");
	assert.equal(classifyFetchError(new Error("no-credential")), "no-credential");
	assert.equal(classifyFetchError(new Error("unsupported-family")), "unsupported-family");
	assert.equal(classifyFetchError("weird"), "parse");
});
