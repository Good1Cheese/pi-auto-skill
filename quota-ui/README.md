# quota-ui

Companion extension to [pi-multi-account](https://github.com/earendil-works/pi-multi-account):
one compact status line showing the quota windows of **all** included accounts,
not just the active one, with full details behind `/quota`. pi 1.12.0. No
Cursor support.

## What you get

- **Status line only** (key `quota`) — extreme minimalism, one segment per
  account: `<short> <left5h>% <reset>`, joined by ` | `. Example:
  `Codex 53% 3h48m | A2 30% 3h57m | GLM 53% 3h44m`
  - numbers are percent **LEFT** (remaining = 100 − used; smaller = worse);
  - coloring is by the same remaining percent: warn ≤30, crit ≤10;
  - no `5h` prefix (the weekly window would say `7d` explicitly);
  - the weekly window appears ONLY when it actually matters:
    7d remaining ≤ `weekly.showBelowPercent` (default 25, `0` = never) —
    then a ` 7d 15%` suffix (percent left) is appended after the reset time;
  - short labels: `openai-codex` → `Codex`, `openai-codex-account-2` → `A2`,
    `zai` → `GLM`; override per provider via the `labels` config;
  - a stale line gets a ` · 3m ago` suffix once data is ≥90s old;
  - a Cloudflare-blocked account shows dim `net`, other failures `n/a (kind)`.
- **`/quota`** command: the ONLY place with the full table — account names,
  `5h left | 7d left | reset in | state | updated` columns, the fetch age, and
  transport provenance (`transport curl · proxy 127.0.0.1:2080`). Plain text
  via a notification.
- **`/quota refresh`**: force an immediate fetch of every included account.
- **No widget**: the extension never registers a widget panel (a stale one
  from an older version is cleared on session start).
- **Snapshot persistence** at `~/.pi/agent/quota-ui.snapshot.json` (mode 0600,
  no secrets — percentages, labels, timestamps, shortened account): a fresh session renders
  immediately from the last snapshot and shows how old it is.
- **GLM 5h-limit watchdog** (best effort): when a zai (GLM) assistant message
  fails with a 429 limit error (bigmodel/z.ai code 1308 or quota wording),
  the GLM cell turns to spent (red, `spent` in `/quota`) until the next successful GLM message or the
  next live fetch that proves otherwise. If `reset_at` / `retry_after` is
  present in the error body, the reset countdown is shown.

pi-multi-account is NOT forked and NOT modified: it keeps `showUsage: true`
(its rotation cooldown logic depends on its own usage snapshot) and keeps its
`multi-account-quota` status line for the active account. quota-ui uses
different status keys, so the two coexist.

### Why pi-multi-account's usage numbers go stale (documented, not patched)

pi-multi-account's usage fetch (`usage.ts:1340` in the npm package) uses
Node's native `fetch` with no proxy handling. On networks where Cloudflare
answers direct chatgpt.com requests with 403 HTML, its limits cannot refresh
there either — same root cause as below, one layer up. Not patched (npm
package, monolith); this extension is the workaround.

## Codex 403 через Cloudflare — нужен прокси; fetch его не видит

On some networks Cloudflare fronts `chatgpt.com/backend-api/wham/usage` and
answers **403 text/html to ANY direct request** (any headers, any UA). The
same request through `HTTPS_PROXY` returns 200 application/json. Node's
native `fetch` ignores `HTTPS_PROXY`/`https_proxy`/`ALL_PROXY` env vars
unless a proxy dispatcher is installed — pi itself installs one
(undici `EnvHttpProxyAgent`), so inside pi plain fetch is proxy-aware, but
bare node is not.

quota-ui therefore selects a transport per config `transport` (default
`auto`):

- `auto` → **curl** (spawned WITHOUT shell) when a proxy env var is set,
  else native fetch;
- `curl` / `fetch` → force one.

The curl invocation passes the URL, all headers (Authorization,
ChatGPT-Account-Id, Accept, browser UA) and the timeout through a
`curl -K -` **stdin config** — secrets never appear in argv (visible in
`ps`). curl reads the proxy from the environment itself; proxy settings are
not duplicated in the config. If curl is missing, it falls back to native
fetch. `/quota` shows what was actually used (`transport curl · proxy
host:port`, credentials never displayed).

A 403/429 with a `text/html` body from chatgpt.com classifies as `blocked`
(a network condition), shown as dim `net` in the status line — distinct from
`auth` (401/403 JSON).

## Data sources (verified live, same endpoints as pi-multi-account)

- **Codex** (`openai-codex`, `openai-codex-account-N`):
  `GET https://chatgpt.com/backend-api/wham/usage` with
  `Authorization: Bearer <access>` and `ChatGPT-Account-Id: <accountId>`.
  OAuth credentials come from `auth.json` when the entry is `type: "oauth"`,
  otherwise from pi-multi-account's sidecar
  `~/.pi/agent/pi-multi-account-proxy-oauth.json` (same provider id) while its
  child proxy holds the real blob. `primary_window` (18000s) → "5h",
  `secondary_window` (604800s) → "7d"; `used_percent` fields are percent USED.
- **GLM coding plan** (`zai`): `GET https://api.z.ai/api/monitor/usage/quota/limit`
  with `Authorization: <raw key>` (no Bearer prefix). The CN plan variant
  (`zai-coding-cn`) uses `https://open.bigmodel.cn/api/monitor/usage/quota/limit`.
  `limits[]` entries with `unit 3 × number 5` → "5h", `unit 6 × number 1` → "7d";
  `percentage` fields are percent USED.

Only the stored tokens/keys are reused — they are never logged, never written
to the snapshot, and never printed in errors.

## Config: `~/.pi/agent/quota-ui.json`

Read fresh before every render — edits apply on the next refresh cycle without
`/reload`. Invalid fields silently fall back to the defaults below
(a malformed file logs a one-line warning and falls back wholesale).

```json
{
	"refreshMs": 120000,
	"include": ["openai-codex*", "zai"],
	"thresholds": { "warn": 30, "crit": 10 },
	"colors": { "ok": "green", "warn": "yellow", "crit": "red" },
	"hideStatuses": ["pi-lspconfig"],
	"transport": "auto",
	"weekly": { "showBelowPercent": 25 },
	"labels": {}
}
```

| Key | Meaning |
| --- | --- |
| `refreshMs` | Fetch interval (15000–3600000). First fetch happens on `session_start`; the timer is `.unref()`ed so it never keeps the process alive. |
| `include` | `auth.json` provider ids to show. `*` suffix globs (`openai-codex*` matches `openai-codex` and `openai-codex-account-2`). |
| `thresholds.warn` / `crit` | Percent LEFT at/below which a segment turns warn/crit colors (uses `<=`, matching pi-multi-account). Status line colors by the 5h window; the `/quota` state column by the worst window. |
| `colors` | ANSI 256 spec per state: color name (`green`…), or a 0–255 number. |
| `hideStatuses` | Status keys to clear (best effort) on start and after each refresh. |
| `transport` | `auto` (curl when a proxy env var is set, else fetch), `curl`, or `fetch`. |
| `weekly.showBelowPercent` | Status line shows the 7d window only when 7d remaining ≤ this (default 25; `0` = never). |
| `labels` | Optional `{ "provider-id": "short name" }` overrides for status-line labels. |

## hideStatuses is best effort

pi-lspconfig (checked at its source, `~/.pi/agent/git/github.com/leejangthegreat/pi-lspconfig`)
offers no option to suppress its own status line, so quota-ui clears the keys
you list by calling `ctx.ui.setStatus(key, undefined)` on session start and
after each refresh. The owning extension may set its key again (e.g. on its
own lifecycle events); nothing we can do about that without patching it.

## Failure behavior

- Each account cell degrades to `n/a (errorKind)` — kinds: `no-credential`,
  `auth`, `blocked` (Cloudflare challenge page), `http-4xx/5xx`, `timeout`,
  `network`, `parse`. One account failing never blocks or throws for the
  others.
- Error text shown anywhere is first-line only, whitespace-collapsed,
  token-redacted (`sk-…`, `Bearer …`, long key-like runs) and capped at 160
  chars. Set `QUOTA_UI_DEBUG=1` to mirror these sanitized lines to stderr.

## Layout

```
index.ts          pi extension factory (wiring only)
src/config.ts     config load + per-field validation
src/credentials.ts  auth.json/sidecar resolution, include globs
src/fetchers.ts   endpoint calls + curl/proxy transport + error classes
src/instance-guard.ts  duplicate-copy guard (auto-skill convention)
src/redact.ts     sanitizeLogText
src/render.ts     ANSI colors, minimal status line, /quota table
src/snapshot.ts   0600 snapshot load/save (atomic rename)
src/usage.ts      response parsing (Codex + zai) and formatting
src/zai-limit.ts  429 limit-error parser (best-effort GLM watchdog)
test/*.test.ts    node --test
```

## Tests

```
cd ~/.pi/agent/extensions/quota-ui && node --test
```
