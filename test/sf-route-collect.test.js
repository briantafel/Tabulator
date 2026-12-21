/* The paid scrape with a route (scripts/archive/snow-forecast.js collect / collectRouted, 2026-12-21).
 * 1. route missing or "direct": the SAME requests as before the trial, in the same order with the same options and
 *    pauses, and the relay is never touched.
 * 2. relay / trial: fallback, set-aside and measurement rules; pacing kept; missing data never becomes rows. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, BLOCK_ABORT_AFTER, RELAY_BROKEN_AFTER, RELAY_DENIED_MAX } from "../scripts/archive/snow-forecast.js";
import { RelayError } from "../scripts/archive/sf-route.js";
import { buildPage } from "./sf-fixture.js";

const PAGE = buildPage();
const N = 6;   // resorts → 18 pages
const resorts = Array.from({ length: N }, (_, i) => ({ id: `r${i}`, slugs: [`Slug${i}`], tz: "America/Denver" }));
const TOTAL = N * 3;
const URLS = resorts.flatMap((r) => ["top", "mid", "bot"].map((t) => `https://www.snow-forecast.com/resorts/${r.slugs[0]}/6day/${t}`));

function harness({ direct = () => ({ status: 200, text: PAGE }), relay = () => ({ status: 200, text: PAGE, relay: { colo: "EWR", upstreamServer: "cloudflare" } }) } = {}) {
  const events = [], calls = { direct: [], relay: [] };
  const sink = { rows: [], write(r) { this.rows.push(r); } };
  const mk = (name, fn) => async (url, opts) => { calls[name].push({ url, opts }); events.push(name); const r = fn(url, calls[name].length); if (r instanceof Error) throw r; return r; };
  const io = { fetchText: mk("direct", direct), relayFetch: mk("relay", relay), sleep: async (ms) => { events.push(`nap${ms}`); } };
  const rawDir = mkdtempSync(join(tmpdir(), "sf-raw-"));
  const base = { resorts, sink, rawDir, fetchedAt: "2026-12-19T06:45:00Z", runId: "t", log: () => {} };
  return { io, calls, events, sink, base, rawDir };
}

/* ---------- 1. direct is unchanged ---------- */
test("route missing and route direct make exactly the requests of the pre-trial code, and never touch the relay", async () => {
  const runs = [];
  for (const route of [undefined, { mode: "direct", order: ["direct"] }]) {
    const h = harness();
    const r = await collect({ ...h.base, io: h.io, ...(route ? { route } : {}) });
    runs.push({ h, r });
    // Pre-trial behaviour, written out: every page in resort → slug → tier order, fetched with { delayMs: 2000 } only,
    // each request followed by one 2 s pause (the last one too).
    assert.deepEqual(h.calls.direct.map((c) => c.url), URLS);
    assert.ok(h.calls.direct.every((c) => JSON.stringify(c.opts) === JSON.stringify({ delayMs: 2000 })));
    assert.deepEqual(h.events, URLS.flatMap(() => ["direct", "nap2000"]));
    assert.equal(h.calls.relay.length, 0);
    assert.equal(r.attempt.status, "ok");
    assert.equal(r.pages, TOTAL);
    assert.deepEqual(r.attempt.route, { mode: "direct", order: ["direct"], used: ["direct"], firstPage: { direct: 200 }, refusals: [] });
  }
  // and the two runs are identical in everything but nothing
  assert.deepEqual(runs[0].h.events, runs[1].h.events);
  assert.deepEqual(runs[0].r, runs[1].r);
});

test("direct with the default fetcher calls common.js fetchText (no relay header, no extra option)", async () => {
  const src = readFileSync(new URL("../scripts/archive/snow-forecast.js", import.meta.url), "utf8");
  const direct = src.slice(src.indexOf("export async function collect("), src.indexOf("/* ------------------------------------------------------------------ *\n * The relay trial"));
  assert.match(direct, /const get = io\.fetchText \|\| fetchText;/);
  assert.match(direct, /res = await get\(url, \{ delayMs: DELAY_MS \}\)/);
  assert.doesNotMatch(direct.slice(direct.indexOf("const get")), /relay/i);
});

test("direct refused: still 5 requests and stop, and the route record lists the refusals and the first-page status", async () => {
  const h = harness({ direct: () => ({ status: 403, text: "no" }) });
  const r = await collect({ ...h.base, io: h.io, route: { mode: "direct", order: ["direct"] } });
  assert.equal(h.calls.direct.length, BLOCK_ABORT_AFTER);
  assert.equal(r.attempt.status, "refused");
  assert.equal(r.attempt.route.firstPage.direct, 403);
  assert.equal(r.attempt.route.refusals.length, BLOCK_ABORT_AFTER);
  assert.equal(h.sink.rows.length, 0);
});

/* ---------- 2. relay ---------- */
const relayRoute = { mode: "relay", order: ["relay"] };
const noAdjacentRequests = (events) => events.every((e, i) => i === 0 || !(e !== "nap2000" && events[i - 1] !== "nap2000"));

test("relay: every page through the relay, direct untouched, pacing kept", async () => {
  const h = harness();
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.equal(h.calls.relay.length, TOTAL);
  assert.deepEqual(h.calls.relay.map((c) => c.url), URLS);
  assert.equal(h.calls.direct.length, 0);
  assert.equal(r.attempt.status, "ok");
  assert.deepEqual(r.attempt.route.used, ["relay"]);
  assert.deepEqual(r.attempt.route.firstPage, { relay: 200 });
  assert.deepEqual(r.attempt.route.perRoute.relay.colos, ["EWR"]);
  assert.ok(noAdjacentRequests(h.events));
  assert.equal(r.pages, TOTAL);
  // the same rows as a direct scrape of the same pages (fetched_at and run id are the same in both)
  const d = harness();
  await collect({ ...d.base, io: d.io });
  assert.ok(h.sink.rows.length > 0);
  assert.deepEqual(h.sink.rows, d.sink.rows);
});

test("relay refused on page 1: direct takes over AT ONCE from page 1 (one wasted relay request), all pages kept", async () => {
  const h = harness({ relay: () => ({ status: 403, text: "no", relay: { colo: "EWR", upstreamServer: "cloudflare" } }) });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.equal(h.calls.relay.length, 1);
  assert.deepEqual(h.calls.direct.map((c) => c.url), URLS);
  assert.equal(r.attempt.status, "ok");
  assert.equal(r.pages, TOTAL);
  assert.deepEqual(r.attempt.route.firstPage, { relay: 403, direct: 200 });
  assert.deepEqual(r.attempt.route.refusals, [{ route: "relay", status: 403, page: 1, server: "cloudflare" }]);
  assert.match(r.attempt.route.perRoute.relay.setAside, /refused \(HTTP 403\) before serving any page/);
  assert.equal(r.failureCount, 0);
  assert.ok(noAdjacentRequests(h.events));
});

test("relay misconfigured (bad token): set aside on the first answer, counted as relay-error, never as a refusal", async () => {
  const h = harness({ relay: () => new RelayError("unauthorized") });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.equal(h.calls.relay.length, 1);
  assert.equal(h.calls.direct.length, TOTAL);
  assert.equal(r.attempt.status, "ok");
  assert.deepEqual(r.attempt.route.refusals, []);
  assert.equal(r.attempt.route.perRoute.relay.httpStatuses["relay-error"], 1);
  assert.equal(r.attempt.httpStatuses[403], undefined);
  assert.equal(r.attempt.route.firstPage.relay, "relay-error:unauthorized");
});

test(`relay transient errors: set aside after ${RELAY_BROKEN_AFTER} in a row and those pages asked again direct`, async () => {
  const h = harness({ relay: (url, n) => (n <= 2 ? { status: 200, text: PAGE } : new RelayError("upstream-unreachable")) });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.equal(h.calls.relay.length, 2 + RELAY_BROKEN_AFTER);
  assert.deepEqual(h.calls.direct.map((c) => c.url), URLS.slice(2));   // each failed page asked direct at once, then the rest
  assert.match(r.attempt.route.relayProblem, /3 relay faults in a row/);
  assert.equal(r.pages, TOTAL);
  assert.equal(r.attempt.status, "ok");
});

test("D3: an isolated relay error: that page is asked direct at once (paced), nothing lost, the relay stays the route", async () => {
  const h = harness({ relay: (url, n) => (n === 4 ? new RelayError("upstream-unreachable") : { status: 200, text: PAGE }) });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.deepEqual(h.calls.direct.map((c) => c.url), [URLS[3]]);
  assert.equal(h.calls.relay.length, TOTAL);
  assert.equal(r.pages, TOTAL);
  assert.equal(r.attempt.status, "ok");
  assert.equal(r.attempt.route.relayProblem, undefined);
  assert.ok(noAdjacentRequests(h.events));
});

test("D3: trial, relay 2 errors then ok: both pages asked direct right away, every page kept, no relay problem", async () => {
  const h = harness({ relay: (url, n) => (n === 2 || n === 3 ? new RelayError("http-502") : { status: 200, text: PAGE }) });
  const r = await collect({ ...h.base, io: h.io, route: trial(["relay", "direct"]) });
  // direct: page 1 (the trial pair), then pages 2 and 3 straight after their relay errors
  assert.deepEqual(h.calls.direct.map((c) => c.url), URLS.slice(0, 3));
  assert.equal(h.calls.relay.length, TOTAL);
  assert.equal(r.pages, TOTAL);
  assert.equal(r.failureCount, 0);
  assert.equal(r.attempt.status, "ok");
  assert.equal(r.attempt.route.relayProblem, undefined);
  assert.equal(r.attempt.route.perRoute.relay.httpStatuses["relay-error"], 2);
  assert.ok(noAdjacentRequests(h.events));
});

test("D1: a relay set aside for its own fault records relayProblem (config error at once; any relay error before it has served a page); a refused relay does not", async () => {
  for (const [relay, want] of [
    [() => new RelayError("unauthorized"), /relay misconfigured \(unauthorized\)/],
    [() => new RelayError("not-configured"), /relay misconfigured \(not-configured\)/],
    [() => new RelayError("upstream-unreachable"), /relay error \(upstream-unreachable\) before serving any page/],
  ]) {
    for (const route of [relayRoute, trial(["relay", "direct"])]) {
      const h = harness({ relay });
      const r = await collect({ ...h.base, io: h.io, route });
      assert.match(r.attempt.route.relayProblem ?? "", want, route.mode);
      assert.equal(r.pages, TOTAL, "the paid snapshot is still kept, direct");
      assert.equal(r.attempt.status, "ok");
      assert.equal(r.ok, true);
    }
  }
  const h = harness({ relay: () => ({ status: 403, text: "" }) });
  const r = await collect({ ...h.base, io: h.io, route: trial(["relay", "direct"]) });
  assert.equal(r.attempt.route.relayProblem, undefined);
});

test("relay blocked mid-run (round 3, D1): each refused page asked direct at once; the relay set aside after RELAY_DENIED_MAX refusals; finishes", async () => {
  const h = harness({ relay: (url, n) => (n <= 4 ? { status: 200, text: PAGE } : { status: 403, text: "no" }) });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.equal(h.calls.relay.length, 4 + RELAY_DENIED_MAX);
  assert.deepEqual(h.calls.direct.map((c) => c.url), URLS.slice(4));
  assert.equal(r.pages, TOTAL);
  assert.equal(r.attempt.status, "ok");
  assert.deepEqual(r.attempt.route.used, ["relay", "direct"]);
  assert.equal(r.attempt.route.perRoute.relay.denials, RELAY_DENIED_MAX);
  assert.ok(noAdjacentRequests(h.events));
});

test("both refused: 1 relay request, then today's 5 direct, status refused (the workflow retry runs), no rows", async () => {
  const h = harness({ relay: () => ({ status: 403, text: "" }), direct: () => ({ status: 403, text: "" }) });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute });
  assert.equal(h.calls.relay.length, 1);
  assert.equal(h.calls.direct.length, BLOCK_ABORT_AFTER);
  assert.equal(r.attempt.status, "refused");
  assert.equal(r.ok, false);
  assert.equal(h.sink.rows.length, 0);
  assert.match(r.attempt.refused, /every route refused/);
});

/* ---------- trial ---------- */
const trial = (order) => ({ mode: "trial", order });

test("trial, both answer: page 1 asked on both (in order, 2 s apart), the DIRECT body kept (never thrown away), the rest through the relay", async () => {
  const h = harness({ relay: () => ({ status: 200, text: PAGE + "<!--relay-->" }), direct: () => ({ status: 200, text: PAGE + "<!--direct-->" }) });
  const r = await collect({ ...h.base, io: h.io, route: trial(["direct", "relay"]) });
  assert.deepEqual(h.events.slice(0, 4), ["direct", "nap2000", "relay", "nap2000"]);
  assert.equal(h.calls.direct.length, 1);
  assert.equal(h.calls.relay.length, TOTAL);
  assert.deepEqual(r.attempt.route.firstPage, { direct: 200, relay: 200 });
  assert.equal(r.attempt.requests, TOTAL + 1);
  assert.equal(r.pages, TOTAL);
  const raw = gunzipSync(readFileSync(join(h.rawDir, "Slug0-top.html.gz"))).toString();
  assert.match(raw, /<!--direct-->/);
  assert.ok(noAdjacentRequests(h.events));
});

test("trial, relay refused and direct answers: the rest direct, page 1 not asked a third time", async () => {
  const h = harness({ relay: () => ({ status: 403, text: "" }) });
  const r = await collect({ ...h.base, io: h.io, route: trial(["relay", "direct"]) });
  assert.equal(h.calls.relay.length, 1);
  assert.deepEqual(h.calls.direct.map((c) => c.url), URLS);
  assert.equal(r.pages, TOTAL);
  assert.equal(r.attempt.status, "ok");
  assert.deepEqual(r.attempt.route.firstPage, { relay: 403, direct: 200 });
});

test("trial, direct refused and relay answers: the rest through the relay, direct set aside", async () => {
  const h = harness({ direct: () => ({ status: 403, text: "" }) });
  const r = await collect({ ...h.base, io: h.io, route: trial(["relay", "direct"]) });
  assert.equal(h.calls.direct.length, 1);
  assert.equal(h.calls.relay.length, TOTAL);
  assert.equal(r.attempt.status, "ok");
  assert.deepEqual(r.attempt.route.firstPage, { relay: 200, direct: 403 });
  assert.match(r.attempt.route.perRoute.direct.setAside, /before serving any page/);
});

test("trial, both refused, whichever asked first: the relay is set aside and direct keeps today's 5-denial rule", async () => {
  for (const order of [["relay", "direct"], ["direct", "relay"]]) {
    const h = harness({ relay: () => ({ status: 403, text: "" }), direct: () => ({ status: 403, text: "" }) });
    const r = await collect({ ...h.base, io: h.io, route: trial(order) });
    assert.equal(h.calls.relay.length, 1, order.join());
    assert.equal(h.calls.direct.length, BLOCK_ABORT_AFTER, order.join());
    // D4: five DISTINCT pages, page 1 asked once on each route (never a third time), as today's direct stop
    assert.deepEqual(h.calls.direct.map((c) => c.url), URLS.slice(0, BLOCK_ABORT_AFTER), order.join());
    assert.equal(r.attempt.pagesTried, BLOCK_ABORT_AFTER);
    assert.equal(r.attempt.status, "refused");
    assert.deepEqual(r.attempt.route.firstPage, { relay: 403, direct: 403 });
    assert.equal(h.sink.rows.length, 0);
  }
});

test("the collect deadline still stops a routed scrape, with the pages read so far kept", async () => {
  const ac = new AbortController();
  const h = harness({ relay: (url, n) => { if (n === 3) ac.abort(); return { status: 200, text: PAGE }; } });
  const r = await collect({ ...h.base, io: h.io, route: relayRoute, signal: ac.signal });
  assert.equal(r.pages, 3);
  assert.equal(r.attempt.status, "partial");
  assert.match(r.attempt.stopped, /collect deadline after 3 of 18/);
});

test("a relay route with no relay fetcher wired is an error, not a silent direct scrape", async () => {
  const h = harness();
  await assert.rejects(collect({ ...h.base, io: { fetchText: h.io.fetchText, sleep: h.io.sleep }, route: relayRoute }), /no relay fetcher/);
  assert.equal(h.calls.direct.length, 0);
});
