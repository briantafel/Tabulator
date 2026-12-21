/* Relay trial, round 2 (second independent review, 2026-12-21): the routed scrape against the scenarios that broke it,
 * end to end through the REAL relay client and the REAL Worker code, with a fake paid site behind both routes. Asserts
 * paid-site request counts, the hard budget (pages + PAID_SLACK), strict pacing (a pause before every request after the
 * first, whatever the route) and elapsed virtual time. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, PAID_SLACK, RELAY_FAULT_MAX, BLOCK_ABORT_AFTER, DIRECT_RETRY_MAX } from "../scripts/archive/snow-forecast.js";
import { makeRelayFetch } from "../scripts/archive/sf-route.js";
import { handle } from "../workers/sf-relay/index.js";
import { buildPage } from "./sf-fixture.js";

const PAGE = buildPage();
const CHALLENGE = "<html><title>Just a moment...</title><body>Checking your browser</body></html>";
const TOKEN = "x".repeat(40);
const REQ_MS = 300;   // virtual time one request takes
const resortsN = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, slugs: [`Slug${i}`], tz: "America/Denver" }));

/* site(route, n, url) → { status, body } or "unreachable" (relay only: the Worker cannot reach anything). n counts that
   route's requests from 1. Direct goes through a fetchText-like single shot (the collector asks retries: 0). */
function world(site, { pages = 357 } = {}) {
  let clock = 0;
  const hits = { relay: 0, direct: 0 }, workerCalls = { n: 0 }, events = [];
  const siteFetch = (route) => async (url) => {
    hits[route]++; clock += REQ_MS; events.push(route);
    const a = site(route, hits[route], url);
    return new Response(a.body ?? "", { status: a.status, headers: a.headers ?? {} });
  };
  const workerFetch = async (u, init) => {
    workerCalls.n++;
    const a = site("relay-pre", workerCalls.n);   // lets a scenario make the Worker itself fail before the site
    if (a === "unreachable") { clock += REQ_MS; events.push("relay-x"); return new Response("relay: x", { status: 502, headers: { "x-relay-error": "upstream-unreachable" } }); }
    return handle(new Request(u, init), { RELAY_TOKEN: TOKEN }, { fetch: siteFetch("relay") });
  };
  const relayFetch = makeRelayFetch({ url: "https://relay.example.workers.dev", token: TOKEN, fetch: workerFetch });
  const direct = siteFetch("direct");
  const fetchText = async (url, opts) => {
    assert.equal(opts.retries, 0, "routed direct requests are single-shot");
    const res = await direct(url);
    const text = await res.text();
    if (res.status >= 400 && res.status < 500 && res.status !== 429) return { status: res.status, text };
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return { status: res.status, text };
  };
  const sink = { rows: 0, pages: new Set(), write(row) { this.rows++; this.pages.add(`${row.station_id}/${row.tier ?? "mid"}`); } };
  const io = { fetchText, relayFetch, sleep: async (ms) => { clock += ms; events.push(`nap${ms}`); } };
  const base = { resorts: resortsN(Math.ceil(pages / 3)), sink, rawDir: mkdtempSync(join(tmpdir(), "sfb-")), fetchedAt: "2026-12-19T06:45:00Z", runId: "t", log: () => {} };
  return { io, base, hits, events, clock: () => clock, sink };
}

const ok = { status: 200, body: PAGE };
const always = (a) => (route) => (route === "relay-pre" ? null : a);
const relayOnly = (relayAns) => (route, n) => (route === "relay-pre" ? null : route === "relay" ? (typeof relayAns === "function" ? relayAns(n) : relayAns) : ok);

function check(w, r, { mode }) {
  const total = r.total, req = w.hits.relay + w.hits.direct + w.events.filter((e) => e === "relay-x").length;
  assert.equal(r.attempt.requests, req, "the attempt counts every request");
  // the budget is pages + 20, written out (not read back from the code under test)
  assert.equal(PAID_SLACK, 20);
  assert.equal(r.attempt.requestBudget, total + 20);
  assert.ok(req <= total + 20, `${mode}: ${req} requests > budget ${total + 20}`);
  // strict pacing: every request after the first is preceded by a 2 s pause
  const reqIdx = w.events.map((e, i) => (e.startsWith("nap") ? -1 : i)).filter((i) => i >= 0);
  for (const i of reqIdx.slice(1)) assert.equal(w.events[i - 1], "nap2000", `${mode}: two requests without a pause`);
  assert.equal(w.clock(), req * REQ_MS + (req - 1) * 2000, `${mode}: elapsed virtual time`);
  return req;
}

const relayRoute = { mode: "relay", order: ["relay"] };
const trialRoute = { mode: "trial", order: ["relay", "direct"] };

/* The reviewer's three scenarios, in both modes: before round 2, relay mode on a 503 made 1071 paid requests (3 per page)
   and kept 0 pages; a challenge page kept 0/357 in trial; a 302 left the run partial. */
for (const [name, relayAns] of [["a 200 challenge page", { status: 200, body: CHALLENGE }], ["a 302", { status: 302, body: "", headers: { location: "https://www.snow-forecast.com/login" } }], ["a 503", { status: 503, body: "busy" }]]) {
  for (const route of [relayRoute, trialRoute]) {
    test(`${route.mode}: the site answers the relay with ${name}: relay set aside on page 1, every page kept direct, 358 requests`, async () => {
      const w = world(relayOnly(relayAns));
      const r = await collect({ ...w.base, io: w.io, route });
      assert.equal(r.pages, 357);
      assert.equal(r.attempt.status, "ok");
      assert.equal(w.hits.relay, 1);
      assert.equal(w.hits.direct, 357);
      assert.equal(check(w, r, route), 358);
      assert.ok(w.clock() <= 358 * REQ_MS + 357 * 2000);   // ~12.0 min virtual, the same pacing as a direct scrape
      assert.match(r.attempt.route.perRoute.relay.setAside, /before serving any page/);
      assert.equal(r.attempt.route.relayProblem, undefined, "the site's answer is a measurement, not a relay fault");
    });
  }
}

test("trial: the relay's challenge page is recorded as 200-unparsed (the report counts it as refused) and the direct body is kept", async () => {
  const w = world(relayOnly({ status: 200, body: CHALLENGE }));
  const r = await collect({ ...w.base, io: w.io, route: trialRoute });
  assert.deepEqual(r.attempt.route.firstPage, { relay: "200-unparsed", direct: 200 });
  assert.equal(r.attempt.route.perRoute.relay.httpStatuses.unparsed, 1);
});

test("an intermittent relay (every other page fails after it has served) is set aside after RELAY_FAULT_MAX faults", async () => {
  // relay-pre: the Worker itself is unreachable on every even call after the first two
  const site = (route, n) => (route === "relay-pre" ? (n > 2 && n % 2 === 0 ? "unreachable" : null) : ok);
  const w = world(site);
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  assert.equal(r.attempt.route.perRoute.relay.faults, RELAY_FAULT_MAX);
  assert.match(r.attempt.route.relayProblem, new RegExp(`${RELAY_FAULT_MAX} relay faults in this attempt`));
  const req = check(w, r, relayRoute);
  assert.equal(req, 357 + RELAY_FAULT_MAX);   // each fault cost one extra request (its page asked direct)
});

test("relay blocked mid-run then a direct 503 storm: the budget holds, the attempt stops loudly, nothing invented", async () => {
  const site = (route, n) => (route === "relay-pre" ? null : route === "relay" ? (n <= 10 ? ok : { status: 403, body: "" }) : { status: 503, body: "" });
  const w = world(site);
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  const req = check(w, r, relayRoute);
  assert.ok(req <= 357 + PAID_SLACK);
  assert.equal(r.pages, 10);
  assert.equal(r.attempt.route.directRetries, 10, "transient direct failures are asked again for at most DIRECT_RETRY_MAX pages");
  assert.equal(req, 10 + 5 + 347 + 10);   // relay: 10 ok + 5 denied; direct: pages 11-357 (the 5 denied ones re-asked first) + 10 retries = 372
  assert.equal(w.sink.rows > 0, true);
  assert.notEqual(r.attempt.status, "ok");
  assert.equal(r.ok, false);
});

test("both routes refused: 1 relay + today's 5 direct, 5 distinct pages", async () => {
  const w = world(always({ status: 403, body: "" }));
  for (const route of [relayRoute, trialRoute]) {
    const v = world(always({ status: 403, body: "" }));
    const r = await collect({ ...v.base, io: v.io, route });
    assert.equal(v.hits.relay, 1, route.mode);
    assert.equal(v.hits.direct, BLOCK_ABORT_AFTER, route.mode);
    assert.equal(r.attempt.status, "refused");
    assert.equal(r.attempt.pagesTried, BLOCK_ABORT_AFTER);
    check(v, r, route);
  }
  assert.equal(w.hits.direct, 0);
});

test("all good: relay mode 357 requests, trial 358, nothing extra", async () => {
  for (const [route, want] of [[relayRoute, 357], [trialRoute, 358]]) {
    const w = world(always(ok));
    const r = await collect({ ...w.base, io: w.io, route });
    assert.equal(r.pages, 357);
    assert.equal(check(w, r, route), want);
  }
});

/* Every mode, random answers per request (seeded): the budget and the pacing hold whatever the site and the relay do. */
test("fuzz: 80 random worlds per mode never exceed the budget or the pacing, and never write rows for a page not served", async () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const answers = [ok, ok, ok, { status: 403, body: "" }, { status: 503, body: "" }, { status: 302, body: "" }, { status: 200, body: CHALLENGE }, { status: 404, body: "" }, { status: 429, body: "" }];
  for (const route of [relayRoute, trialRoute]) {
    for (let k = 0; k < 80; k++) {
      const bias = rnd();
      const site = (who) => {
        if (who === "relay-pre") return rnd() < bias * 0.2 ? "unreachable" : null;
        return rnd() < bias ? answers[Math.floor(rnd() * answers.length)] : ok;
      };
      const w = world(site, { pages: 30 });
      const r = await collect({ ...w.base, io: w.io, route });
      check(w, r, route);
      assert.ok(r.pages <= 30);
      assert.equal(w.sink.pages.size, r.pages, "rows only for pages served, every served page has rows");
    }
  }
});

/* Each kind of extra request has its own cap, and together they fit inside the slack: the trial's second leg (1), relay faults
   (each asked direct: at most RELAY_FAULT_MAX, or RELAY_FAULT_MAX - 1 followed by one re-asked denial streak of
   BLOCK_ABORT_AFTER), direct retries (DIRECT_RETRY_MAX): 1 + 9 + 10 = 20. The budget check is the backstop
   if any of these is ever raised. */
test("the extra-request caps fit inside PAID_SLACK", () => {
  assert.equal(DIRECT_RETRY_MAX, 10);
  // The relay is set aside once: by its 5th fault (5 fallbacks) or by a 5-denial streak after at most 4 faults (4 + 5 = 9).
  assert.ok(1 + Math.max(RELAY_FAULT_MAX, RELAY_FAULT_MAX - 1 + BLOCK_ABORT_AFTER) + DIRECT_RETRY_MAX <= PAID_SLACK, "caps exceed the slack");
});
