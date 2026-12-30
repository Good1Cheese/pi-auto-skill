/**
 * Process-wide duplicate-instance guard.
 *
 * Incident this guards against: the user's pi process had two copies of this
 * extension loaded (npm + local). The judge ran in one copy while the
 * propose_skill tool belonged to the other, so the tool answered
 * "No skill was requested". pi 1.12 has no API to list registered extension
 * tools (no getRegisteredTools on ExtensionAPI), so instead the first copy
 * loaded claims a process-wide slot on globalThis and every later copy of a
 * DIFFERENT module path goes idle before registering anything.
 *
 * Intentionally free of pi imports so it can be unit-tested with plain node.
 */

const INSTANCE_SLOT = Symbol.for("pi-auto-skill.instance");

interface InstanceSlotHost {
	[INSTANCE_SLOT]?: string | undefined;
}

/** This copy's module path: `__filename` under pi's CJS loader, `import.meta.url` under plain node/ESM. */
function ownModulePath(): string {
	return typeof __filename === "string" ? __filename : import.meta.url;
}

export interface InstanceClaim {
	/** true when this copy may register handlers and the propose_skill tool. */
	ok: boolean;
	/** Module path of the copy that already owns the slot (undefined when none). */
	holder?: string | undefined;
	/** This copy's own module path. */
	self: string;
}

/**
 * Claims the process-wide slot for this copy. The first caller wins; a copy
 * loaded from a different path finds the slot taken and must stay idle.
 * Re-entering with the SAME path (module re-evaluated) keeps the claim.
 */
export function claimInstance(): InstanceClaim {
	const slot = globalThis as InstanceSlotHost;
	const self = ownModulePath();
	const holder = slot[INSTANCE_SLOT];
	if (holder !== undefined) {
		return { ok: holder === self, holder, self };
	}
	slot[INSTANCE_SLOT] = self;
	return { ok: true, holder: undefined, self };
}
