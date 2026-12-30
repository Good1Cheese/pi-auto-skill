/**
 * Config loading for ~/.pi/agent/quota-ui.json. Read fresh on every use
 * (auto-skill convention): threshold or template edits apply on the next
 * refresh cycle without /reload. Invalid values fall back per-field to the
 * documented defaults; a malformed file falls back wholesale.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeLogText } from "./redact.ts";
import type { QuotaUiConfig } from "./render.ts";

export const DEFAULT_CONFIG: QuotaUiConfig = {
	refreshMs: 120_000,
	include: ["openai-codex*", "zai"],
	thresholds: { warn: 30, crit: 10 },
	colors: { ok: "green", warn: "yellow", crit: "red" },
	hideStatuses: ["pi-lspconfig"],
	transport: "auto",
	weekly: { showBelowPercent: 25 },
	labels: {},
};

export const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
export const CONFIG_PATH = join(AGENT_DIR, "quota-ui.json");

export type LoadedConfig = { config: QuotaUiConfig; warning?: string };

function asStringArray(value: unknown, fallback: string[]): string[] {
	// An empty array is a valid choice (e.g. hideStatuses: [] = clear nothing);
	// only non-arrays or arrays with junk fall back.
	if (!Array.isArray(value)) return fallback;
	return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function asBoundedNumber(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const clamped = Math.floor(value);
	return clamped >= min && clamped <= max ? clamped : fallback;
}

function asColorSpec(value: unknown, fallback: string): string {
	if (typeof value !== "string" && typeof value !== "number") return fallback;
	const text = String(value).trim().toLowerCase();
	if (text.length === 0) return fallback;
	// Numeric 256-color specs must be in range; names/other specs pass through
	// (render.ts falls back to plain text for unknown names).
	if (/^\d+$/.test(text)) {
		const numeric = Number(text);
		if (numeric < 0 || numeric > 255) return fallback;
	}
	return text;
}

function asTransport(value: unknown, fallback: QuotaUiConfig["transport"]): QuotaUiConfig["transport"] {
	return value === "auto" || value === "curl" || value === "fetch" ? value : fallback;
}

function asLabels(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const labels: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string" && entry.length > 0) labels[key] = entry;
	}
	return labels;
}

export function loadConfigFrom(raw: unknown): LoadedConfig {
	if (raw === undefined || raw === null) return { config: { ...DEFAULT_CONFIG } };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return {
			config: { ...DEFAULT_CONFIG },
			warning: "quota-ui.json is not an object; using defaults",
		};
	}
	const source = raw as Record<string, unknown>;
	const thresholdsSource = (source.thresholds ?? {}) as Record<string, unknown>;
	const colorsSource = (source.colors ?? {}) as Record<string, unknown>;
	const config: QuotaUiConfig = {
		refreshMs: asBoundedNumber(source.refreshMs, 15_000, 3_600_000, DEFAULT_CONFIG.refreshMs),
		include: asStringArray(source.include, DEFAULT_CONFIG.include),
		thresholds: {
			warn: asBoundedNumber(thresholdsSource.warn, 1, 100, DEFAULT_CONFIG.thresholds.warn),
			crit: asBoundedNumber(thresholdsSource.crit, 0, 100, DEFAULT_CONFIG.thresholds.crit),
		},
		colors: {
			ok: asColorSpec(colorsSource.ok, DEFAULT_CONFIG.colors.ok),
			warn: asColorSpec(colorsSource.warn, DEFAULT_CONFIG.colors.warn),
			crit: asColorSpec(colorsSource.crit, DEFAULT_CONFIG.colors.crit),
		},
		hideStatuses: asStringArray(source.hideStatuses, DEFAULT_CONFIG.hideStatuses),
		transport: asTransport(source.transport, DEFAULT_CONFIG.transport),
		weekly: {
			showBelowPercent: asBoundedNumber(
				(source.weekly ?? {})['showBelowPercent'],
				0,
				100,
				DEFAULT_CONFIG.weekly.showBelowPercent,
			),
		},
		labels: asLabels(source.labels),
	};
	if (config.thresholds.crit > config.thresholds.warn) {
		config.thresholds = { ...DEFAULT_CONFIG.thresholds };
	}
	return { config };
}

export function loadConfig(path = CONFIG_PATH): LoadedConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { config: { ...DEFAULT_CONFIG } };
		return {
			config: { ...DEFAULT_CONFIG },
			warning: `quota-ui.json unreadable (${sanitizeLogText(error)}); using defaults`,
		};
	}
	return loadConfigFrom(raw);
}
