/**
 * Thin fetch layer with a proxy-aware transport.
 *
 * Cloudflare fronts chatgpt.com/backend-api/wham/usage and answers 403
 * text/html to ANY direct request from some networks; the same request
 * through HTTPS_PROXY returns 200 application/json. Node's native fetch
 * ignores HTTPS_PROXY env unless a proxy dispatcher is installed (pi installs
 * undici EnvHttpProxyAgent at startup, so inside pi plain fetch is
 * proxy-aware) — but to be transport-correct everywhere we route through
 * curl when a proxy env var is set. curl reads the proxy from the
 * environment itself; secrets (tokens/keys) travel ONLY in the stdin config
 * (curl -K -), never in argv.
 */

import { spawn } from "node:child_process";
import type { Credential } from "./credentials.ts";
import { parseCodexUsageBody, parseZaiUsageBody, type UsageSnapshot } from "./usage.ts";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const ZAI_GLOBAL_USAGE_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const ZAI_CN_USAGE_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";

export class QuotaHttpError extends Error {
	status: number;
	constructor(status: number) {
		super(`HTTP ${status}`);
		this.status = status;
	}
}

/** Cloudflare-style challenge page (403/429 text/html) — not an auth failure. */
export class QuotaBlockedError extends Error {
	status: number;
	constructor(status: number) {
		super(`HTTP ${status} blocked (challenge page)`);
		this.status = status;
	}
}

export class QuotaNetworkError extends Error {}

/** curl binary missing → caller falls back to native fetch. */
class CurlUnavailableError extends Error {}

export type TransportSetting = "auto" | "curl" | "fetch";

const CURL_WRITE_OUT = "\n%{http_code}\t%{content_type}";

/** proxy: host:port only — never scheme or credentials. */
export function displayProxy(raw: string): string {
	try {
		const url = new URL(raw);
		// Scheme-less forms like "proxy.lan:3128" parse with an empty hostname.
		if (url.hostname) return `${url.hostname}${url.port ? `:${url.port}` : ""}`;
	} catch {
		// fall through to the plain-string branch
	}
	return raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").replace(/^[^/@]*@/, "");
}

/** The first configured proxy, displayed as host:port (no credentials). */
export function proxyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy;
	return raw ? displayProxy(raw) : undefined;
}

/**
 * "curl" when a proxy env var is present (auto), forced by the transport
 * setting; "fetch" when configured or when no proxy is needed. Inside pi the
 * native fetch is already proxy-aware, so auto picks curl only where it
 * actually matters.
 */
export function selectTransport(setting: TransportSetting, env: NodeJS.ProcessEnv = process.env): "curl" | "fetch" {
	if (setting === "curl") return "curl";
	if (setting === "fetch") return "fetch";
	return proxyFromEnv(env) !== undefined ? "curl" : "fetch";
}

function configValue(value: string): string {
	// A corrupted credential must not be able to inject extra config lines.
	const clean = value.replace(/[\r\n]/g, "");
	return `"${clean.replace(/([\\"])/g, "\\$1")}"`;
}

/**
 * curl invocation pieces. Args carry only non-secret flags; url, all headers
 * (Authorization, ChatGPT-Account-Id, ...) and timeouts go through the
 * `curl -K -` stdin config so tokens never appear in argv (visible in `ps`).
 */
export function buildCurlRequest(
	url: string,
	headers: Record<string, string>,
	timeoutMs: number,
): { args: string[]; input: string } {
	const args = ["-sS", "-K", "-", "-w", CURL_WRITE_OUT];
	const lines = [`url = ${configValue(url)}`];
	for (const [name, value] of Object.entries(headers)) {
		lines.push(`header = ${configValue(`${name}: ${value}`)}`);
	}
	lines.push(`max-time = ${Math.ceil(timeoutMs / 1000)}`);
	return { args, input: `${lines.join("\n")}\n` };
}

/** Parse `<body>\n<status>\t<content-type>` produced by CURL_WRITE_OUT. */
export function parseCurlMeta(stdout: string): { status: number; contentType: string; body: string } {
	const separator = stdout.lastIndexOf("\n");
	if (separator === -1) throw new QuotaNetworkError("network");
	const meta = /^(\d{3})\t([^\t\r\n]*)/.exec(stdout.slice(separator + 1));
	if (!meta) throw new QuotaNetworkError("network");
	return { status: Number(meta[1]), contentType: meta[2], body: stdout.slice(0, separator) };
}

async function curlJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
	const { args, input } = buildCurlRequest(url, headers, timeoutMs);
	return new Promise((resolve, reject) => {
		const child = spawn("curl", args, { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let settled = false;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs + 2000);
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		// -sS writes error text to stderr; we never surface it, but it must drain.
		child.stderr?.resume();
		child.on("error", (error: NodeJS.ErrnoException) => {
			finish(() =>
				reject(
					error.code === "ENOENT"
						? new CurlUnavailableError("curl not installed")
						: new QuotaNetworkError(timedOut ? "timeout" : "network"),
				),
			);
		});
		child.on("close", (code) => {
			finish(() => {
				if (timedOut || code === 28) return reject(new QuotaNetworkError("timeout"));
				if (code !== 0) return reject(new QuotaNetworkError("network"));
				try {
					const { status, contentType, body } = parseCurlMeta(stdout);
					throwForStatus(status, contentType);
					resolve(JSON.parse(body));
				} catch (error) {
					if (error instanceof SyntaxError) reject(new QuotaHttpError(-1));
					else reject(error);
				}
			});
		});
		child.stdin.on("error", () => {}); // EPIPE after curl exits early
		child.stdin.end(input);
	});
}

/** 403/429 with an HTML body = Cloudflare challenge → "blocked", not "auth". */
function throwForStatus(status: number, contentType: string | undefined): void {
	if (status >= 200 && status < 300) return;
	const html = (contentType ?? "").toLowerCase().includes("text/html");
	if (html && (status === 403 || status === 429)) throw new QuotaBlockedError(status);
	throw new QuotaHttpError(status);
}

async function fetchJsonNative(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
	let response: Response;
	try {
		response = await fetch(url, {
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError") {
			throw new QuotaNetworkError("timeout");
		}
		throw new QuotaNetworkError(error instanceof Error ? error.name : "network");
	}
	if (!response.ok) {
		throwForStatus(response.status, response.headers.get("content-type") ?? undefined);
	}
	try {
		return await response.json();
	} catch {
		throw new QuotaHttpError(-1); // body not JSON; surfaced as "parse" by classify
	}
}

export type TransportedFetch = { body: unknown; transport: "curl" | "fetch" };

/** curl transport when selected; falls back to native fetch if curl is absent. */
async function fetchJson(
	url: string,
	headers: Record<string, string>,
	timeoutMs: number,
	setting: TransportSetting,
): Promise<TransportedFetch> {
	const selected = selectTransport(setting);
	if (selected === "curl") {
		try {
			return { body: await curlJson(url, headers, timeoutMs), transport: "curl" };
		} catch (error) {
			if (!(error instanceof CurlUnavailableError)) throw error;
		}
	}
	return { body: await fetchJsonNative(url, headers, timeoutMs), transport: "fetch" };
}

export type TransportedSnapshot = { snapshot: UsageSnapshot; transport: "curl" | "fetch" };

export async function fetchCodexUsage(
	credential: Extract<Credential, { kind: "codex-oauth" }>,
	provider: string,
	timeoutMs = 10_000,
	setting: TransportSetting = "auto",
): Promise<TransportedSnapshot> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${credential.access}`,
		Accept: "application/json",
	};
	if (credential.accountId) headers["ChatGPT-Account-Id"] = credential.accountId;
	const { body, transport } = await fetchJson(CODEX_USAGE_URL, headers, timeoutMs, setting);
	return { snapshot: parseCodexUsageBody(body, provider, Date.now()), transport };
}

export async function fetchZaiUsage(
	credential: Extract<Credential, { kind: "zai-key" }>,
	provider: string,
	timeoutMs = 10_000,
	setting: TransportSetting = "auto",
): Promise<TransportedSnapshot> {
	const url = provider === "zai-coding-cn" ? ZAI_CN_USAGE_URL : ZAI_GLOBAL_USAGE_URL;
	// The coding-plan endpoints take the raw key, no Bearer prefix (mirrors
	// pi-multi-account usage.ts and verified live on api.z.ai).
	const { body, transport } = await fetchJson(
		url,
		{ Authorization: credential.key, Accept: "application/json" },
		timeoutMs,
		setting,
	);
	return { snapshot: parseZaiUsageBody(body, provider, Date.now()), transport };
}

/** Stable error kind for a caught failure — never includes raw error text. */
export function classifyFetchError(error: unknown): string {
	if (error instanceof Error && (error.message === "no-credential" || error.message === "unsupported-family")) {
		return error.message;
	}
	if (error instanceof QuotaBlockedError) return "blocked";
	if (error instanceof QuotaHttpError) {
		if (error.status === 401 || error.status === 403) return "auth";
		if (error.status === -1) return "parse";
		return `http-${error.status}`;
	}
	if (error instanceof QuotaNetworkError) {
		return error.message === "timeout" ? "timeout" : "network";
	}
	return "parse";
}
