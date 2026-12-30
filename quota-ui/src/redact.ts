/**
 * Log/detail redaction for quota-ui. Any provider error text that is stored,
 * shown, or debug-logged goes through sanitizeLogText first: first line only,
 * whitespace collapsed, obvious secrets blanked, hard length cap.
 * (Convention shared with auto-skill's src/judge-route.ts sanitizeLogText.)
 */

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/sk-[A-Za-z0-9_-]{8,}/g, "sk-…"],
	[/Bearer\s+\S+/gi, "Bearer …"],
	[/\b(api[-_]?key|access[-_]?token|refresh[-_]?token|authorization)\s*[:=]\s*(?!Bearer\s+…)\S+/gi, "$1 …"],
	[/\b[A-Za-z0-9_-]{32,}\b/g, "…"],
];

export function sanitizeLogText(text: unknown, maxChars = 160): string {
	const raw = typeof text === "string" ? text : text instanceof Error ? text.message : "";
	const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
	let out = firstLine.replace(/\s+/g, " ").trim();
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
	return out;
}
