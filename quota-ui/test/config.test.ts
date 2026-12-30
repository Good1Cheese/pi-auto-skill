import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_CONFIG, loadConfigFrom } from "../src/config.ts";

test("empty input yields documented defaults", () => {
	const { config, warning } = loadConfigFrom(undefined);
	assert.deepEqual(config, DEFAULT_CONFIG);
	assert.equal(warning, undefined);
});

test("valid values pass through", () => {
	const { config } = loadConfigFrom({
		refreshMs: 60_000,
		include: ["openai-codex*"],
		thresholds: { warn: 40, crit: 15 },
		colors: { ok: 46, warn: "brightyellow", crit: "#ff0000" },
		hideStatuses: [],
		transport: "curl",
		weekly: { showBelowPercent: 40 },
		labels: { "openai-codex-account-2": "Second" },
	});
	assert.equal(config.refreshMs, 60_000);
	assert.deepEqual(config.include, ["openai-codex*"]);
	assert.deepEqual(config.thresholds, { warn: 40, crit: 15 });
	assert.deepEqual(config.colors, { ok: "46", warn: "brightyellow", crit: "#ff0000" });
	assert.deepEqual(config.hideStatuses, []);
	assert.equal(config.transport, "curl");
	assert.deepEqual(config.weekly, { showBelowPercent: 40 });
	assert.deepEqual(config.labels, { "openai-codex-account-2": "Second" });
});

test("invalid fields fall back per-field", () => {
	const { config } = loadConfigFrom({
		refreshMs: "fast",
		include: "zai",
		thresholds: { warn: 500, crit: -3 },
		colors: { ok: null, warn: 300, crit: true },
		widget: "yes",
		statusTemplate: "obsolete keys are ignored",
		hideStatuses: [42, ""],
		weekly: { showBelowPercent: 101 },
		labels: { p: 42, q: "ok" },
	});
	assert.equal(config.refreshMs, DEFAULT_CONFIG.refreshMs);
	assert.deepEqual(config.include, DEFAULT_CONFIG.include);
	assert.deepEqual(config.thresholds, DEFAULT_CONFIG.thresholds);
	assert.deepEqual(config.colors, DEFAULT_CONFIG.colors);
	// Junk entries are filtered; an emptied list is a valid "clear nothing".
	assert.deepEqual(config.hideStatuses, []);
	assert.equal(config.weekly.showBelowPercent, DEFAULT_CONFIG.weekly.showBelowPercent);
	// Non-string label values are dropped, valid ones kept.
	assert.deepEqual(config.labels, { q: "ok" });
});

test("weekly.showBelowPercent accepts 0 (= never show weekly) and clamps 0-100", () => {
	assert.equal(loadConfigFrom({ weekly: { showBelowPercent: 0 } }).config.weekly.showBelowPercent, 0);
	assert.equal(loadConfigFrom({ weekly: { showBelowPercent: 100 } }).config.weekly.showBelowPercent, 100);
	assert.equal(loadConfigFrom({ weekly: { showBelowPercent: -5 } }).config.weekly.showBelowPercent, DEFAULT_CONFIG.weekly.showBelowPercent);
	assert.equal(loadConfigFrom({ weekly: "no" }).config.weekly.showBelowPercent, DEFAULT_CONFIG.weekly.showBelowPercent);
});

test("crit > warn resets thresholds to defaults", () => {
	const { config } = loadConfigFrom({ thresholds: { warn: 10, crit: 30 } });
	assert.deepEqual(config.thresholds, DEFAULT_CONFIG.thresholds);
});

test("out-of-range refreshMs clamps or falls back", () => {
	assert.equal(loadConfigFrom({ refreshMs: 100 }).config.refreshMs, DEFAULT_CONFIG.refreshMs);
	assert.equal(loadConfigFrom({ refreshMs: 20_000 }).config.refreshMs, 20_000);
});

test("non-object config falls back wholesale with a warning", () => {
	const { config, warning } = loadConfigFrom([1, 2]);
	assert.deepEqual(config, DEFAULT_CONFIG);
	assert.match(warning ?? "", /not an object/);
});

test("transport accepts auto/curl/fetch and falls back to auto", () => {
	assert.equal(loadConfigFrom({ transport: "curl" }).config.transport, "curl");
	assert.equal(loadConfigFrom({ transport: "fetch" }).config.transport, "fetch");
	assert.equal(loadConfigFrom({ transport: "auto" }).config.transport, "auto");
	assert.equal(loadConfigFrom({}).config.transport, DEFAULT_CONFIG.transport);
	assert.equal(loadConfigFrom({ transport: "nc" }).config.transport, DEFAULT_CONFIG.transport);
	assert.equal(loadConfigFrom({ transport: 7 }).config.transport, DEFAULT_CONFIG.transport);
});
