/**
 * Neutral usage snapshot model shared by all providers. Parsers in this module
 * turn provider-specific usage bodies into these shapes; nothing here imports
 * pi, so it is unit-testable with plain `node --test`.
 */

export type UsageWindow = {
	/** Short window label, e.g. "5h", "7d". */
	id: string;
	/** Percent USED (0-100), as reported by the provider. */
	usedPercent: number;
	/** Epoch ms when the window resets. Optional: some sources (429 bodies) lack it. */
	resetAt?: number;
	windowSeconds?: number;
};

export type UsageError = {
	/** Stable kind, e.g. "auth", "http-403", "network", "timeout", "parse", "no-credential". */
	kind: string;
};

export type UsageSnapshot = {
	provider: string;
	family: "codex" | "zai";
	/** Short display label, e.g. "Codex", "Codex A2", "GLM". */
	label: string;
	/** Account email (Codex). Displayed shortened. */
	account?: string;
	/** Plan name, e.g. "team" (Codex) or "lite" (GLM). */
	plan?: string;
	windows: UsageWindow[];
	fetchedAt: number;
	/** "fetch" = live endpoint; "429" = derived from a zai limit error. */
	source: "fetch" | "429";
	/** Provider's own availability verdict (Codex allowed/limit_reached). */
	serviceable?: boolean;
	error?: UsageError;
};

/** Codex epoch fields may arrive in seconds or ms; >=1e10 is already ms. */
export function epochMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	return value >= 1e10 ? value : value * 1000;
}

export function windowIdFromSeconds(seconds: number): string {
	if (seconds === 18000) return "5h";
	if (seconds === 604800) return "7d";
	if (seconds === 86400) return "1d";
	if (seconds % 86400 === 0) return `${Math.round(seconds / 86400)}d`;
	if (seconds % 3600 === 0) return `${Math.round(seconds / 3600)}h`;
	return `${Math.round(seconds / 60)}m`;
}

export type CodexUsageBody = {
	plan_type?: unknown;
	email?: unknown;
	rate_limit?: {
		allowed?: unknown;
		limit_reached?: unknown;
		primary_window?: Record<string, unknown> | null;
		secondary_window?: Record<string, unknown> | null;
	} | null;
};

export class UsageParseError extends Error {}

function parseCodexWindow(
	raw: Record<string, unknown> | null | undefined,
): UsageWindow | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const usedPercent = raw.used_percent;
	if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return undefined;
	const windowSeconds =
		typeof raw.limit_window_seconds === "number" ? raw.limit_window_seconds : undefined;
	const resetAt = epochMs(raw.reset_at);
	return {
		id: windowSeconds !== undefined ? windowIdFromSeconds(windowSeconds) : "window",
		usedPercent: Math.max(0, Math.min(100, Math.round(usedPercent))),
		resetAt,
		windowSeconds,
	};
}

/** Parse a chatgpt.com backend-api/wham/usage body into a snapshot. */
export function parseCodexUsageBody(
	body: CodexUsageBody,
	provider: string,
	fetchedAt: number,
): UsageSnapshot {
	const rateLimit = body?.rate_limit;
	if (!rateLimit || typeof rateLimit !== "object") {
		throw new UsageParseError("codex body has no rate_limit");
	}
	const windows: UsageWindow[] = [];
	for (const raw of [rateLimit.primary_window, rateLimit.secondary_window]) {
		const win = parseCodexWindow(raw);
		if (win) windows.push(win);
	}
	if (windows.length === 0) throw new UsageParseError("codex body has no usable windows");
	const allowed = rateLimit.allowed;
	const limitReached = rateLimit.limit_reached;
	const serviceable =
		typeof allowed === "boolean" || typeof limitReached === "boolean"
			? allowed !== false && limitReached !== true
			: undefined;
	return {
		provider,
		family: "codex",
		label: providerUsageLabel(provider),
		account: typeof body.email === "string" ? body.email : undefined,
		plan: typeof body.plan_type === "string" ? body.plan_type : undefined,
		windows,
		fetchedAt,
		source: "fetch",
		serviceable,
	};
}

/** GLM unit 3 + number 5 = 5 hours; unit 6 + number 1 = 1 week (verified live). */
const ZAI_UNIT_MS: Record<number, number> = { 3: 3_600_000, 4: 86_400_000, 6: 604_800_000 };

export type ZaiUsageBody = {
	success?: unknown;
	code?: unknown;
	data?: {
		level?: unknown;
		limits?: Array<{
			type?: unknown;
			unit?: unknown;
			number?: unknown;
			percentage?: unknown;
			nextResetTime?: unknown;
		}> | null;
	} | null;
};

/** Parse a z.ai / bigmodel.cn monitor usage body. `percentage` is USED percent. */
export function parseZaiUsageBody(
	body: ZaiUsageBody,
	provider: string,
	fetchedAt: number,
): UsageSnapshot {
	const ok = body?.success === true && (body.code === 0 || body.code === 200);
	const limits = body?.data?.limits;
	if (!ok || !Array.isArray(limits)) throw new UsageParseError("zai body is not a success payload");
	const byId = new Map<string, UsageWindow>();
	for (const limit of limits) {
		const usedPercent = limit?.percentage;
		const unit = limit?.unit;
		const number = limit?.number;
		if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) continue;
		if (typeof unit !== "number" || typeof number !== "number") continue;
		const unitMs = ZAI_UNIT_MS[unit];
		if (unitMs === undefined) continue;
		const windowSeconds = (unitMs * number) / 1000;
		const resetAt = epochMs(limit.nextResetTime);
		if (resetAt !== undefined && resetAt <= fetchedAt) continue; // stale reset, ignore
		const win: UsageWindow = {
			id: windowIdFromSeconds(windowSeconds),
			usedPercent: Math.max(0, Math.min(100, Math.round(usedPercent))),
			resetAt,
			windowSeconds,
		};
		const prev = byId.get(win.id);
		if (!prev || win.usedPercent > prev.usedPercent) byId.set(win.id, win);
	}
	if (byId.size === 0) throw new UsageParseError("zai body has no usable limits");
	return {
		provider,
		family: "zai",
		label: providerUsageLabel(provider),
		plan: typeof body.data?.level === "string" ? body.data.level : undefined,
		windows: [...byId.values()],
		fetchedAt,
		source: "fetch",
	};
}

/** Percent LEFT (0-100), floored at 0. */
export function remainingPercent(window: UsageWindow): number {
	return Math.max(0, 100 - Math.round(window.usedPercent));
}

/** Lowest percent LEFT across windows; undefined when there are no windows. */
export function lowestRemaining(snapshot: UsageSnapshot): number | undefined {
	if (snapshot.windows.length === 0) return undefined;
	return Math.min(...snapshot.windows.map(remainingPercent));
}

/** Nearest future reset across windows, in epoch ms. */
export function nextResetAt(snapshot: UsageSnapshot, now: number): number | undefined {
	const resets = snapshot.windows
		.map((w) => w.resetAt)
		.filter((r): r is number => typeof r === "number" && r > now);
	return resets.length > 0 ? Math.min(...resets) : undefined;
}

/** "45m", "3h12m", "2d4h"; elapsed (<=0) → "0m". */
export function formatResetDuration(resetAt: number | undefined, now: number): string {
	if (resetAt === undefined) return "?";
	const minutes = Math.ceil((resetAt - now) / 60_000);
	if (minutes <= 0) return "0m";
	if (minutes < 60) return `${minutes}m`;
	const totalHours = Math.floor(minutes / 60);
	if (totalHours < 48) {
		const rest = minutes % 60;
		return rest ? `${totalHours}h${rest}m` : `${totalHours}h`;
	}
	const days = Math.floor(totalHours / 24);
	const restHours = totalHours % 24;
	return restHours ? `${days}d${restHours}h` : `${days}d`;
}

/** Age string: "just now", "3m ago", "2h ago", "5d ago". */
export function formatAge(ageMs: number): string {
	const minutes = Math.floor(ageMs / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/** openai-codex → "Codex"; openai-codex-account-2 → "Codex A2"; zai* → "GLM". */
export function providerFamily(provider: string): "codex" | "zai" | undefined {
	if (provider === "openai-codex" || /^openai-codex-account-\d+$/.test(provider)) return "codex";
	if (provider === "zai" || provider === "zai-coding-cn") return "zai";
	return undefined;
}

export function providerUsageLabel(provider: string): string {
	const family = providerFamily(provider);
	if (family === "codex") {
		const match = /^openai-codex-account-(\d+)$/.exec(provider);
		return match ? `Codex A${match[1]}` : "Codex";
	}
	if (family === "zai") return "GLM";
	return provider;
}

/** Short status-line form: openai-codex → "Codex"; openai-codex-account-2 → "A2"; zai* → "GLM". */
export function providerShortLabel(provider: string): string {
	const match = /^openai-codex-account-(\d+)$/.exec(provider);
	if (match) return `A${match[1]}`;
	const family = providerFamily(provider);
	if (family === "codex") return "Codex";
	if (family === "zai") return "GLM";
	return provider;
}
