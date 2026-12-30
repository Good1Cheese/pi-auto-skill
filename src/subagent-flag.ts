/**
 * Subagent detection through the inherited environment flag.
 *
 * The parent marks itself (PI_AUTO_SKILL_PARENT=<its pid>) in process.env once
 * loaded; every process it spawns inherits the flag. A delegated subagent is a
 * DIRECT child of the marked process (pi-subagents spawns the child with
 * spawn(2), no shell in between). Anything deeper is a leak, not a subagent:
 * a pi-web started from a subagent's bash inherited the flag and classified
 * all of its user-facing sessions as subagents — no skill_hint, no judge.
 *
 * Intentionally free of pi imports so it can be unit-tested with plain node.
 */

export const CHILD_FLAG = "PI_AUTO_SKILL_PARENT";

export function isMarkedSubagent(flag: string | undefined, selfPid: number, parentPid: number): boolean {
	const marked = flag?.trim();
	if (marked === undefined || marked.length === 0) return false;
	// The marked process itself is never its own subagent.
	if (marked === String(selfPid)) return false;
	return marked === String(parentPid);
}
