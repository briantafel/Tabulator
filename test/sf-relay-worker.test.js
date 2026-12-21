/* The relay Worker (workers/sf-relay, 2026-12-21): never an open proxy. Runs on plain Node fetch primitives
 * (Request / Response / crypto.subtle are the same Web APIs the Workers runtime has). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { handle, parseTarget, upstreamUrl, tokenMatches, readCapped, UA as RELAY_UA, MAX_BYTES, TARGET_RE } from "../workers/sf-relay/index.js";
import { UA as ARCHIVE_UA } from "../scripts/archive/common.js";

const TOKEN = "t".repeat(20) + "0123456789abcdef";   // 36 chars, test-only
const env = { RELAY_TOKEN: TOKEN };
const GOOD = "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid";

const req = (headers = {}, { path = "/fetch", method = "GET" } = {}) =>
  new Request(`https://relay.example.workers.dev${path}`, { method, headers });
const authed = (target, extra = {}) => req({ "X-Relay-Token": TOKEN, ...(target === undefined ? {} : { "X-Relay-Target": target }), ...extra });

function upstream(status = 200, body = "<html>page</html>", headers = {}) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return new Response(body, { status, headers }); };
  return { fetch, calls };
}

test("the relay's User-Agent is the archive's, so the route is the only difference", () => {
  assert.equal(RELAY_UA, ARCHIVE_UA);
});

test("every page the archive asks for passes the allowlist, and is fetched as the same URL", () => {
  const { resorts } = JSON.parse(readFileSync(new URL("../src/data/resorts.json", import.meta.url), "utf8"));
  const src = readFileSync(new URL("../scripts/archive/snow-forecast.js", import.meta.url), "utf8");
  const base = src.match(/const BASE = "([^"]+)"/)[1];
  let n = 0;
  for (const r of resorts) for (const slug of r.slugs ?? []) for (const tier of ["top", "mid", "bot"]) {
    const url = `${base}/${slug}/6day/${tier}`;
    const t = parseTarget(url);
    assert.ok(t, url);
    assert.equal(upstreamUrl(t), url);
    n++;
  }
  assert.ok(n >= 300, `expected the full page list, got ${n}`);
});

test("fails closed: no RELAY_TOKEN, or a short one, refuses everything and never fetches", async () => {
  for (const e of [{}, { RELAY_TOKEN: "" }, { RELAY_TOKEN: "short" }, { RELAY_TOKEN: 12345 }]) {
    const u = upstream();
    const res = await handle(authed(GOOD), e, { fetch: u.fetch });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-relay-error"), "not-configured");
    assert.equal(res.headers.get("x-relay-upstream-status"), null);
    assert.equal(u.calls.length, 0);
  }
});

test("D6: a configured token shorter than 32 characters is refused (fails closed); 32 is accepted", async () => {
  for (const n of [1, 8, 16, 31]) {
    const t = "a".repeat(n);
    const u = upstream();
    const res = await handle(req({ "X-Relay-Token": t, "X-Relay-Target": GOOD }), { RELAY_TOKEN: t }, { fetch: u.fetch });
    assert.equal(res.status, 503, `length ${n}`);
    assert.equal(u.calls.length, 0);
  }
  const t32 = "a".repeat(32), u = upstream();
  const ok = await handle(req({ "X-Relay-Token": t32, "X-Relay-Target": GOOD }), { RELAY_TOKEN: t32 }, { fetch: u.fetch });
  assert.equal(ok.status, 200);
  assert.equal(u.calls.length, 1);
});

test("no token, wrong token, token in the wrong header: 401 and the target is never fetched", async () => {
  const cases = [
    req({ "X-Relay-Target": GOOD }),
    req({ "X-Relay-Token": TOKEN.slice(0, -1) + "x", "X-Relay-Target": GOOD }),
    req({ "X-Relay-Token": TOKEN + "x", "X-Relay-Target": GOOD }),
    req({ "X-Relay-Token": "", "X-Relay-Target": GOOD }),
    req({ Authorization: `Bearer ${TOKEN}`, "X-Relay-Target": GOOD }),
  ];
  for (const r of cases) {
    const u = upstream();
    const res = await handle(r, env, { fetch: u.fetch });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("x-relay-error"), "unauthorized");
    assert.equal(u.calls.length, 0);
    assert.ok(!(await res.text()).includes(TOKEN));
  }
});

test("GET on /fetch only", async () => {
  for (const [opts, status] of [[{ method: "POST" }, 405], [{ method: "PUT" }, 405], [{ method: "DELETE" }, 405], [{ path: "/" }, 404], [{ path: "/fetch/" }, 404], [{ path: "/FETCH" }, 404]]) {
    const u = upstream();
    const res = await handle(req({ "X-Relay-Token": TOKEN, "X-Relay-Target": GOOD }, opts), env, { fetch: u.fetch });
    assert.equal(res.status, status, JSON.stringify(opts));
    assert.equal(u.calls.length, 0);
  }
});

/* Allowlist bypass attempts. Each must be refused before any outgoing request. */
const BYPASS = [
  ["http, not https", "http://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["upper-case host", "https://WWW.SNOW-FORECAST.COM/resorts/Whistler-Blackcomb/6day/mid"],
  ["mixed-case host", "https://www.Snow-Forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["upper-case scheme", "HTTPS://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["trailing dot", "https://www.snow-forecast.com./resorts/Whistler-Blackcomb/6day/mid"],
  ["explicit port 443", "https://www.snow-forecast.com:443/resorts/Whistler-Blackcomb/6day/mid"],
  ["other port", "https://www.snow-forecast.com:8443/resorts/Whistler-Blackcomb/6day/mid"],
  ["userinfo before host", "https://user:pw@www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["allowed host as userinfo", "https://www.snow-forecast.com@evil.example/resorts/Whistler-Blackcomb/6day/mid"],
  ["allowed host as subdomain", "https://www.snow-forecast.com.evil.example/resorts/Whistler-Blackcomb/6day/mid"],
  ["allowed host in path", "https://evil.example/https://www.snow-forecast.com/resorts/x/6day/mid"],
  ["bare domain", "https://snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["other subdomain", "https://api.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["IPv4 host", "https://104.21.3.4/resorts/Whistler-Blackcomb/6day/mid"],
  ["IPv6 host", "https://[::1]/resorts/Whistler-Blackcomb/6day/mid"],
  ["decimal IP host", "https://1755643652/resorts/Whistler-Blackcomb/6day/mid"],
  ["localhost", "https://localhost/resorts/Whistler-Blackcomb/6day/mid"],
  ["punycode host", "https://www.xn--snow-forecst-xxx.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["dot-dot path", "https://www.snow-forecast.com/resorts/../admin/6day/mid"],
  ["encoded dot-dot", "https://www.snow-forecast.com/resorts/%2e%2e/6day/mid"],
  ["double-encoded dot-dot", "https://www.snow-forecast.com/resorts/%252e%252e/6day/mid"],
  ["encoded slash", "https://www.snow-forecast.com/resorts/a%2fb/6day/mid"],
  ["latin-1 slug", "https://www.snow-forecast.com/resorts/caf\u00e9/6day/mid"],
  ["query string", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid?x=1"],
  ["empty query", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid?"],
  ["fragment", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid#x"],
  ["trailing slash", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid/"],
  ["extra segment", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid/x"],
  ["other page", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/feed"],
  ["login page", "https://www.snow-forecast.com/users/sign_in"],
  ["upper-case tier", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/MID"],
  ["other tier", "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/all"],
  ["slug too long", `https://www.snow-forecast.com/resorts/${"a".repeat(81)}/6day/mid`],
  ["empty slug", "https://www.snow-forecast.com/resorts//6day/mid"],
  ["backslash", "https:\\\\www.snow-forecast.com\\resorts\\x\\6day\\mid"],
  ["protocol-relative", "//www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid"],
  ["path only", "/resorts/Whistler-Blackcomb/6day/mid"],
  ["other scheme", "file:///etc/passwd"],
  ["javascript scheme", "javascript:alert(1)"],
  ["empty", ""],
];

test("allowlist bypass attempts are refused with 400 before any request leaves", async () => {
  for (const [name, target] of BYPASS) {
    assert.equal(parseTarget(target), null, name);
    const u = upstream();
    const res = await handle(authed(target), env, { fetch: u.fetch });
    assert.equal(res.status, 400, name);
    assert.equal(res.headers.get("x-relay-error"), "bad-target", name);
    assert.equal(u.calls.length, 0, name);
  }
});

test("targets that cannot even travel in a header (unicode, control characters) are refused by parseTarget too", () => {
  for (const t of [
    "https://www.snow-forec\u0430st.com/resorts/Whistler-Blackcomb/6day/mid",   // Cyrillic а in the host
    "https://www.snow-forecast.com/resorts/\u65e5\u672c/6day/mid",
    "https://www.snow-forecast.com\uff0f/resorts/x/6day/mid",                     // fullwidth solidus
    "https://www.snow-forecast.com/resorts/x/6day/mid\n",
    "https://www.snow-forecast.com/resorts/x\t/6day/mid",
    "https://www.snow-forecast.com/resorts/x/6day/mid\u0000",
    // (Headers trim outer spaces, so through the Worker these arrive as the plain allowed URL: harmless. Raw, refused.)
    " https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid",
    "https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid ",
  ]) assert.equal(parseTarget(t), null, JSON.stringify(t));
  for (const t of [null, undefined, 42, {}, ["x"], "x".repeat(10000)]) assert.equal(parseTarget(t), null);
});

test("a missing target header and a query on the relay's own URL are refused", async () => {
  for (const r of [authed(undefined), req({ "X-Relay-Token": TOKEN, "X-Relay-Target": GOOD }, { path: "/fetch?url=https://evil.example/" })]) {
    const u = upstream();
    const res = await handle(r, env, { fetch: u.fetch });
    assert.equal(res.status, 400);
    assert.equal(u.calls.length, 0);
  }
});

test("a good request: ONE GET to the rebuilt URL, redirects not followed, archive UA, body passed through byte for byte", async () => {
  const body = "<html>\u00e9 page \u2603</html>";
  const u = upstream(200, body, { server: "cloudflare", "cf-ray": "8f00aa-EWR" });
  const r = authed(GOOD);
  Object.defineProperty(r, "cf", { value: { colo: "EWR" } });
  const res = await handle(r, env, { fetch: u.fetch });
  assert.equal(u.calls.length, 1);
  assert.equal(u.calls[0].url, GOOD);
  assert.equal(u.calls[0].init.method, "GET");
  assert.equal(u.calls[0].init.redirect, "manual");
  assert.equal(u.calls[0].init.headers["User-Agent"], ARCHIVE_UA);
  assert.equal(Object.keys(u.calls[0].init.headers).some((k) => /token|relay|cookie|authorization/i.test(k)), false, "nothing of ours is forwarded");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-relay-upstream-status"), "200");
  assert.equal(res.headers.get("x-relay-colo"), "EWR");
  assert.equal(res.headers.get("x-relay-upstream-server"), "cloudflare");
  assert.equal(res.headers.get("x-relay-upstream-ray"), "8f00aa-EWR");
  assert.equal(await res.text(), body);
});

test("Snow-Forecast's 403 is passed on as the upstream status, not as a relay failure", async () => {
  const u = upstream(403, "Forbidden");
  const res = await handle(authed(GOOD), env, { fetch: u.fetch });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-relay-upstream-status"), "403");
  assert.equal(res.headers.get("x-relay-error"), null);
});

test("a redirect is reported, never followed, and its Location is not passed on", async () => {
  const u = upstream(302, "", { location: "https://evil.example/x" });
  const res = await handle(authed(GOOD), env, { fetch: u.fetch });
  assert.equal(u.calls.length, 1);
  assert.equal(res.headers.get("x-relay-upstream-status"), "302");
  assert.equal(res.headers.get("location"), null);
});

test("a body over the cap is an error, not a truncated page", async () => {
  const u = upstream(200, new Uint8Array(MAX_BYTES + 1));
  const res = await handle(authed(GOOD), env, { fetch: u.fetch });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-relay-error"), "upstream-too-large");
  assert.equal(res.headers.get("x-relay-upstream-status"), null);
  const exact = await readCapped(new Response(new Uint8Array(MAX_BYTES)).body, MAX_BYTES);
  assert.equal(exact.byteLength, MAX_BYTES);
});

test("upstream unreachable is a relay error (502), and an exception never echoes anything", async () => {
  const res = await handle(authed(GOOD), env, { fetch: async () => { throw new Error(`boom ${TOKEN}`); } });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-relay-error"), "upstream-unreachable");
  assert.ok(!(await res.text()).includes(TOKEN));
  const bad = await worker.fetch({ get url() { throw new Error(TOKEN); } }, env);
  assert.equal(bad.status, 500);
  assert.ok(!(await bad.text()).includes(TOKEN));
});

test("upstream header values are sanitised and short", async () => {
  const u = upstream(200, "x", { server: "a".repeat(500) });
  const res = await handle(authed(GOOD), env, { fetch: u.fetch });
  assert.equal(res.headers.get("x-relay-upstream-server").length, 60);
});

test("the relay logs nothing (no console call on any path)", async () => {
  const saved = {};
  const hits = [];
  for (const k of ["log", "error", "warn", "info", "debug"]) { saved[k] = console[k]; console[k] = (...a) => hits.push(a); }
  try {
    await handle(authed(GOOD), env, upstream());
    await handle(authed("https://evil.example/"), env, upstream());
    await handle(req({ "X-Relay-Target": GOOD }), env, upstream());
    await handle(authed(GOOD), env, { fetch: async () => { throw new Error("x"); } });
  } finally { Object.assign(console, saved); }
  assert.deepEqual(hits, []);
  const src = readFileSync(new URL("../workers/sf-relay/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, ""), /console\./);
});

test("token comparison", async () => {
  assert.equal(await tokenMatches(TOKEN, TOKEN), true);
  assert.equal(await tokenMatches(TOKEN + "x", TOKEN), false);
  assert.equal(await tokenMatches("", TOKEN), false);
  assert.equal(await tokenMatches(null, TOKEN), false);
  assert.equal(await tokenMatches(TOKEN, ""), false);
});

test("the pattern is anchored at both ends and has no case-insensitive flag", () => {
  assert.ok(TARGET_RE.source.startsWith("^") && TARGET_RE.source.endsWith("$"));
  assert.equal(TARGET_RE.flags, "");
});

test("the relay Worker has no cron, no bindings, and its own name (separate from the scheduler)", () => {
  const toml = readFileSync(new URL("../workers/sf-relay/wrangler.toml", import.meta.url), "utf8");
  const code = toml.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
  assert.deepEqual(code.filter((l) => l.startsWith("[")), [], "no tables: no triggers, vars or bindings");
  assert.ok(code.includes('name = "tabulator-sf-relay"'));
  assert.ok(code.includes('main = "index.js"'));
});
