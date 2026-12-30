/**
 * Rendering. Two surfaces:
 * - status line (ctx.ui.setStatus): extreme minimalism — per account
 *   "<short> <left5h>% <reset>", the 7d window appended ONLY when it is
 *   actually close to the limit (weekly.showBelowPercent).
 * - /quota table (ctx.ui.notify): full details — account names, 5h/7d left,
 *   reset times, state, updated age, transport/proxy provenance.
 *
 * All displayed percentages are percent LEFT (remaining = 100 − used), per
 * the user's preference; urgency/coloring is computed from the same
 * remaining percent (smaller = worse). Colors are
 * ANSI 256 sequences (\u001b[38;5;2m…\u001b[39m) so the same text renders in
 * the TUI footer and in pi-web's RPC stream.
 */

import {
	formatAge,
	formatResetDuration,
	lowestRemaining,
	nextResetAt,
	providerShortLabel,
	remainingPercent,
	type UsageSnapshot,
} from "./usage.ts";

export type QuotaUiConfig = {
	refreshMs: number;
	include: string[];
	thresholds: { warn: number; crit: number };
	colors: { ok: string; warn: string; crit: string };
	hideStatuses: string[];
	/** Proxy transport selection; "auto" uses curl when a proxy env var is set. */
	transport: "auto" | "curl" | "fetch";
	/** Status line shows the 7d window only when 7d remaining ≤ showBelowPercent (0 = never). */
	weekly: { showBelowPercent: number };
	/** Optional provider → short label overrides for the status line. */
	labels: Record<string, string>;
};

/** How the last refresh actually reached the endpoints (for the /quota header). */
export type TransportInfo = { transport: "curl" | "fetch"; proxy?: string };

const NAMED_COLORS: Record<string, number> = {
	green: 2,
	yellow: 3,
	red: 1,
	blue: 4,
	magenta: 5,
	cyan: 6,
	white: 7,
	gray: 8,
	grey: 8,
};

/** Wrap text in an ANSI 256-color sequence. Unknown spec → text unchanged. */
export function ansi256(colorSpec: string | number | undefined, text: string): string {
	let code: number | undefined;
	if (typeof colorSpec === "number" && Number.isInteger(colorSpec) && colorSpec >= 0 && colorSpec <= 255) {
		code = colorSpec;
	} else if (typeof colorSpec === "string") {
		const trimmed = colorSpec.trim().toLowerCase();
		if (/^\d+$/.test(trimmed)) {
			const numeric = Number(trimmed);
			if (numeric >= 0 && numeric <= 255) code = numeric;
		} else {
			code = NAMED_COLORS[trimmed];
		}
	}
	if (code === undefined) return text;
	return `\u001b[38;5;${code}m${text}\u001b[39m`;
}

export type AccountState = "ok" | "warn" | "crit" | "spent";

/**
 * Worst-state classification from percent LEFT. Boundaries are <= like
 * pi-multi-account usageColor: pctLeft <= crit → crit, <= warn → warn.
 */
export function stateFor(
	snapshot: UsageSnapshot,
	thresholds: { warn: number; crit: number },
): AccountState | undefined {
	if (snapshot.serviceable === false) return "spent";
	const lowest = lowestRemaining(snapshot);
	if (lowest === undefined) return undefined;
	if (lowest <= thresholds.crit) return "crit";
	if (lowest <= thresholds.warn) return "warn";
	return "ok";
}

/** The 5h window, the one the minimal status line is built around. */
function fiveHourWindow(snapshot: UsageSnapshot): UsageSnapshot["windows"][number] | undefined {
	return snapshot.windows.find((w) => w.id === "5h");
}

/**
 * Segment color: by 5h remaining (warn ≤30, crit ≤10). Falls back to the
 * lowest remaining across windows when there is no 5h window.
 */
function colorSpecFor(snapshot: UsageSnapshot, config: QuotaUiConfig): string | number | undefined {
	if (snapshot.serviceable === false) return config.colors.crit;
	const five = fiveHourWindow(snapshot);
	const remaining = five ? remainingPercent(five) : lowestRemaining(snapshot);
	if (remaining === undefined) return undefined;
	if (remaining <= config.thresholds.crit) return config.colors.crit;
	if (remaining <= config.thresholds.warn) return config.colors.warn;
	return config.colors.ok;
}

/** " 7d 15%" — only when 7d is actually close to the limit (remaining ≤ showBelow). */
function weeklySegment(snapshot: UsageSnapshot, config: QuotaUiConfig): string | undefined {
	const showBelow = config.weekly.showBelowPercent;
	if (showBelow <= 0) return undefined;
	const seven = snapshot.windows.find((w) => w.id === "7d");
	if (!seven) return undefined;
	const left = remainingPercent(seven);
	if (left > showBelow) return undefined;
	return `7d ${left}%`;
}

/**
 * One account's minimal status-line segment, e.g. "Codex 47% 3h48m".
 * Percent LEFT in the 5h window; reset countdown once usage has begun;
 * weekly appended only when near the limit. Errors degrade to dim
 * "net" (Cloudflare block) or "n/a (kind)".
 */
export function renderAccountSegment(snapshot: UsageSnapshot, config: QuotaUiConfig, now: number): string {
	const label = config.labels[snapshot.provider] ?? providerShortLabel(snapshot.provider);
	if (snapshot.error) {
		// A Cloudflare challenge ("blocked") is a network condition, not an
		// account error — show it as "net" per the status-line convention.
		if (snapshot.error.kind === "blocked") return ansi256(8, `${label} net`);
		return ansi256(8, `${label} n/a (${snapshot.error.kind})`);
	}
	const five = fiveHourWindow(snapshot);
	let segment: string;
	// Without a 5h window the first window is shown with its own id; when
	// that is 7d, the weekly suffix would repeat the same number.
	let shownWeekly = false;
	if (five) {
		const reset =
			five.usedPercent > 0 && five.resetAt !== undefined
				? ` ${formatResetDuration(five.resetAt, now)}`
				: "";
		segment = `${label} ${remainingPercent(five)}%${reset}`;
	} else {
		const first = snapshot.windows[0];
		segment = first ? `${label} ${first.id} ${remainingPercent(first)}%` : `${label} n/a`;
		shownWeekly = first?.id === "7d";
	}
	const weekly = shownWeekly ? undefined : weeklySegment(snapshot, config);
	if (weekly) segment += ` ${weekly}`;
	return ansi256(colorSpecFor(snapshot, config), segment);
}

export function shortAccount(account: string | undefined): string | undefined {
	if (!account) return undefined;
	const at = account.indexOf("@");
	const local = at > 0 ? account.slice(0, at) : account;
	return local ? `${local.slice(0, 8)}…` : undefined;
}

/** Whole status line: minimal groups joined by " | ", stale data gets an age suffix. */
export function renderStatusLine(
	accounts: UsageSnapshot[],
	config: QuotaUiConfig,
	now: number,
): string {
	const segments = accounts.map((account) => renderAccountSegment(account, config, now));
	const ages = accounts.map((account) => now - account.fetchedAt);
	const oldest = ages.length > 0 ? Math.max(...ages) : 0;
	const staleSuffix = oldest >= 90_000 ? ` · ${formatAge(oldest)}` : "";
	return `${segments.join(" | ")}${staleSuffix}`;
}

/** /quota table rows: account | 5h left | 7d left | reset in | state | updated. */
export function renderAccountRow(snapshot: UsageSnapshot, config: QuotaUiConfig, now: number): string[] {
	const byId = new Map(snapshot.windows.map((w) => [w.id, w]));
	// Cells show percent LEFT (same convention as the status line).
	const cell = (id: string) => {
		const win = byId.get(id);
		return win ? `${remainingPercent(win)}%` : "n/a";
	};
	let resetCell = "-";
	let stateCell = "n/a";
	if (snapshot.error) {
		stateCell = snapshot.error.kind === "blocked" ? "net" : `n/a (${snapshot.error.kind})`;
	} else {
		const reset = nextResetAt(snapshot, now);
		if (reset !== undefined) resetCell = formatResetDuration(reset, now);
		const state = stateFor(snapshot, config.thresholds);
		stateCell = state ?? "n/a";
	}
	const updated = formatAge(now - snapshot.fetchedAt);
	const accountCell = snapshot.account
		? `${snapshot.label} · ${shortAccount(snapshot.account)}`
		: snapshot.label;
	return [accountCell, cell("5h"), cell("7d"), resetCell, stateCell, updated];
}

const COLUMNS = ["account", "5h left", "7d left", "reset in", "state", "updated"] as const;

export function renderWidgetLines(
	accounts: UsageSnapshot[],
	config: QuotaUiConfig,
	now: number,
	transportInfo?: TransportInfo,
): string[] {
	if (accounts.length === 0) {
		return ["quota-ui · no accounts matched include", COLUMNS.join(" | ")];
	}
	const rows = accounts.map((account) => renderAccountRow(account, config, now));
	const widths = COLUMNS.map((column, index) =>
		Math.max(column.length, ...rows.map((row) => row[index].length)),
	);
	const header = COLUMNS.map((column, index) => column.padEnd(widths[index])).join(" | ");
	const body = rows.map(
		(row) => row.map((cellValue, index) => cellValue.padEnd(widths[index])).join(" | "),
	);
	const oldest = Math.min(...accounts.map((account) => account.fetchedAt));
	// Transport/proxy provenance (host:port only, no credentials) so a second
	// machine's /quota output shows how the data was fetched.
	const transportBits = transportInfo
		? [
				`transport ${transportInfo.transport}`,
				...(transportInfo.proxy ? [`proxy ${transportInfo.proxy}`] : []),
		  ]
		: [];
	const lines = [
		["quota-ui", ...transportBits, `updated ${formatAge(now - oldest)}`].join(" · "),
		header,
		...body,
	];
	return lines.length <= 10 ? lines : [...lines.slice(0, 9), "… (table truncated)"];
}

/** Plain-text table for /quota (no ANSI), used with ctx.ui.notify. */
export function renderTableText(
	accounts: UsageSnapshot[],
	config: QuotaUiConfig,
	now: number,
	transportInfo?: TransportInfo,
): string {
	return renderWidgetLines(accounts, config, now, transportInfo).join("\n");
}
