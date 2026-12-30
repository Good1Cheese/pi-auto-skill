import test from "node:test";
import assert from "node:assert/strict";

import {
	epochMs,
	formatAge,
	formatResetDuration,
	lowestRemaining,
	parseCodexUsageBody,
	parseZaiUsageBody,
	providerFamily,
	providerShortLabel,
	providerUsageLabel,
	remainingPercent,
	windowIdFromSeconds,
	UsageParseError,
} from "../src/usage.ts";

const NOW = 1_760_000_000_000;

// Live-verified Codex shape: chatgpt.com/backend-api/wham/usage, 2026-12-29.
const CODEX_FIXTURE = {
	email: "user@example.com",
	plan_type: "team",
	rate_limit: {
		allowed: true,
		limit_reached: false,
		primary_window: {
			used_percent: 6,
			limit_window_seconds: 18000,
			reset_after_seconds: 17000,
			reset_at: Math.floor(NOW / 1000) + 17000,
		},
		secondary_window: {
			used_percent: 32.4,
			limit_window_seconds: 604800,
			reset_after_seconds: 500000,
			reset_at: Math.floor(NOW / 1000) + 500000,
		},
	},
	credits: { has_credits: true, unlimited: false, balance: "10.00" },
};

test("epochMs converts epoch seconds to ms and keeps ms", () => {
	assert.equal(epochMs(Math.floor(NOW / 1000)), NOW);
	assert.equal(epochMs(NOW), NOW);
	assert.equal(epochMs(0), undefined);
	assert.equal(epochMs("x"), undefined);
});

test("windowIdFromSeconds maps 18000→5h, 604800→7d", () => {
	assert.equal(windowIdFromSeconds(18000), "5h");
	assert.equal(windowIdFromSeconds(604800), "7d");
	assert.equal(windowIdFromSeconds(86400), "1d");
});

test("parseCodexUsageBody parses the live fixture into two windows", () => {
	const snapshot = parseCodexUsageBody(CODEX_FIXTURE, "openai-codex", NOW);
	assert.equal(snapshot.family, "codex");
	assert.equal(snapshot.label, "Codex");
	assert.equal(snapshot.account, "user@example.com");
	assert.equal(snapshot.plan, "team");
	assert.equal(snapshot.serviceable, true);
	assert.equal(snapshot.windows.length, 2);
	assert.deepEqual(
		snapshot.windows.map((w) => w.id),
		["5h", "7d"],
	);
	assert.equal(snapshot.windows[0].usedPercent, 6);
	assert.equal(snapshot.windows[0].resetAt, Math.floor(NOW / 1000) * 1000 + 17000 * 1000 - (NOW % 1000));
	// 32.4% used → round to 32 used → 68 left
	assert.equal(remainingPercent(snapshot.windows[1]), 68);
});

test("parseCodexUsageBody flags limit_reached as not serviceable", () => {
	const snapshot = parseCodexUsageBody(
		{
			rate_limit: {
				allowed: false,
				limit_reached: true,
				primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: Math.floor(NOW / 1000) + 60 },
			},
		},
		"openai-codex-account-2",
		NOW,
	);
	assert.equal(snapshot.serviceable, false);
	assert.equal(snapshot.label, "Codex A2");
	assert.equal(remainingPercent(snapshot.windows[0]), 0);
});

test("parseCodexUsageBody throws UsageParseError without rate_limit", () => {
	assert.throws(() => parseCodexUsageBody({}, "openai-codex", NOW), UsageParseError);
	assert.throws(
		() => parseCodexUsageBody({ rate_limit: { allowed: true } }, "openai-codex", NOW),
		UsageParseError,
	);
});

// Live-verified zai shape: api.z.ai/api/monitor/usage/quota/limit, 2026-12-29.
const ZAI_FIXTURE = {
	code: 200,
	msg: "ok",
	success: true,
	data: {
		level: "lite",
		limits: [
			{
				type: "CREDIT_LIMIT",
				unit: 3,
				number: 5,
				usage: 17,
				currentValue: 1700000,
				remaining: 8300000,
				percentage: 17,
				nextResetTime: NOW + 3 * 3600_000,
			},
			{
				type: "TOKENS_LIMIT",
				unit: 6,
				number: 1,
				percentage: 43,
				nextResetTime: NOW + 5 * 86400_000,
			},
		],
	},
};

test("parseZaiUsageBody maps unit 3×5→5h and 6×1→7d from the live fixture", () => {
	const snapshot = parseZaiUsageBody(ZAI_FIXTURE, "zai", NOW);
	assert.equal(snapshot.family, "zai");
	assert.equal(snapshot.label, "GLM");
	assert.equal(snapshot.plan, "lite");
	assert.deepEqual(
		snapshot.windows.map((w) => w.id),
		["5h", "7d"],
	);
	assert.equal(snapshot.windows[0].usedPercent, 17);
	assert.equal(snapshot.windows[0].resetAt, NOW + 3 * 3600_000);
	assert.equal(remainingPercent(snapshot.windows[1]), 57);
	assert.equal(lowestRemaining(snapshot), 57);
});

test("parseZaiUsageBody ignores stale resets and keeps higher duplicate usedPercent", () => {
	const body = {
		success: true,
		code: 0,
		data: {
			limits: [
				{ unit: 3, number: 5, percentage: 10, nextResetTime: NOW - 1000 },
				{ unit: 3, number: 5, percentage: 25, nextResetTime: NOW + 3600_000 },
				{ unit: 3, number: 5, percentage: 20, nextResetTime: NOW + 7200_000 },
			],
		},
	};
	const snapshot = parseZaiUsageBody(body, "zai", NOW);
	assert.equal(snapshot.windows.length, 1);
	assert.equal(snapshot.windows[0].usedPercent, 25);
	assert.equal(snapshot.windows[0].resetAt, NOW + 3600_000);
});

test("parseZaiUsageBody throws on non-success payloads", () => {
	assert.throws(
		() => parseZaiUsageBody({ success: false, code: 500, data: null }, "zai", NOW),
		UsageParseError,
	);
});

test("remainingPercent floors at 0 and rounds", () => {
	assert.equal(remainingPercent({ id: "5h", usedPercent: 120 }), 0);
	assert.equal(remainingPercent({ id: "5h", usedPercent: 0 }), 100);
});

test("formatResetDuration renders Xm / XhYm / XdYh", () => {
	assert.equal(formatResetDuration(NOW + 45 * 60_000, NOW), "45m");
	assert.equal(formatResetDuration(NOW + 3 * 3600_000 + 12 * 60_000, NOW), "3h12m");
	assert.equal(formatResetDuration(NOW + 2 * 86400_000 + 4 * 3600_000, NOW), "2d4h");
	assert.equal(formatResetDuration(NOW - 1000, NOW), "0m");
	assert.equal(formatResetDuration(undefined, NOW), "?");
});

test("formatAge buckets", () => {
	assert.equal(formatAge(0), "just now");
	assert.equal(formatAge(3 * 60_000), "3m ago");
	assert.equal(formatAge(2 * 3600_000), "2h ago");
});

test("providerFamily/providerUsageLabel cover both families", () => {
	assert.equal(providerFamily("openai-codex"), "codex");
	assert.equal(providerFamily("openai-codex-account-12"), "codex");
	assert.equal(providerFamily("zai"), "zai");
	assert.equal(providerFamily("zai-coding-cn"), "zai");
	assert.equal(providerFamily("openai"), undefined);
	assert.equal(providerUsageLabel("openai-codex-account-2"), "Codex A2");
	assert.equal(providerUsageLabel("zai-coding-cn"), "GLM");
	assert.equal(providerUsageLabel("unknown"), "unknown");
});

test("providerShortLabel: short status-line forms", () => {
	assert.equal(providerShortLabel("openai-codex"), "Codex");
	assert.equal(providerShortLabel("openai-codex-account-2"), "A2");
	assert.equal(providerShortLabel("openai-codex-account-10"), "A10");
	assert.equal(providerShortLabel("zai"), "GLM");
	assert.equal(providerShortLabel("zai-coding-cn"), "GLM");
	assert.equal(providerShortLabel("custom-provider"), "custom-provider");
});
