/**
 * GLM (zai) best-effort limit detection from assistant error text.
 *
 * pi surfaces a thrown provider error in the assistant message as
 * `<status>: <body>` (dist/api/openai-completions.js formatProviderError), so a
 * GLM 5h-limit rejection looks like `429: {"error":{"code":"1308",...}}`.
 * When we see that, we mark the zai 5h window as 100% used immediately — much
 * faster than waiting for the next polling cycle — even though the usage
 * endpoint itself is fetched live (verified working on api.z.ai).
 */

import { epochMs } from "./usage.ts";

export type ZaiLimitHit = {
	hit: boolean;
	/** Reconstructed reset time if the body carried one, else undefined. */
	resetAt?: number;
};

const RESET_KEYS = ["retry_after", "retryafter", "reset_at", "resetat", "reset_time", "resettime"];

function collectNumbers(value: unknown, depth: number, found: number[]): void {
	if (depth > 6 || found.length > 16) return;
	if (typeof value === "number") {
		found.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectNumbers(item, depth + 1, found);
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			if (RESET_KEYS.includes(key.replace(/[\s_-]/g, "").toLowerCase())) {
				collectNumbers(item, depth + 1, found);
			}
		}
	}
}

function extractResetAt(body: unknown): number | undefined {
	const found: number[] = [];
	collectNumbers(body, 0, found);
	// Prefer a value that looks like an epoch (seconds or ms).
	const epochLike = found.find((n) => n > 1e9);
	return epochLike !== undefined ? (epochMs(epochLike) ?? epochLike) : undefined;
}

export function parseZaiLimitError(errorMessage: unknown): ZaiLimitHit {
	if (typeof errorMessage !== "string") return { hit: false };
	const text = errorMessage.trim();
	if (!/\b429\b/.test(text)) return { hit: false };
	// The GLM limit code is 1308; without a parseable body, any 429 from a zai
	// provider is still a hard limit signal worth surfacing (callers filter by
	// provider family, so a foreign 429 never lands in a zai cell).
	const braceStart = text.indexOf("{");
	const braceEnd = text.lastIndexOf("}");
	if (braceStart !== -1 && braceEnd > braceStart) {
		try {
			const body: unknown = JSON.parse(text.slice(braceStart, braceEnd + 1));
			const flat = JSON.stringify(body);
			const mentionsLimit =
				flat.includes("1308") ||
				/usage|limit|exceed|quota|exhaust/i.test(flat);
			if (!mentionsLimit) return { hit: false };
			return { hit: true, resetAt: extractResetAt(body) };
		} catch {
			/* fall through to text-only verdict */
		}
	}
	return { hit: true };
}
