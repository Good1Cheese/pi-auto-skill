/** Reject revisions that lose substantial content or structure present in the prior draft. */
export function revisionCollapsed(previous: string, revision: string): boolean {
	const hasFrontmatter = (text: string): boolean => /^---[ \t]*\r?\n(?:[^\r\n]*\r?\n)*?---[ \t]*(?:\r?\n|$)/.test(text);
	const hasSteps = (text: string): boolean => /^#{2,6}\s+steps\b.*$/im.test(text);
	return revision.length < previous.length * 0.6
		|| (hasFrontmatter(previous) && !hasFrontmatter(revision))
		|| (hasSteps(previous) && !hasSteps(revision));
}
