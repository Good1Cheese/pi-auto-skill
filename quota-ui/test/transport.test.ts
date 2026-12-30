import test from "node:test";
import assert from "node:assert/strict";

import {
	buildCurlRequest,
	classifyFetchError,
	displayProxy,
	parseCurlMeta,
	proxyFromEnv,
	QuotaBlockedError,
	selectTransport,
} from "../src/fetchers.ts";

const SECRET = "sk-test-0123456789abcdef0123456789abcdef";

test("displayProxy shows host:port only, no scheme or credentials", () => {
	assert.equal(displayProxy("http://127.0.0.1:2080"), "127.0.0.1:2080");
	assert.equal(displayProxy("https://user:pass@proxy.lan:3128"), "proxy.lan:3128");
	assert.equal(displayProxy("socks5h://10.0.0.1"), "10.0.0.1");
	assert.equal(displayProxy("proxy.lan:3128"), "proxy.lan:3128");
});

test("proxyFromEnv picks the first configured proxy, host:port", () => {
	assert.equal(proxyFromEnv({ HTTPS_PROXY: "http://127.0.0.1:2080" }), "127.0.0.1:2080");
	assert.equal(proxyFromEnv({ https_proxy: "http://127.0.0.1:2080" }), "127.0.0.1:2080");
	assert.equal(proxyFromEnv({ ALL_PROXY: "http://all.lan:1" }), "all.lan:1");
	assert.equal(proxyFromEnv({}), undefined);
	// Userinfo must never leak into the display string.
	assert.doesNotMatch(proxyFromEnv({ HTTPS_PROXY: "http://user:secret@h:1" }) ?? "", /secret/);
});

test("selectTransport: auto uses curl only when a proxy env var is set", () => {
	assert.equal(selectTransport("auto", { HTTPS_PROXY: "http://h:1" }), "curl");
	assert.equal(selectTransport("auto", {}), "fetch");
	assert.equal(selectTransport("fetch", { HTTPS_PROXY: "http://h:1" }), "fetch");
	assert.equal(selectTransport("curl", {}), "curl");
});

test("buildCurlRequest: secrets live only in the stdin config, never in argv", () => {
	const headers = {
		Authorization: `Bearer ${SECRET}`,
		"ChatGPT-Account-Id": "acct-123",
		Accept: "application/json",
	};
	const { args, input } = buildCurlRequest("https://chatgpt.com/backend-api/wham/usage", headers, 10_000);
	const joined = args.join(" ");
	assert.doesNotMatch(joined, new RegExp(SECRET));
	assert.doesNotMatch(joined, /acct-123/);
	assert.ok(joined.includes("-K"));
	assert.ok(args.includes("-"));
	assert.ok(args.includes("-sS"));
	// write-out meta marker is argv-safe (no secrets)
	assert.ok(joined.includes("%{http_code}"));
	// config carries url + headers + timeout
	assert.ok(input.includes("url = \"https://chatgpt.com/backend-api/wham/usage\""));
	assert.ok(input.includes(`header = "Authorization: Bearer ${SECRET}"`));
	assert.ok(input.includes("header = \"ChatGPT-Account-Id: acct-123\""));
	assert.ok(input.includes("max-time = 10"));
});

test("parseCurlMeta splits body from the write-out meta line", () => {
	const parsed = parseCurlMeta('{"ok":true}\n200\tapplication/json');
	assert.equal(parsed.status, 200);
	assert.equal(parsed.contentType, "application/json");
	assert.equal(parsed.body, '{"ok":true}');
	const html = parseCurlMeta("<html>blocked</html>\n403\ttext/html");
	assert.equal(html.status, 403);
	assert.equal(html.contentType, "text/html");
});

test("parseCurlMeta: missing meta line is a network error, not a parse lie", () => {
	assert.throws(() => parseCurlMeta(""), (error: unknown) => error instanceof Error && error.message === "network");
	assert.throws(
		() => parseCurlMeta("garbage without meta"),
		(error: unknown) => error instanceof Error && error.message === "network",
	);
});

test("QuotaBlockedError classifies as blocked (Cloudflare challenge)", () => {
	assert.equal(classifyFetchError(new QuotaBlockedError(403)), "blocked");
	assert.equal(classifyFetchError(new QuotaBlockedError(429)), "blocked");
});
