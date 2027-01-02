/**
 * The flow, behind an injected host so it runs and is tested without Pi:
 *
 *   run settles → minimum bar → judge (one model call) → ask the user →
 *   agent writes via propose_skill → user edits in an editor → save
 */

import { isDeclined, type ProjectState } from "./project-state.ts";
import {
	authoringBrief,
	commonDir,
	judgePrompt,
	parseVerdict,
	type ReferenceSkill,
	type TaskDigest,
	type Verdict,
	wrapUpMessage,
} from "./prompts.ts";
import { type ExistingSkill, parseFrontmatter, validateSkill } from "./skill-files.ts";
import { criticFeedback, criticPrompt, parseCriticReply, invocationPrompt, parseInvocationReply, hasStepCriterion, renderProblems, sanitizeDiff, unifiedDiff, type CriticProblem } from "./critic.ts";
import { DEFAULT_CRITIC, type CriticConfig, type ProposalDebugRecord } from "./judge-route.ts";

export const MIN_TOOL_CALLS = 5;

export interface AutoSkillHost {
	/** Interactive UI available (TUI or RPC with dialogs). */
	hasUI: boolean;
	/** True inside a pi-subagents child process. */
	isSubagent: boolean;
	projectRoot: string;
	skillsDir: string;
	readState(): ProjectState;
	writeState(state: ProjectState): void;
	listSkills(): ExistingSkill[];
	readSkill(path: string): string | undefined;
	loadReference(): ReferenceSkill | undefined;
	/** One model call with the configured judge route; returns the reply text. Throws on total failure. */
	judge(prompt: string): Promise<string>;
	/** Effective minimum bar from the merged config (fresh read); undefined → built-in defaults. */
	bar?(): { minToolCalls: number; ignoreTools: readonly string[] };
	/** Effective draft-critic config (fresh read); undefined → built-in defaults. */
	criticConfig?(): CriticConfig;
	/** One critic call (judge route, thinking low); returns the reply text. Throws on failure. */
	critic?(prompt: string): Promise<string>;
	/** Critic-call failure — fail-open: logged, never blocks the editor. */
	onCriticError?(message: string): void;
	/** The user edited the draft in the editor (proposal diff record for the debug log). */
	logProposalEdit?(record: ProposalDebugRecord): void;
	/** Called right after the judge reply is parsed (used for the optional debug log). */
	onJudgeVerdict?(verdict: Verdict): void;
	confirm(title: string, message: string): Promise<boolean>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	/** Opens a multi-line editor prefilled with `text`; undefined when cancelled. */
	edit(title: string, text: string): Promise<string | undefined>;
	/** Sends the authoring brief to the session's agent as a new turn. */
	sendBrief(text: string): void;
	saveSkill(name: string, content: string): string;
}

/** Adapt the current interactive host UI without changing its review/consent behavior. */
export function reviewUI(getUI: () => {
	notify(message: string, type: "info" | "warning" | "error"): void;
	editor(title: string, text: string): Promise<string | undefined>;
}): Pick<AutoSkillHost, "notify" | "edit"> {
	return {
		notify: (message, type) => getUI().notify(message, type ?? "info"),
		edit: (title, text) => getUI().editor(title, text),
	};
}

export interface Proposal {
	name: string;
	content: string;
}

export type Outcome =
	| { kind: "skipped"; reason: string }
	| { kind: "declined"; name: string }
	| { kind: "briefed"; name: string; action: "create" | "update" }
	| { kind: "error"; reason: string };

/** A skill that was just saved, waiting to be announced under the agent's recap of the task. */
export interface SavedSkill {
	action: "create" | "update";
	name: string;
	path: string;
}

export class AutoSkillController {
	private readonly host: AutoSkillHost;
	/**
	 * The skill the agent was asked to write; propose_skill must match it. `digest` is the task the
	 * skill came from: the run that writes the skill replaces the extension's own digest, so the
	 * task is kept here for the recap that follows.
	 */
	private pending: {
		name: string;
		action: "create" | "update";
		digest: TaskDigest;
		/** Critique→fix rounds used for this draft; reset when a new brief is sent. */
		criticRound: number;
		/** Findings from the last critique — reported once the round cap is exhausted. */
		problems: CriticProblem[];
		existing: ExistingSkill[];
		existingContent?: string;
		invocationRevised: boolean;
	} | undefined;
	private saved: SavedSkill | undefined;
	/** Bumped by every user prompt, so a judgement that finishes late is dropped. */
	private generation = 0;

	constructor(host: AutoSkillHost) {
		this.host = host;
	}

	onUserPrompt(): void {
		this.generation++;
		// A skill saved just before: the user went on to something else, so its recap is no longer
		// "the last thing in the chat" and the saved block would be out of place.
		this.saved = undefined;
	}

	isWriting(): boolean {
		return this.pending !== undefined;
	}

	/** After a run settles: decide, ask, and brief the agent. */
	async onTaskFinished(digest: TaskDigest, toolCalls: number, options: { force?: boolean } = {}): Promise<Outcome> {
		const host = this.host;
		if (!host.hasUI) return { kind: "skipped", reason: "no interactive UI" };
		if (host.isSubagent) return { kind: "skipped", reason: "subagent" };
		if (this.pending) return { kind: "skipped", reason: "already writing a skill" };

		const state = host.readState();
		if (!options.force && !state.enabled) return { kind: "skipped", reason: "disabled for this project" };
		// Configurable bar: only tool calls NOT matching ignoreTools prefixes count; the
		// changed-files escape hatch is unchanged.
		const bar = host.bar?.() ?? { minToolCalls: MIN_TOOL_CALLS, ignoreTools: [] as readonly string[] };
		// The agent's own skill_hint is a hard signal: it bypasses the minimum bar (the task is
		// still judged and still confirmed — the user decides).
		if (!options.force && !digest.hint && toolCalls < bar.minToolCalls && digest.changedFiles.length === 0) {
			return { kind: "skipped", reason: "below the minimum bar" };
		}

		const reference = host.loadReference();
		if (!reference) {
			if (options.force) {
				host.notify("auto-skill: writing-great-skills is not installed (~/.pi/agent/skills/writing-great-skills), so no skill was written.", "error");
			}
			return { kind: "error", reason: "writing-great-skills not found" };
		}

		const existing = host.listSkills();
		const declined = options.force ? [] : state.declined;
		const generation = this.generation;

		let verdict: Verdict;
		try {
			const reply = await host.judge(judgePrompt(digest, existing, declined));
			verdict = parseVerdict(reply, existing, declined, digest);
			host.onJudgeVerdict?.(verdict);
		} catch (error) {
			// Surface total judge failure (chain + fallback) even on the automatic path;
			// upstream 0.3.1 swallowed this silently.
			const reason = error instanceof Error ? error.message : String(error);
			host.notify(`auto-skill: judge failed — ${reason}`, "warning");
			return { kind: "error", reason };
		}
		if (generation !== this.generation) return { kind: "skipped", reason: "the user moved on" };

		if (verdict.action === "skip" || !verdict.name) {
			if (options.force) host.notify(`auto-skill: the task does not look like a reusable procedure${verdict.reason ? ` (${verdict.reason})` : ""}.`, "info");
			return { kind: "skipped", reason: verdict.reason ?? "judge said skip" };
		}

		const updating = verdict.action === "update";
		const target = existing.find((skill) => skill.name === verdict.name);
		const approved = await host.confirm(
			updating ? `Update skill "${verdict.name}"?` : `Create skill "${verdict.name}"?`,
			[
				verdict.reason ?? "",
				"",
				updating && target ? `Existing: ${target.path}` : `Location: ${host.skillsDir}/${verdict.name}/SKILL.md`,
				"The agent drafts it with writing-great-skills; you review and edit it before it is saved.",
				"No = never suggest this name again in this project.",
			].join("\n"),
		);
		if (generation !== this.generation) return { kind: "skipped", reason: "the user moved on" };

		if (!approved) {
			if (!isDeclined(state, verdict.name)) host.writeState({ ...state, declined: [...state.declined, verdict.name] });
			return { kind: "declined", name: verdict.name };
		}

		const existingContent = target ? host.readSkill(target.path) : undefined;
		this.pending = { name: verdict.name, action: updating ? "update" : "create", digest, criticRound: 0, problems: [], existing, existingContent, invocationRevised: false };
		host.sendBrief(
			authoringBrief({
				verdict: { ...verdict, name: verdict.name },
				reference,
				skillsDir: host.skillsDir,
				digest,
				...(existingContent === undefined ? {} : { existingContent }),
			}),
		);
		return { kind: "briefed", name: verdict.name, action: this.pending.action };
	}

	/**
	 * The propose_skill tool: validate, let the user edit, save. Returns the text
	 * the agent sees as the tool result.
	 */
	async onProposal(proposal: Proposal): Promise<{ ok: boolean; message: string }> {
		const host = this.host;
		const pending = this.pending;
		if (!pending) {
			return { ok: false, message: "No skill was requested. Only call propose_skill after an [auto-skill] brief." };
		}
		if (proposal.name !== pending.name) {
			return { ok: false, message: `The requested skill is "${pending.name}", not "${proposal.name}". Propose it under that name.` };
		}
		const parsed = parseFrontmatter(proposal.content);
		const previousBody = pending.action === "update" && pending.existingContent ? parseFrontmatter(pending.existingContent).body.length : 0;
		const minimum = previousBody ? Math.min(800, previousBody * 0.6) : 800;
		const defects: string[] = [];
		if (!parsed.hasFrontmatter || !parsed.fields.name || !parsed.fields.description) defects.push("Include frontmatter with name and description.");
		if (parsed.body.trim().length < minimum) defects.push(`Expand the body to at least ${Math.ceil(minimum)} characters.`);
		if (!hasStepCriterion(parsed.body)) defects.push("Include at least one step with a Done when criterion (its own line or a list item, e.g. `Done when <command> exits 0`).");
		if (defects.length) return { ok: false, message: criticFeedback(defects.map((fix) => ({ test: "structure", quote: "draft", fix }))) };
		const check = validateSkill(proposal.name, proposal.content);
		if (!check.ok) {
			return { ok: false, message: `The draft is not valid yet:\n- ${check.problems.join("\n- ")}\nFix these and call propose_skill again.` };
		}
		if (!host.hasUI) {
			this.pending = undefined;
			return { ok: false, message: "No interactive UI to review the draft; nothing was saved." };
		}

		// ---- Critic loop: check the draft against the writing standard before the editor opens ----
		// Fail-open by design: a critic failure logs (onCriticError) and proceeds to the editor.
		const cfg = host.criticConfig?.() ?? DEFAULT_CRITIC;
		let problems = pending.problems;
		let criticFailed = false;
		let criticVerified = cfg.rounds === 0;
		const advisories: string[] = [];
		const unverified = (diagnostic: string, summary: string) => {
			host.onCriticError?.(diagnostic);
			advisories.push(summary);
		};
		if (host.critic && cfg.enabled && pending.criticRound < cfg.rounds) {
			// Round-1 findings are stale once a new critique round starts; a crash in a
			// later round must not leave old findings blocking an already-fixed draft.
			problems = [];
			pending.problems = [];
			const scopeDir = commonDir(pending.digest.changedFiles) || host.projectRoot;
			while (pending.criticRound < cfg.rounds) {
				pending.criticRound++;
				let reply: string;
				try {
					reply = await host.critic(criticPrompt(proposal.content, proposal.name, scopeDir));
				} catch (error) {
					unverified(error instanceof Error ? error.message : String(error), "Writing-standard check failed; draft unverified.");
					criticFailed = true;
					break;
				}
				const parsedReply = parseCriticReply(reply, proposal.content);
				problems = parsedReply;
				criticVerified = Object.values(parsedReply.verdicts).every((pass) => pass === true);
				if (problems.length === 0) {
					if (!criticVerified) unverified("critic verdicts incomplete or failed without a finding; draft unverified", "Writing-standard verdicts incomplete or invalid; draft unverified.");
					break;
				}
				pending.problems = problems;
				if (pending.criticRound < cfg.rounds) {
					// Send the agent back to fix the draft; the round count stays in `pending`.
					return { ok: false, message: criticFeedback(problems) };
				}
			}
		}
		if (host.critic && cfg.enabled && !criticFailed && criticVerified && problems.length === 0 && !pending.invocationRevised) {
			const prompts = (pending.digest.userPrompts ?? []).slice(0, 5);
			if (prompts.length === 0) unverified("invocation check skipped: no user prompts", "Invocation check skipped: no recorded user prompts.");
			else {
				try {
					const reply = await host.critic(invocationPrompt(pending.existing, proposal.name, parsed.fields.description ?? "", prompts));
					const lost = parseInvocationReply(reply, proposal.name, prompts.length, [...pending.existing.map((skill) => skill.name), proposal.name]);
					if (lost === null) unverified("invocation check unverified: invalid reply", "Invocation check unverified: invalid reply.");
					else if (lost.length === prompts.length) {
						// Chosen for none of the real prompts: one extra revision round with the prompts quoted.
						pending.invocationRevised = true;
						const issue = { test: "invocation", quote: `chosen for none of the ${prompts.length} recorded prompts`, fix: `Revise the description and steps so the skill is chosen for these requests when supported:\n${prompts.map((p, i) => `${i + 1}: ${p}`).join("\n")}` };
						return { ok: false, message: criticFeedback([issue]) };
					} else if (lost.length) {
						// Chosen for some prompts only: informational, no revision.
						unverified(`invocation check advisory: chosen for ${prompts.length - lost.length} of ${prompts.length} seen prompts (not chosen for prompt numbers ${lost.join(", ")})`, `Invocation check: chosen for ${prompts.length - lost.length} of ${prompts.length} recorded prompts.`);
					}
				} catch (error) { unverified(error instanceof Error ? error.message : String(error), "Invocation check failed or was skipped; selection unverified."); }
			}
		}
		if (cfg.enabled && cfg.rounds > 0 && pending.invocationRevised) unverified("invocation check advisory: revised draft was not rechecked", "Invocation check: revised draft was not rechecked.");
		if (advisories.length) host.notify(`auto-skill: review advisory:\n${advisories.map((item) => `- ${item}`).join("\n")}`, "warning");
		if (problems.length > 0) {
			// Round cap exhausted with findings: the user decides, so show the list while editing.
			host.notify(`auto-skill: the draft failed the writing standard checks (saved anyway after your review):\n${renderProblems(problems).join("\n")}`, "warning");
		}

		const edited = await host.edit(`Review skill "${proposal.name}" — save to keep, cancel to discard`, proposal.content);
		if (edited === undefined || edited.trim().length === 0) {
			this.pending = undefined;
			host.notify(`auto-skill: "${proposal.name}" discarded.`, "info");
			return { ok: true, message: "The user discarded the draft. Nothing was saved. Do not propose it again; just acknowledge briefly." };
		}

		const final = validateSkill(proposal.name, edited);
		if (!final.ok) {
			this.pending = undefined;
			host.notify(`auto-skill: the edited "${proposal.name}" is not a valid skill (${final.problems.join("; ")}). Nothing saved.`, "warning");
			return { ok: true, message: `The user's edit made the skill invalid (${final.problems.join("; ")}); nothing was saved. Acknowledge briefly.` };
		}

		if (edited !== proposal.content) {
			host.logProposalEdit?.({
				ts: Date.now(),
				project: host.projectRoot,
				kind: "proposal",
				name: proposal.name,
				path: `${host.skillsDir}/${proposal.name}/SKILL.md`,
				proposalChars: proposal.content.length,
				savedChars: edited.length,
				edited: true,
				diff: sanitizeDiff(unifiedDiff(proposal.content, edited)),
			});
		}

		const path = host.saveSkill(proposal.name, edited);
		this.pending = undefined;
		// The "saved, run /reload" block is shown after the agent's recap (see takeSaved), not now.
		this.saved = { action: pending.action, name: proposal.name, path };
		return {
			ok: true,
			message: wrapUpMessage({
				action: pending.action,
				name: proposal.name,
				path,
				edited: edited !== proposal.content,
				digest: pending.digest,
				...(problems.length > 0 ? { criticProblems: problems } : {}),
			}),
		};
	}

	/** The skill saved by the run that just ended, once; undefined when nothing was saved. */
	takeSaved(): SavedSkill | undefined {
		const saved = this.saved;
		this.saved = undefined;
		return saved;
	}

	/** The run that was meant to write the skill ended without a proposal. */
	onWritingRunEnded(): void {
		if (!this.pending) return;
		this.host.notify(`auto-skill: the agent did not propose "${this.pending.name}"; nothing was saved.`, "warning");
		this.pending = undefined;
	}

	cancelPending(): void {
		this.pending = undefined;
		this.saved = undefined;
	}
}
