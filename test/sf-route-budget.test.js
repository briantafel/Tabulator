/* Relay trial, round 2 (second independent review, 2026-12-21): the routed scrape against the scenarios that broke it,
 * end to end through the REAL relay client and the REAL Worker code, with a fake paid site behind both routes. Asserts
 * paid-site request counts, the hard budget (pages + PAID_SLACK), strict pacing (a pause before every request after the
 * first, whatever the route) and elapsed virtual time. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { collect, PAID_SLACK, ROUTE_SLACK, RELAY_FAULT_MAX, RELAY_DENIED_MAX, BLOCK_ABORT_AFTER, DIRECT_RETRY_MAX, DIRECT_RETRIES_PER_PAGE } from "../scripts/archive/snow-forecast.js";
import { world, ok, always, relayOnly, relayRoute, trialRoute, check as checkW, CHALLENGE, REQ_MS } from "./sf-world.js";

/* Round 3: the budget is pages + 20 route extras + 40 direct retries (written out in sf-world.js check); the elapsed
   virtual time is every request plus every pause. */
function check(w, r, route) {
  const req = checkW(w, r, route);
  assert.equal(PAID_SLACK, 60);
  const naps = w.events.filter((e) => e.startsWith("nap")).reduce((n, e) => n + Number(e.slice(3)), 0);
  assert.ok(w.clock() >= req * REQ_MS + naps - 1e-9, `${route.mode}: elapsed virtual time`);
  return req;
}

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
  assert.equal(r.attempt.route.routeExtras, RELAY_FAULT_MAX);
});

test("relay blocked mid-run then a direct 503 storm: the budget holds, the attempt stops loudly, nothing invented", async () => {
  const site = (route, n) => (route === "relay-pre" ? null : route === "relay" ? (n <= 10 ? ok : { status: 403, body: "" }) : { status: 503, body: "" });
  const w = world(site);
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  const req = check(w, r, relayRoute);
  assert.equal(r.pages, 10);
  assert.equal(r.attempt.route.directRetries, DIRECT_RETRY_MAX, "transient direct failures are asked again for at most DIRECT_RETRY_MAX requests");
  // relay: 10 ok + RELAY_DENIED_MAX refused (each asked direct at once); direct: those + pages 14-357 + 40 retries
  assert.equal(w.hits.relay, 10 + RELAY_DENIED_MAX);
  assert.equal(req, 10 + RELAY_DENIED_MAX + RELAY_DENIED_MAX + (357 - 10 - RELAY_DENIED_MAX) + DIRECT_RETRY_MAX);
  assert.ok(req <= 357 + PAID_SLACK);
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

/* Each kind of extra request has its own pool. Route extras (ROUTE_SLACK): the trial's second leg (1) and the relay's
   fallbacks to direct (each relay refusal or fault before it is set aside: at most RELAY_FAULT_MAX, RELAY_DENIED_MAX of them
   refusals), plus one per slug the site 404s (its first tier, checked on direct): 1 + 5 = 6, leaving 14 for renamed slugs
   before the pool, not the hard budget, refuses more. Direct retries: DIRECT_RETRY_MAX, at most DIRECT_RETRIES_PER_PAGE per
   page, as today's fetchText (2 retries). The hard budget is the backstop. */
test("the extra-request pools: route extras fit in ROUTE_SLACK with room, direct retries as today's per-page limit", () => {
  assert.equal(ROUTE_SLACK, 20);
  assert.equal(DIRECT_RETRY_MAX, 40);
  assert.equal(DIRECT_RETRIES_PER_PAGE, 2);
  assert.equal(PAID_SLACK, ROUTE_SLACK + DIRECT_RETRY_MAX);
  assert.ok(RELAY_DENIED_MAX <= RELAY_FAULT_MAX);
  assert.ok(1 + RELAY_FAULT_MAX + 10 <= ROUTE_SLACK, "route caps leave room for 10 renamed slugs");
  assert.ok(BLOCK_ABORT_AFTER >= RELAY_DENIED_MAX);
});
