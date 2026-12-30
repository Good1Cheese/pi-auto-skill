/**
 * Credential + provider-set resolution for quota-ui.
 *
 * Reads the same files pi-multi-account reads:
 * - auth.json: provider → auth entry. For numbered codex slots the entry is a
 *   non-secret api_key placeholder while the multi-account child proxy is up;
 *   the real OAuth blob then lives in the sidecar
 *   pi-multi-account-proxy-oauth.json under the same provider id
 *   (slot-proxy-auth.ts isChildFacingPlaceholderForSlot rule).
 * - Secrets never leave this module except into fetch headers; they are never
 *   logged, rendered, or persisted.
 */

import { readFileSync } from "node:fs";
import { providerFamily } from "./usage.ts";

export type AuthEntry = {
	type?: string;
	access?: string;
	refresh?: string;
	expires?: number;
	key?: string;
	accountId?: string;
};

export type Credential =
	| { kind: "codex-oauth"; access: string; accountId?: string }
	| { kind: "zai-key"; key: string }
	| { kind: "none"; reason: string };

export function readJsonFile(path: string): Record<string, AuthEntry> | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, AuthEntry>;
		}
	} catch {
		/* missing or malformed → treated as absent */
	}
	return undefined;
}

export function resolveCredential(
	auth: Record<string, AuthEntry> | undefined,
	sidecar: Record<string, AuthEntry> | undefined,
	provider: string,
): Credential {
	const family = providerFamily(provider);
	const entry = auth?.[provider];
	if (family === "codex") {
		if (entry?.type === "oauth" && typeof entry.access === "string" && entry.access) {
			return {
				kind: "codex-oauth",
				access: entry.access,
				accountId: typeof entry.accountId === "string" ? entry.accountId : undefined,
			};
		}
		const shadow = sidecar?.[provider];
		if (shadow?.type === "oauth" && typeof shadow.access === "string" && shadow.access) {
			return {
				kind: "codex-oauth",
				access: shadow.access,
				accountId: typeof shadow.accountId === "string" ? shadow.accountId : undefined,
			};
		}
		return { kind: "none", reason: "no-credential" };
	}
	if (family === "zai") {
		if (entry?.type === "api_key" && typeof entry.key === "string" && entry.key) {
			return { kind: "zai-key", key: entry.key };
		}
		return { kind: "none", reason: "no-credential" };
	}
	return { kind: "none", reason: "unsupported-family" };
}

/** Simple include matcher: `openai-codex*` style suffix globs, exact otherwise. */
export function matchesInclude(provider: string, patterns: string[]): boolean {
	return patterns.some((pattern) => {
		const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
		return new RegExp(`^${escaped}$`).test(provider);
	});
}

/** auth.json provider ids that match the include patterns, in auth.json order. */
export function selectProviders(
	auth: Record<string, AuthEntry> | undefined,
	include: string[],
): string[] {
	if (!auth) return [];
	return Object.keys(auth).filter((key) => matchesInclude(key, include));
}
