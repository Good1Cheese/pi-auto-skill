/**
 * Duplicate-instance guard (auto-skill convention): two copies of quota-ui in
 * one pi process (npm + local) would fight over the same status/widget keys.
 * A process-wide globalThis slot keyed by Symbol.for records the holder's
 * module path; the first copy wins, later copies warn once and register
 * nothing.
 */

const SLOT = Symbol.for("pi-quota-ui.instance");

export type Claim = { ok: boolean; holder?: string; self: string };

export function claimInstance(): Claim {
	const slot = globalThis as Record<symbol, string | undefined>;
	const self = import.meta.url;
	const holder = slot[SLOT];
	if (holder !== undefined && holder !== self) {
		return { ok: false, holder, self };
	}
	slot[SLOT] = self;
	return { ok: true, self };
}
