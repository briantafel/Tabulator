/* Relay trial, round 3 (independent verifier, 2026-12-21): D1-D9. Written before the fixes and seen failing on round 2's
 * code (commit 27692312). End to end through the real relay client and the real Worker code (test/sf-world.js). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import * as sf from "../scripts/archive/snow-forecast.js";
import * as rt from "../scripts/archive/sf-route.js";
import { refusalTable, formatTable } from "../scripts/archive/sf-route-report.js";
import { world, ok, always, relayOnly, relayRoute, trialRoute, check, REQ_MS } from "./sf-world.js";

/* namespace imports so this file also runs (and fails test by test) against round 2's code */
const { collect, ROUTE_SLACK, DIRECT_RETRY_MAX = 10, RELAY_DENIED_MAX = 3 } = sf;
const { makeRelayFetch, RelayError, resolveRoute, scrubPaid, RELAY_MAX_BYTES } = rt;
const prevRelayFailed = rt.prevRelayFailed ?? (() => { throw new Error("prevRelayFailed is missing"); });
const ROOT = new URL("..", import.meta.url).pathname;
const denied = { status: 403, body: "" };

/* ---- D1: a relay that refuses only some pages ---- */
test("D1: relay serves page 1 then refuses every other page: each refused page is asked direct, the relay is set aside after a small total, all 357 kept", async () => {
  const w = world(relayOnly((n) => (n % 2 === 0 ? denied : ok)));
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357, "round 2 kept 179");
  assert.equal(r.attempt.status, "ok");
  assert.match(r.attempt.route.perRoute.relay.setAside ?? "", /access-denied/);
  assert.equal(r.attempt.route.perRoute.relay.denials, RELAY_DENIED_MAX);
  const req = check(w, r, relayRoute);
  // relay: 2·RELAY_DENIED_MAX requests (ok, 403, ok, 403, ok, 403); direct: each refused page once + every page after
  assert.equal(w.hits.relay, 2 * RELAY_DENIED_MAX);
  assert.equal(req, 357 + RELAY_DENIED_MAX);
  assert.equal(r.attempt.route.relayProblem, undefined, "refusals are the site's answer: a measurement, not a relay fault");
});

test("D1: relay serves page 1 then refuses every page: set aside after RELAY_DENIED_MAX, those pages asked direct once each", async () => {
  const w = world(relayOnly((n) => (n === 1 ? ok : denied)));
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  assert.equal(w.hits.relay, 1 + RELAY_DENIED_MAX);
  assert.equal(check(w, r, relayRoute), 357 + RELAY_DENIED_MAX);
});

test("D1: relay faults and refusals together: set aside at RELAY_FAULT_MAX in total, even when the last one is a refusal", async () => {
  // Worker unreachable on pages 2, 4, 6 (3 faults, never 3 in a row); the site refuses the relay on pages 8 and 10
  const site = (route, n, page) => (route === "relay-pre" ? ([2, 4, 6].includes(page) ? "unreachable" : null) : route === "relay" ? ([8, 10].includes(page) ? denied : ok) : ok);
  const w = world(site);
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.match(r.attempt.route.perRoute.relay.setAside ?? "", /2 access-denied answers and 3 relay faults/);
  assert.equal(w.hits.relay + w.events.filter((e) => e === "relay-x").length, 10, "the relay is asked pages 1-10, then set aside");
  assert.equal(r.pages, 357);
  assert.equal(check(w, r, relayRoute), 357 + 5);
});

/* The retry decision, run by the workflow (scripts/archive/sf-route-cli.js) on the manifest. */
function retrySandbox(manifest) {
  const dir = mkdtempSync(join(tmpdir(), "rr3-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  symlinkSync(join(ROOT, "scripts"), join(dir, "scripts"));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "out", "manifest.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  writeFileSync(join(dir, "bin", "gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\nif [ "$1" = api ]; then echo '{"workflow_runs":[]}'; fi\n`);
  chmodSync(join(dir, "bin", "gh"), 0o755);
  return dir;
}
function runRetry(manifest, prev) {
  const y = YAML.parse(readFileSync(join(ROOT, ".github/workflows/archive.yml"), "utf8"));
  const s = y.jobs.archive.steps.find((x) => x.name === "Start a later Snow-Forecast retry");
  const dir = retrySandbox(manifest);
  const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", s.run], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, CUR: "0", REPO: "o/r", SELF: "1", ...(prev ? { PREV_RELAY_FAILED: prev } : {}) } });
  let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
  return { ...r, calls };
}
const jqOk = (() => { try { execFileSync("jq", ["--version"]); return true; } catch { return false; } })();
const sfManifest = (attempt, extra = {}) => ({ collect: { complete: true }, paidSourceRoute: { mode: attempt?.route?.mode ?? "relay" }, sources: { "snow-forecast": { ok: false, ...(attempt ? { attempt } : {}) } }, ...extra });

test("D1: the retry flag is 1 whenever the earlier attempt's relay denied or faulted ANY page, not only when it was set aside", { skip: !jqOk && "jq not installed here" }, () => {
  const partialDenied = sfManifest({ status: "partial", route: { mode: "relay", perRoute: { relay: { requests: 357, pagesOk: 179, httpStatuses: { 200: 179, 403: 178 } } } } });
  assert.match(runRetry(partialDenied).calls, /-f retry_attempt=1 -f prev_relay_failed=1/, "round 2 passed 0 here");
  const faulted = sfManifest({ status: "failed", route: { mode: "trial", perRoute: { relay: { requests: 3, pagesOk: 1, faults: 1, httpStatuses: { 200: 2, "relay-error": 1 } } } } });
  assert.match(runRetry(faulted).calls, /prev_relay_failed=1/);
  const clean = sfManifest({ status: "failed", route: { mode: "relay", perRoute: { relay: { requests: 357, pagesOk: 357, httpStatuses: { 200: 357 } } } } });
  assert.match(runRetry(clean).calls, /prev_relay_failed=0/);
});

/* ---- D5 (workflow half): a killed or unfinished run never goes relay-first on the retry ---- */
test("D5: a killed run (no paid entry, Collect still running it) and an unreadable manifest give prev_relay_failed=1", { skip: !jqOk && "jq not installed here" }, () => {
  const killed = { collect: { complete: false, running: "snow-forecast" }, paidSourceRoute: { mode: "relay" }, sources: {} };
  assert.match(runRetry(killed).calls, /prev_relay_failed=1/, "round 2 passed 0 here");
  assert.equal(prevRelayFailed(killed), true);
  assert.equal(prevRelayFailed(null), true);
  assert.equal(prevRelayFailed({ sources: { "snow-forecast": { ok: false, attempt: { status: "partial", route: { mode: "relay" } } } } }), true, "relay mode with no per-route record: doubt");
  assert.equal(prevRelayFailed({ sources: { "snow-forecast": { ok: false, attempt: { status: "refused", route: { mode: "direct", firstPage: { direct: 403 } } } } } }), false, "a direct attempt says nothing against the relay");
});

/* ---- D2: the report ---- */
test("D2: only a parsed 200 is served; 401/403 and 200-unparsed are refused; anything else is a relay fault, kept out of the rate and the pairs; dropped trial runs are counted", () => {
  const m = (firstPage) => ({ fetchedAt: "2026-12-23T06:45:00Z", sources: { "snow-forecast": { attempt: { status: "ok", pagesTried: 357, route: { mode: "trial", firstPage } } } } });
  const t = refusalTable([
    m({ relay: 429, direct: 200 }), m({ relay: 302, direct: 200 }), m({ relay: 503, direct: 403 }), m({ relay: 404, direct: 200 }),
    m({ relay: 200, direct: 200 }), m({ relay: 403, direct: 200 }), m({ relay: "200-unparsed", direct: 200 }),
    m({ relay: 200, direct: 503 }), m({ relay: 200 }),
  ]);
  // relay legs measured: 200, 403, 200-unparsed, 200 (direct 503), 200 (no direct leg); 429/302/503/404 are relay faults
  assert.deepEqual(t.per.relay, { attempts: 5, refused: 2 }, "429/302/503/404 through the relay are not 'not refused'");
  assert.deepEqual(t.per.direct, { attempts: 7, refused: 1 });
  assert.deepEqual(t.relayFaults, { 429: 1, 302: 1, 503: 1, 404: 1 });
  assert.equal(t.paired.pairs, 3);
  assert.equal(t.paired.relayOnlyRefused, 2);
  assert.equal(t.droppedTrialRuns, 6, "4 relay faults, 1 direct 503, 1 run with no direct leg");
  const text = formatTable(t);
  assert.match(text, /Relay faults on the first page/);
  assert.match(text, /trial runs dropped from pairing[^\n]*6/i);
});

/* ---- D3: a slug the site does not have ---- */
test("D3: a slug that 404s on all three tiers (both routes) does not set the relay aside; the site's fault, decided by direct", async () => {
  for (const at of [1, 2]) {   // the bad slug first (before the relay has served anything) and later
    const bad = (page) => Math.ceil(page / 3) === at;
    const w = world((route, n, page) => (route === "relay-pre" ? null : bad(page) ? { status: 404, body: "" } : ok));
    const r = await collect({ ...w.base, io: w.io, route: relayRoute });
    assert.equal(r.attempt.route.perRoute.relay.setAside, undefined, `slug ${at}: round 2 set the relay aside`);
    assert.equal(r.attempt.route.relayProblem, undefined);
    assert.equal(r.pages, 354);
    assert.equal(r.failureCount, 3);
    assert.ok(r.failures.every((f) => /404/.test(f)));
    // relay asks the slug's first tier; direct confirms it; the other two tiers go direct only: one extra request
    assert.equal(check(w, r, relayRoute), 357 + 1);
  }
});

test("D3: many renamed slugs: the direct checks stop when the 20 route extras are used; the relay is still not set aside", async () => {
  const w = world((route, n, page) => (route === "relay-pre" ? null : page <= 75 ? { status: 404, body: "" } : ok));   // slugs 1-25
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.attempt.route.routeExtras, ROUTE_SLACK);
  assert.equal(r.attempt.route.perRoute.relay.setAside, undefined);
  assert.equal(r.pages, 357 - 75);
  assert.equal(check(w, r, relayRoute), 357 + ROUTE_SLACK);
});

test("D3: relay 404 but direct serves the page: that IS a relay fault", async () => {
  const w = world(relayOnly((n) => (n === 5 ? { status: 404, body: "" } : ok)));
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  assert.equal(r.attempt.route.perRoute.relay.faults, 1);
});

/* ---- D4: routed direct is as robust as today's loop ---- */
test("D4: relay refused on page 1, then 30 pages answer 503 once: the routed attempt keeps at least as many pages as today's direct loop", async () => {
  const once = new Set();
  const flaky = (route, n, page) => {
    if (route === "relay-pre") return null;
    if (route === "relay") return denied;
    if (page >= 2 && page <= 31 && !once.has(page)) { once.add(page); return { status: 503, body: "" }; }
    return ok;
  };
  const today = world(flaky, { todayRetries: true });
  const t = await collect({ ...today.base, io: today.io });   // no route: today's loop (common.js-like retries)
  once.clear();
  const w = world(flaky);
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.ok(r.pages >= t.pages, `routed kept ${r.pages}, today's loop ${t.pages} (round 2 kept 337)`);
  assert.equal(r.pages, 357);
  assert.equal(r.attempt.route.directRetries, 30);
  assert.ok(DIRECT_RETRY_MAX >= 30);
  assert.equal(check(w, r, relayRoute), 1 + 357 + 30);
});

test("D4: a direct retry is asked direct, even while the relay is the route", async () => {
  const asks = { relay: 0, direct: 0 };
  // the Worker is unreachable on page 5 (a relay fault: asked direct at once), and direct answers 503 the first time
  const site = (route, n, page) => {
    if (route === "relay-pre") return page === 5 ? "unreachable" : null;
    if (page === 5) asks[route]++;
    return route === "direct" && page === 5 && asks.direct === 1 ? { status: 503, body: "" } : ok;
  };
  const w = world(site);
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  assert.deepEqual(asks, { relay: 0, direct: 2 }, "page 5: the relay failed before the site; direct asked twice");
  assert.equal(r.attempt.route.directRetries, 1);
  assert.equal(r.attempt.route.perRoute.relay.setAside, undefined);
  check(w, r, relayRoute);
});

test("D4: after a direct 429 the next request waits at least 60 s (today's backoff), and the page is kept", async () => {
  let hit = false;
  const w = world((route, n, page) => (route === "relay-pre" ? null : route === "relay" ? denied : page === 5 && !hit ? ((hit = true), { status: 429, body: "" }) : ok));
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  const i = w.events.findIndex((e, k) => k > 0 && e === "direct" && w.events.slice(0, k).filter((x) => x === "direct").length === 4);   // the 5th direct request: page 5
  assert.ok(i > 0);
  assert.equal(w.events[i + 1], "nap60000", "round 2 paused 2 s after a 429");
  check(w, r, relayRoute);
});

/* ---- D5: relay timeout and latency guard ---- */
test("D5: the relay client gives up after its per-request timeout (a relay fault, never a hang)", async () => {
  const fetch = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const get = makeRelayFetch({ url: "https://r.example.workers.dev", token: "k".repeat(40), fetch, timeoutMs: 30 });
  const keepAlive = setTimeout(() => {}, 5000);   // AbortSignal.timeout's timer does not hold the event loop open by itself
  try { await assert.rejects(get("https://www.snow-forecast.com/resorts/X/6day/mid"), (e) => e instanceof RelayError && e.relayError === "timeout"); }
  finally { clearTimeout(keepAlive); }
});

test("D5: a slow relay (median over the last 10 requests above the limit) is set aside as a relay fault; its pages kept direct", async () => {
  const w = world(always(ok), { relayMs: () => 12000 });
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  assert.match(r.attempt.route.relayProblem ?? "", /slow/);
  assert.equal(w.hits.relay, 10);
  check(w, r, relayRoute);
});

test("D5: a relay whose projected run would pass the source time cap is set aside as a relay fault", async () => {
  const w = world(always(ok), { relayMs: () => 3500 });   // under the median limit, but 357 × 5.5 s ≈ 33 min > a 20 min cap
  w.io.capAtMs = 20 * 60e3;
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.match(r.attempt.route.relayProblem ?? "", /time cap/);
  assert.ok(w.hits.relay <= 10);
  assert.equal(r.pages, 357);
});

/* ---- D6 ---- */
test("D6: the unknown-switch-key warning shows in relay, trial and prevRelayFailed paths too", () => {
  const env = { SF_RELAY_URL: "https://a.b.workers.dev", SF_RELAY_TOKEN: "k".repeat(40) };
  for (const [value, prev] of [["relay", false], ["trial", false], ["relay", true], ["trial", true]]) {
    const r = resolveRoute({ value, warning: "unknown key", env, prevRelayFailed: prev });
    assert.equal(r.warning, "unknown key", `${value} prev=${prev}`);
  }
});

test("D1: a relay refused on a page or two (not set aside) is a ::warning, never silent", () => {
  const lines = rt.routeAnnotations({ route: { requested: "relay", mode: "relay" }, attempt: { route: { perRoute: { relay: { denials: 2 } } } } });
  assert.ok(lines.some((l) => l.startsWith("::warning title=archive relay::0 relay fault(s) and 2 refusal(s)")), lines.join("\n"));
});

/* ---- D7 ---- */
test("D7: zero-width space, word joiner, %2D and &#8209; between the words are scrubbed", () => {
  for (const n of ["Snow\u200bForecast", "Snow\u2060Forecast", "Snow%2DForecast", "snow%2dforecast", "Snow&#8209;Forecast", "Snow\u200b-\u2060Forecast"]) {
    assert.doesNotMatch(scrubPaid(`x ${n} y`), /snow|forecast/i, JSON.stringify(n));
  }
});

test("D7: archive.yml's route ::error lines come from the same scrubber (no second regex in the workflow)", () => {
  const text = readFileSync(join(ROOT, ".github/workflows/archive.yml"), "utf8");
  assert.doesNotMatch(text, /gsub\("snow/i, "no jq copy of the name pattern");
  const line = text.split("\n").find((l) => l.includes("sf-route-cli.js problems"));
  assert.ok(line, "the fail step runs the CLI");
  const dir = mkdtempSync(join(tmpdir(), "cli3-"));
  const m = join(dir, "manifest.json");
  writeFileSync(m, JSON.stringify({ paidSourceRoute: { problem: "Snow\u200bForecast A\nsnow%2Dforecast" }, sources: { "snow-forecast": { attempt: { route: { relayProblem: "Snow&#8209;Forecast C" } } } } }));
  const out = execFileSync("node", [join(ROOT, "scripts/archive/sf-route-cli.js"), "problems", m], { encoding: "utf8" }).trim().split("\n");
  assert.equal(out.length, 2);
  assert.ok(out.every((l) => l.startsWith("::error::Route problem")));
  assert.doesNotMatch(out.join("\n"), /snow|forecast/i);
});

/* ---- D8 ---- */
test("D8: both routes refused page 1 in trial: no log line claims the page was asked again on the other route", async () => {
  const w = world(always(denied));
  await collect({ ...w.base, io: w.io, route: trialRoute });
  assert.ok(!w.logs.some((l) => /asked again on the other route/.test(l)), w.logs.join("\n"));
});

/* ---- D9 ---- */
test("D9: the relay client refuses a body over 3 MB (client-side cap), by header or by bytes read", async () => {
  assert.equal(RELAY_MAX_BYTES, 3 * 1024 * 1024);
  const T = "https://www.snow-forecast.com/resorts/X/6day/mid";
  const mk = (body, headers = {}) => makeRelayFetch({ url: "https://r.example.workers.dev", token: "k".repeat(40), fetch: async () => new Response(body, { status: 200, headers: { "x-relay-upstream-status": "200", ...headers } }) });
  await assert.rejects(mk("a".repeat(RELAY_MAX_BYTES + 1))(T), (e) => e instanceof RelayError && e.relayError === "too-large");
  await assert.rejects(mk("small", { "content-length": String(RELAY_MAX_BYTES + 1) })(T), (e) => e instanceof RelayError && e.relayError === "too-large");
  const r = await mk("a".repeat(RELAY_MAX_BYTES))(T);
  assert.equal(r.text.length, RELAY_MAX_BYTES);
  const u = await mk("caf\u00e9 \u2014 \ufeffx")(T);
  assert.equal(u.text, "caf\u00e9 \u2014 \ufeffx", "decoded exactly as Response.text() would");
});

test("the route extras pool (trial leg, fallbacks, re-asks) still fits inside 20", () => {
  assert.equal(ROUTE_SLACK, 20);
  assert.ok(REQ_MS > 0);
});
