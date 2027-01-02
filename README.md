# auto-skill

Turns a finished task into a project skill: judge → confirm → brief → `propose_skill` → editor → save.
This MIT-licensed fork of [@fahrizkyputra/pi-auto-skill v0.3.1](https://github.com/fahrizkyputra/pi-auto-skill) adds configurable judge routing, an evidence gate, and draft review before the editor opens. See [LICENSE](LICENSE) for the upstream copyright notice.

## Install in Pi

```sh
pi install git:github.com/Good1Cheese/pi-auto-skill
```

Use Pi 1.12 or newer for tool prompt guidelines. Pi supplies the runtime peer dependencies. The extension requires the separate `writing-great-skills` reference at `$PI_CODING_AGENT_DIR/skills/writing-great-skills/SKILL.md` (by default under `~/.pi/agent`); `/auto-skill status` checks it. When overwriting a skill, the previous `SKILL.md` goes to `trash` when available and otherwise moves to a backup. Moving from a manual or upstream installation? Disable the old copy and start a fresh Pi process; the duplicate-instance guard will not hand over during a reload. Your existing settings, project state, and skills are independent of the installation path.

The quota display is a separate extension: [pi-quota-ui](https://github.com/Good1Cheese/pi-quota-ui).

## What changed vs upstream

- New `src/judge-route.ts`: pure config reading + route resolution + a failover driver.
- `index.ts` `host.judge` now: reads the config fresh on every judge call → resolves a model chain → tries entries in order via `modelRegistry.streamSimple(model, ctx, { reasoning } | undefined).result()`.
  - A provider error is a **failed attempt**, not a reply: an AssistantMessage that resolves with `stopReason: "error" | "aborted"` or a non-empty `errorMessage` is treated like a thrown error (`errorKind` records which), and the chain continues to the next entry.
  - When no model is configured (or the chain resolves empty) the session's active model is used directly.
  - When a **non-empty chain is exhausted**, the code falls back to the active model with a warning notification listing the failed models — matching the README behaviour. Set `"judge": { "fallback": false }` to disable that: judging is then skipped with a warning instead.
- Judge failures are never silent: on the automatic path a warning notification is shown (`auto-skill: judge failed — …`).
- Invalid configs degrade gracefully: a config file that is unparseable, not an object, or **schema-invalid** (wrong types) notifies once and is resolved against an **empty** config — never routed with half-valid values. `/auto-skill status` shows the effective config actually used.
- The debug log applies best-effort redaction only — treat the log as sensitive anyway: raw exception text is replaced by an `errorKind` (stopReason or error name) plus a first-line excerpt truncated to 160 chars with key/token-shaped strings and secret-like key=value pairs redacted (`sk-…`, `Bearer …`, long base64/hex runs, and `password=…` / `"apiKey": …` forms for secret-like keys such as password, token, api key, authorization, cookie, session); `reason` and `notes` are sanitized the same way (first line, 200 chars, redacted); `replyHead` (200 chars) is recorded only when the verdict could not be parsed or the action is not `create`/`skip`. The file is `chmod 0600` on **every** write, not only on create.
- `/auto-skill status` prints the config source + paths, the per-provider route picked for this session's model, the chain resolved for the **active** config, accurate thinking info (`thinking <level> applied`, `thinking <effective> applied (requested <req> clamped)`, or nothing when none was requested), the minimum bar, and resolution notes. The route is taken from the **last judge call in this session** (`last judge call (this session): …`); before the judge has run it says `judge has not run in this session`.
- Duplicate-instance guard: the factory claims a process-wide slot (`globalThis[Symbol.for("pi-auto-skill.instance")]`, holding the holder's module path). A second copy loaded into the same pi process (e.g. npm + local) notifies once — `auto-skill: another copy (<path> already owns propose_skill; this copy (<path>) stays idle` — and registers no handlers or tools, so exactly one copy judges and owns `propose_skill`.
- `src/controller.ts` differs minimally: an optional `host.onJudgeVerdict` hook (feeds the debug log), an optional `host.bar` hook (minimum bar below), and the judge-failure warning above. `src/prompts.ts` keeps the upstream shape; the judge criteria now require a **proven repeat** (the procedure was already done the same way in this project, or the user explicitly says it repeats — "every time" / "again" / "each sprint" / "как в прошлый раз") **and** at least 3 redoable steps; one-off config edits, one-time setup, research answers and "will be useful later" guesses are skipped.
- `src/project-state.ts` is an unchanged upstream copy; `src/skill-files.ts` started as one but
  gained `skillReadName()` (the `<skillsDir>/<name>/SKILL.md` matcher for the read counter).

## Config format

User-level: `$PI_CODING_AGENT_DIR/auto-skill.json` (default `~/.pi/agent/auto-skill.json`).
Project-level override: `<projectRoot>/.pi/auto-skill.config.json`, deep-merged over the user file (do **not** reuse `<repo>/.pi/auto-skill.json` — that is the extension's state file). Files are re-read on every judge call, so edits apply without a restart. Missing files are fine; an invalid (unparseable / non-object / schema-invalid) file notifies once per session and falls back to upstream behaviour.

```json
{
  "judge": { "model": "glm-5.3-flash", "thinking": "low", "fallback": true },
  "bar": { "minToolCalls": 5, "ignoreTools": [] },
  "debug": true
}
```

- `judge.model`: `"provider/model-id"`, a bare `"model-id"`, or an array of those (tried in order). Missing `judge.model` → upstream behaviour (the session's active model, no thinking option).
- `judge.thinking`: one of `off | minimal | low | medium | high | xhigh | max`. Applied only to models whose pi-ai `Model.reasoning` is `true`; unsupported levels are clamped the way pi-ai clamps them (status says `thinking <effective> applied (requested <req> clamped)`).
- `judge.fallback` (default `true`): when the whole chain fails, fall back to the session's active model with a warning. `false` → skip judging with a warning instead.
- `bar` (optional, top-level): the minimum activity a turn must show before the judge runs at all — `{ "minToolCalls": 5, "ignoreTools": [] }`. `minToolCalls` must be an integer ≥ 1; `ignoreTools` an array of non-empty strings. Tool calls whose name **starts with** any `ignoreTools` entry (prefix match, case-sensitive) do not count. Judging is skipped only when the count is below `minToolCalls` **and** no files were changed. Wrong types are entry-ignored with a warning shown in `/auto-skill status` (`bar: ≥N tool calls (ignoring: a, b) or ≥1 changed file`). Defaults reproduce the old behaviour (5, no ignores).
- `debug`: `true` → one sanitized JSON line per judge call in `$PI_CODING_AGENT_DIR/auto-skill.log` (mode 0600 on every write): `{ts, project, route, source, routeSource, attempts: [{model, via, reasoning?, thinkingApplied?, requestedThinking?, ok, ms, errorKind?, error?}], verdict: {action, name?, reason?}, replyHead?}`. `via` is `"streamSimple"` (chain entries) or `"complete"` (active-model fallback).

### Judge model per provider

`judge.byProvider` routes a turn by the **base provider of the session's active model** (numbered account aliases like `openai-codex-account-2` resolve to their base `openai-codex`; matching is case-sensitive exact):

```json
{
  "judge": {
    "model": "zai/glm-5.3-flash",
    "thinking": "low",
    "byProvider": {
      "openai-codex": { "model": ["openai-codex/gpt-6.1-terra"], "thinking": "high" },
      "zai": "zai/glm-5.3-flash"
    }
  }
}
```

- A value is a shorthand (`"provider/model"` string or an array chain) or an object `{ "model": …, "thinking": …, "fallback": … }` whose missing fields inherit the top-level `judge` values.
- Resolution for a turn: `byProvider[<base provider>]` → top-level `judge.model` → the session's active model.
- byProvider type problems are entry-level: a bad entry is ignored with a warning in `/auto-skill status`; the rest of the config keeps working. The debug record's `routeSource` shows which rule fired (`user:byProvider:<key>`, `project:byProvider:<key>`, `user`, `project`, `active`).

## Resolution rules

`resolveJudgeRoute(config.judge, registryView, activeModel)`:

- `"provider/model"` → that exact pair. If `registry.find` misses it, a note `not in registry` is added and the pair is kept only if `getAvailable()` has it; otherwise it is dropped.
- Bare `model-id` → candidates are **all** `getAvailable()` models with that id, ordered: (1) the active model's provider first, (2) base providers before pi-multi-account numbered aliases (`*-account-<n>` whose base is also a candidate), (3) registry order otherwise. Every candidate becomes a chain entry (primary first, siblings as failover).
- A chain that ends empty → source `none` → fallback to the active model, with a note.

`judgeWithRoute` never calls `pi.setModel`; it tries each entry with `streamSimple(model, {messages}, {reasoning} | undefined).result()`, records `provider/model: <error>` per failure (provider-error replies included), and on total failure either falls back to the active model (default, with a warning listing the failed models) or throws the joined attempts (`judge.fallback: false`).

## Digest signals (round 2)

The digest sent to the judge carries hard evidence, rendered in a `## Signals` section:

- `errors` — tool results with `isError` (step label + first result line, sanitized, ≤160 chars, max 10). `recovered` means an identical bash command or same-tool file path was retried after failure and returned without `isError`. It is not proof of task-level success; other recovery strategies are missed, and tool-result handlers may have transformed the result.
- `corrections` — user messages that arrived **while the task was running** (≤300 chars each, max 5). Such a message is a correction of the CURRENT task, not a new task: the digest is only reset when the previous run has settled.
- `verification` — the last ≤3 test / check / lint / build-style tool calls with their outcome.
- `recurrence` — earlier user requests in this session sharing ≥3 significant words with the current request (count + ≤2 excerpts).
- `hint` — see `skill_hint` below.

The judge must answer `create`/`update` with a `signal` naming the hard evidence it relied on (`hint`, `recovered-errors`, `correction`, `recurrence`, `request`). `parseVerdict` rejects unknown or unsupported signals against the digest. Request evidence uses a deliberately narrow English/Russian phrase match, including “teach this procedure for future runs” and “научи этой процедуре для будущих запусков”. A recognized negation anywhere in the request rejects the request signal conservatively; other wording or negation may be missed, and context is not understood. Reusability and the three-step criterion remain model judgments, not deterministic proofs.

## `skill_hint` (in-flow hint)

Tool `skill_hint { reason }`, registered next to `propose_skill` (not for subagents). The agent calls it **once**, right when it realizes the task is a reusable procedure: it found the working path after errors or dead ends, the user corrected its approach, or the procedure recurs. A one-line guideline is injected into the system prompt via the tool's `promptGuidelines` (pi ≥ 1.12). Subagent detection: a process is a subagent only when `PI_AUTO_SKILL_PARENT` names its **direct OS parent** — the flag leaks into everything a subagent's tools start, and a pi-web launched from a subagent's shell must keep `skill_hint` (`src/subagent-flag.ts`).

- The hint is a hard signal for the judge and **bypasses the minimum bar** (like `force`), but the task is still judged and the proposal still confirmed — nothing is written without the user.
- `/auto-skill status` shows `hint: …` for the current task; the hint is reset together with the digest.

## Minimum bar

```json
{ "bar": { "minToolCalls": 30, "ignoreTools": ["subagent_wait", "ask_user"] } }
```

A task is judged only when it made at least `minToolCalls` tool calls (default 5, upstream constant) **or** changed at least one file. `ignoreTools` are tool-name prefixes not counted (watchdog-style waiting calls). Both live in the same user/project config files as `judge` and are re-read on every turn.

## Tests

```sh
npm test
```

Run the above from the checkout with Node 22.18+ (or newer). Optional live-model scripts require `pi` on `PATH` and working model credentials. `scripts/author-e2e.ts` also requires the writing reference, `bash`, `find`, `sort`, `sha256sum`, and an explicit `--watch-dir` pointing to the project being measured. Its outputs and replay digests may contain sensitive task data; keep them out of Git.

## The writing standard as code (round 3)

`STANDARD_TESTS` (`src/prompts.ts`) is the single source of the writing-standard tests —
`description`, `inputs`, `steps`, `coverage`, `checkable`, `procedure`, `colocation`, `leading-words`, `positive`, `noop`.
Both the authoring brief (what the agent writes against) and the critic prompt (what the judge
checks) are generated from it, so they can never drift apart. The brief also carries: named
inputs declared once (`<port>` placeholders elsewhere, stable facts without placeholders),
"write the next run, not the history", actor + observable criterion per step, one trigger per
situation, the description template `"<verb> <object> (<scope>) — use when …; avoid when …"`
(capped at 400 characters; the validator still allows 1024), and a mandatory avoid-when list.
A scope hint line is added when the task changed files: `Scope: the task touched files under
<common-dir>; name that scope in the first clause of the description.`

The judge prompt requires a hard signal as well as proven repetition and at least three redoable steps; a signal alone does not default to create or update.

## The draft critic

Before the first critic call, the controller checks frontmatter, body length (800 characters or 60% of the previous body for updates), and a Done when criterion; invalid drafts must be revised before editing. After a clean critique (or immediately, when critic rounds are set to 0), one judge call compares the project skill catalog against up to five previously seen task prompts. This is a project-only proxy, not a runtime selection test or an independent negative test. If the proposed skill is chosen for none, one extra revision is requested without a recheck; partial results and the missing recheck are advisory and logged. Empty prompts, ambiguous or oversized catalogs, malformed replies, and judge failures leave the check unverified and fail open to user review.

`src/critic.ts` runs the draft past the judge route (thinking low) before the editor opens:
`criticPrompt()` asks for STRICT JSON with a per-test verdict list and `"problems":[{"test","quote","fix"}]`; a finding counts
only when its `quote` is an exact substring of the draft, at most 8 findings (one per test).
Up to `critic.rounds` critique→fix rounds: findings are returned to the agent as the
`propose_skill` result ("The draft fails these tests of the writing standard: … Fix these and
call propose_skill again."); once the rounds are spent, the draft goes to the editor anyway and
the remaining findings are shown to the user (warning notify) and echoed to the agent in the
wrap-up message. Critic failures are fail-open (debug-logged as `kind:"critic_error"`, editor
opens regardless).

Config (validated in `validateConfigSchema`, shown in `/auto-skill status`):

```json
{ "critic": { "enabled": true, "rounds": 2 } }
```

`rounds` accepts integers 0–3 (default 2). An invalid value does NOT block judging: the whole
config fails schema validation and the extension falls back to its defaults (the judge route
falls back to the active model; the user is notified), so the critic keeps running.

Known limitation: the inputs test can miss a placeholder used for a STABLE fact (e.g. naming a
script `apply-desktop-<unit>.sh` when the unit name never changes — only genuinely per-run
values like ports deserve `<port>` placeholders). The reverse rule is in the prompt ("a value
that is the same on every run is a stable fact — write it literally"), but the model still
prefers the per-run-value violation when both defects sit under `inputs`, and `parseCriticReply`
keeps one finding per test. Measured with `scripts/critic-report.ts` (see below); a per-test
cap of 2 (`MAX_FINDINGS_PER_TEST`) was tried and made false positives worse.

### Critic measurement report

`scripts/critic-report.ts` runs the real critic prompt (through the extension's own
`criticPrompt` + `parseCriticReply`) against fixture drafts in `test/fixtures/drafts/` via
`pi -p` and scores the findings against the sidecar `*.expected.json` files (per-entry hints,
bait substrings that must not be quoted, optional `"flaky": true` entries that are reported
but do not fail):

```sh
node --experimental-strip-types scripts/critic-report.ts                 # current prompt, all fixtures
node --experimental-strip-types scripts/critic-report.ts --repeat 5      # 5 runs per fixture
node --experimental-strip-types scripts/critic-report.ts --check --repeat 2
```

`--check` exits non-zero on a regression: a cell error, a quoted bait in any repeat, or a
non-flaky expectation with zero hits across all repeats. It needs network + a live model —
it is a repeatable REPORT, not a test-suite gate. The default report model is `zai/glm-5.3-flash`; results land under `autoskill-critic2-results/` in your OS temporary directory.

## Proposal-edit diff and skill-read counter

When the user edits a draft in the editor, a line-based unified diff (own LCS, no deps; inputs
≤400 lines, output ≤8 KB, redacted per line) is appended to the debug log as
`kind:"proposal"`: `{ ts, project, kind, name, path, proposalChars, savedChars, edited, diff }`.

Reads of `<skillsDir>/<name>/SKILL.md` by the `read` tool are appended as `kind:"skill_read"`
(no decay). `/auto-skill status` lists `"<name>: reads: <n>"` per skill from the log. The judge
debug record now also keeps the verdict's `signal`.
