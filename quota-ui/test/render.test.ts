import test from "node:test";
import assert from "node:assert/strict";

import {
	ansi256,
	renderAccountRow,
	renderAccountSegment,
	renderStatusLine,
	renderTableText,
	renderWidgetLines,
	stateFor,
	type QuotaUiConfig,
} from "../src/render.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { UsageSnapshot } from "../src/usage.ts";

const NOW = 1_760_000_000_000;

const CONFIG: QuotaUiConfig = { ...DEFAULT_CONFIG };

function codex(overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
	return {
		provider: "openai-codex",
		family: "codex",
		label: "Codex",
		account: "user@example.com",
		plan: "team",
		windows: [
			{ id: "5h", usedPercent: 0, resetAt: NOW + 4 * 3600_000, windowSeconds: 18000 },
			{ id: "7d", usedPercent: 31, resetAt: NOW + 5 * 86400_000, windowSeconds: 604800 },
		],
		fetchedAt: NOW,
		source: "fetch",
		serviceable: true,
		...overrides,
	};
}

test("ansi256 wraps named and numeric specs, passes unknown through", () => {
	assert.equal(ansi256("green", "x"), "\u001b[38;5;2mx\u001b[39m");
	assert.equal(ansi256("RED", "x"), "\u001b[38;5;1mx\u001b[39m");
	assert.equal(ansi256(208, "x"), "\u001b[38;5;208mx\u001b[39m");
	assert.equal(ansi256("208", "x"), "\u001b[38;5;208mx\u001b[39m");
	assert.equal(ansi256("notacolor", "x"), "x");
	assert.equal(ansi256(undefined, "x"), "x");
});

test("stateFor applies <= thresholds on percent left and flags spent", () => {
	const base = codex();
	assert.equal(stateFor(base, { warn: 30, crit: 10 }), "ok"); // lowest left 69
	assert.equal(stateFor({ ...base, windows: [base.windows[0], { id: "7d", usedPercent: 69 }] }, { warn: 30, crit: 10 }), "ok"); // 31 left
	assert.equal(stateFor({ ...base, windows: [{ id: "5h", usedPercent: 70 }] }, { warn: 30, crit: 10 }), "warn"); // 30 left, boundary <=
	assert.equal(stateFor({ ...base, windows: [{ id: "5h", usedPercent: 71 }] }, { warn: 30, crit: 10 }), "warn"); // 29 left
	assert.equal(stateFor({ ...base, windows: [{ id: "5h", usedPercent: 90 }] }, { warn: 30, crit: 10 }), "crit"); // 10 left, boundary <=
	assert.equal(stateFor({ ...base, windows: [{ id: "5h", usedPercent: 89 }] }, { warn: 30, crit: 10 }), "warn");
	assert.equal(stateFor({ ...base, serviceable: false }, { warn: 30, crit: 10 }), "spent");
	assert.equal(stateFor({ ...base, windows: [] }, { warn: 30, crit: 10 }), undefined);
});

test("status segment is minimal: <short> <left5h>% [<reset>], weekly hidden when far", () => {
	// Fresh account: 5h used 0 → 100% left, no reset suffix, no "5h" prefix, weekly (69 left) hidden.
	assert.equal(renderAccountSegment(codex(), CONFIG, NOW), "\u001b[38;5;2mCodex 100%\u001b[39m");
	// Usage begun: used% + reset countdown.
	const used = codex({
		windows: [
			{ id: "5h", usedPercent: 18, resetAt: NOW + 3 * 3600_000 + 12 * 60_000, windowSeconds: 18000 },
			{ id: "7d", usedPercent: 39, resetAt: NOW + 5 * 86400_000, windowSeconds: 604800 },
		],
	});
	assert.equal(renderAccountSegment(used, CONFIG, NOW), "\u001b[38;5;2mCodex 82% 3h12m\u001b[39m");
});

test("weekly window shows in the status line only when remaining <= showBelowPercent", () => {
	const mk = (used7d: number) =>
		codex({
			windows: [
				{ id: "5h", usedPercent: 18, resetAt: NOW + 3 * 3600_000, windowSeconds: 18000 },
				{ id: "7d", usedPercent: used7d, resetAt: NOW + 5 * 86400_000, windowSeconds: 604800 },
			],
		});
	// No 5h window (e.g. right after its reset): the first window is shown
	// with its id, and the weekly suffix must not repeat it.
	const weeklyOnly = mk(79);
	weeklyOnly.windows = [weeklyOnly.windows[1]];
	assert.match(renderAccountSegment(weeklyOnly, CONFIG, NOW), /Codex 7d 21%\u001b\[39m$/);
	assert.doesNotMatch(renderAccountSegment(weeklyOnly, CONFIG, NOW), /7d 21%.*7d 21%/);
	// 61% left → hidden (default showBelowPercent 25)
	assert.doesNotMatch(renderAccountSegment(mk(39), CONFIG, NOW), /7d/);
	// 15% left → shown as left (15%)
	assert.match(renderAccountSegment(mk(85), CONFIG, NOW), / 7d 15%/);
	// boundary: exactly 25% left → shown (<=)
	assert.match(renderAccountSegment(mk(75), CONFIG, NOW), / 7d 25%/);
	// showBelowPercent: 0 → never shown, even at 15% left
	const never: QuotaUiConfig = { ...CONFIG, weekly: { showBelowPercent: 0 } };
	assert.doesNotMatch(renderAccountSegment(mk(85), never, NOW), /7d/);
});

test("status-line coloring is by 5h remaining (warn <=30, crit <=10)", () => {
	const mk = (used5h: number) => codex({ windows: [{ id: "5h", usedPercent: used5h, resetAt: NOW + 3 * 3600_000, windowSeconds: 18000 }] });
	assert.match(renderAccountSegment(mk(71), CONFIG, NOW), /\u001b\[38;5;3m/); // 29 left → warn yellow
	assert.match(renderAccountSegment(mk(90), CONFIG, NOW), /\u001b\[38;5;1m/); // 10 left → crit red
	assert.match(renderAccountSegment(codex({ serviceable: false }), CONFIG, NOW), /\u001b\[38;5;1m/); // spent → crit
});

test("short labels: config override first, else provider short form", () => {
	const labelled: QuotaUiConfig = { ...CONFIG, labels: { "openai-codex-account-2": "Second" } };
	const a2 = codex({ provider: "openai-codex-account-2", label: "Codex A2", account: undefined });
	assert.match(renderAccountSegment(a2, labelled, NOW), /\u001b\[38;5;2mSecond/);
	assert.match(renderAccountSegment(a2, CONFIG, NOW), /A2 100%/);
	// zai → GLM
	const zai = codex({ provider: "zai", family: "zai", label: "GLM", plan: "lite" });
	assert.match(renderAccountSegment(zai, CONFIG, NOW), /GLM/);
});

test("a blocked account renders as net, not as an account error", () => {
	const blocked = codex({ windows: [], error: { kind: "blocked" } });
	assert.equal(renderAccountSegment(blocked, CONFIG, NOW), "\u001b[38;5;8mCodex net\u001b[39m");
	const row = renderAccountRow(blocked, CONFIG, NOW);
	assert.deepEqual(row.slice(1, 5), ["n/a", "n/a", "-", "net"]);
	// Other error kinds keep the explicit kind cell.
	const auth = codex({ windows: [], error: { kind: "auth" } });
	assert.match(renderAccountSegment(auth, CONFIG, NOW), /n\/a \(auth\)/);
	assert.equal(renderAccountRow(auth, CONFIG, NOW)[4], "n/a (auth)");
});

test("renderStatusLine joins minimal groups with ' | ' and adds age suffix when stale", () => {
	const fresh = [
		codex(),
		codex({ provider: "openai-codex-account-2", label: "Codex A2", account: "u2@example.com" }),
		codex({
			provider: "zai",
			family: "zai",
			label: "GLM",
			account: undefined,
			plan: "lite",
			windows: [{ id: "5h", usedPercent: 47, resetAt: NOW + 3 * 3600_000 + 44 * 60_000 }],
		}),
	];
	const line = renderStatusLine(fresh, CONFIG, NOW + 10_000);
	assert.equal(
		line,
		"\u001b[38;5;2mCodex 100%\u001b[39m | \u001b[38;5;2mA2 100%\u001b[39m | \u001b[38;5;2mGLM 53% 3h44m\u001b[39m",
	);
	const stale = renderStatusLine([codex({ fetchedAt: NOW - 3 * 60_000 })], CONFIG, NOW);
	assert.match(stale, /· 3m ago$/);
});

test("/quota table shows USED columns as on the z.ai dashboard", () => {
	const lines = renderWidgetLines([codex()], CONFIG, NOW);
	assert.match(lines[0], /^quota-ui · updated/);
	assert.match(lines[1], /^account\s+\| 5h left \| 7d left \| reset in \| state\s+\| updated/);
	assert.match(lines[2], /^Codex · user…\s+\| 100%\s+\| 69%/);
	assert.ok(lines[2].includes(" ok "));
	assert.ok(lines.length <= 10);
});

test("/quota table caps at 10 lines", () => {
	const many = Array.from({ length: 12 }, (_, i) => codex({ provider: `openai-codex-account-${i}`, label: `Codex A${i}` }));
	const lines = renderWidgetLines(many, CONFIG, NOW);
	assert.equal(lines.length, 10);
	assert.equal(lines[9], "… (table truncated)");
});

test("/quota table degrades failed accounts to n/a (kind)", () => {
	const row = renderAccountRow(
		{
			provider: "zai",
			family: "zai",
			label: "GLM",
			windows: [],
			fetchedAt: NOW,
			source: "fetch",
			error: { kind: "auth" },
		},
		CONFIG,
		NOW,
	);
	assert.deepEqual(row.slice(1, 5), ["n/a", "n/a", "-", "n/a (auth)"]);
});

test("/quota header reports transport and proxy when provided", () => {
	const curl = renderWidgetLines([codex()], CONFIG, NOW, { transport: "curl", proxy: "127.0.0.1:2080" });
	assert.match(curl[0], /quota-ui · transport curl · proxy 127\.0\.0\.1:2080 · updated/);
	const fetched = renderWidgetLines([codex()], CONFIG, NOW, { transport: "fetch" });
	assert.match(fetched[0], /quota-ui · transport fetch · updated/);
	assert.doesNotMatch(fetched[0], /proxy/);
	assert.match(renderWidgetLines([codex()], CONFIG, NOW)[0], /^quota-ui · updated/);
});

test("renderTableText is plain text without ANSI", () => {
	const text = renderTableText([codex()], CONFIG, NOW);
	assert.ok(!text.includes("\u001b["));
	assert.ok(text.includes("quota-ui · updated"));
	const withTransport = renderTableText([codex()], CONFIG, NOW, { transport: "curl", proxy: "h:1" });
	assert.ok(withTransport.includes("transport curl"));
	assert.ok(withTransport.includes("proxy h:1"));
});
