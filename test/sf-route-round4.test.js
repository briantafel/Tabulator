/* Relay trial, round 4 (independent verifier on round 3, 2026-12-21): M1, M2, L2, L4. M1/M2/L4 written before the fixes and
 * seen failing on round 3's code (commit 72bbd610); the L2 tests pin behaviour round 3 already had, and kill the two mutants
 * the verifier named. End to end through the real relay client and the real Worker code (test/sf-world.js). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import * as sf from "../scripts/archive/snow-forecast.js";
import * as rt from "../scripts/archive/sf-route.js";
import * as rep from "../scripts/archive/sf-route-report.js";
import { world, ok, relayOnly, relayRoute, trialRoute, check, CHALLENGE } from "./sf-world.js";

const { collect, ROUTE_SLACK, DIRECT_RETRY_MAX, RELAY_DENIED_MAX, RATE_LIMIT_WAIT_MS } = sf;
const { routeAnnotations, routeFailure, routeProblemLines, prevRelayFailed } = rt;
const { refusalTable, formatTable, routeSummary } = rep;
const flagSet = rt.prevRelayFailedFlag ?? (() => { throw new Error("prevRelayFailedFlag is missing"); });
const ROOT = new URL("..", import.meta.url).pathname;
const denied = { status: 403, body: "" };
const manifestOf = (r, route) => ({ fetchedAt: "2026-12-23T06:45:00Z", collect: { complete: true }, paidSourceRoute: { ...route }, sources: { "snow-forecast": { ok: r.ok, attempt: r.attempt } } });

/* ---- M1: a relay that serves page 1 and is refused later is a refusal in the rate and the pair ---- */
test("M1: trial, relay serves page 1 then refuses pages 2-4 (set aside, ::warning): counted as refused, not served, in the rate and the pair", async () => {
  const w = world(relayOnly((n) => (n === 1 ? ok : denied)));
  const r = await collect({ ...w.base, io: w.io, route: trialRoute });
  assert.equal(r.pages, 357);
  assert.equal(w.hits.relay, 1 + RELAY_DENIED_MAX, "relay asked page 1, then pages 2-4");
  assert.match(r.attempt.route.perRoute.relay.setAside ?? "", /access-denied/);
  assert.deepEqual(r.attempt.route.firstPage, { relay: 200, direct: 200 }, "the first page alone says 'served'");
  const ann = routeAnnotations({ route: trialRoute, attempt: r.attempt });
  assert.ok(ann.some((l) => l.startsWith("::warning title=archive relay::the relay was set aside for the site's answers")), ann.join("\n"));
  const m = manifestOf(r, trialRoute);
  const t = refusalTable([m]);
  assert.deepEqual(t.per.relay, { attempts: 1, refused: 1 }, "round 3 counted this run as relay served, no refusal");
  assert.deepEqual(t.per.direct, { attempts: 1, refused: 0 });
  assert.equal(t.paired.relayOnlyRefused, 1);
  assert.equal(t.paired.bothOk, 0);
  assert.equal(t.refusedAfterServing.relay, 1);
  // the first-page-only pairing is still reported, on its own line, with its definition
  assert.equal(t.firstPagePaired.bothOk, 1);
  const text = formatTable(t);
  assert.match(text, /refused after serving the first page[^\n]*relay 1/i);
  assert.match(text, /first page only[^\n]*both ok 1/i);
  assert.equal(prevRelayFailed(m), true);
});

test("M1: relay faults after serving stay faults (D2): not a refusal, reported on their own line", async () => {
  // the Worker itself is unreachable on pages 2-4: 3 relay faults in a row, set aside as the relay's own fault
  const w = world((route, n, page) => (route === "relay-pre" ? (page >= 2 && page <= 4 ? "unreachable" : null) : ok));
  const r = await collect({ ...w.base, io: w.io, route: trialRoute });
  assert.match(r.attempt.route.relayProblem ?? "", /relay faults in a row/);
  const t = refusalTable([manifestOf(r, trialRoute)]);
  assert.deepEqual(t.per.relay, { attempts: 1, refused: 0 });
  assert.equal(t.paired.bothOk, 1);
  assert.equal(t.faultedAfterServing.relay, 1);
  assert.match(formatTable(t), /faulted after serving the first page[^\n]*relay 1/i);
});

test("M1: a challenge page after serving counts as a refusal, as it does on the first page (D2's 200-unparsed)", async () => {
  const w = world(relayOnly((n) => (n === 1 ? ok : { status: 200, body: CHALLENGE })));
  const r = await collect({ ...w.base, io: w.io, route: trialRoute });
  const t = refusalTable([manifestOf(r, trialRoute)]);
  assert.deepEqual(t.per.relay, { attempts: 1, refused: 1 });
  assert.equal(t.paired.relayOnlyRefused, 1);
});

test("M1: the same rule for both routes and for relay mode: a later refusal on the measured route counts; fallback legs stay out", () => {
  const mk = (mode, route) => ({ fetchedAt: "2026-12-23T06:45:00Z", sources: { "snow-forecast": { attempt: { status: "ok", pagesTried: 357, route: { mode, ...route } } } } });
  const t = refusalTable([
    mk("relay", { firstPage: { relay: 200 }, perRoute: { relay: { requests: 357, denials: 2, httpStatuses: { 200: 355, 403: 2 } } } }),
    mk("relay", { firstPage: { relay: 200, direct: 403 }, perRoute: { relay: { requests: 357, faults: 1, httpStatuses: { 200: 356, "relay-error": 1 } }, direct: { requests: 1, denials: 1, httpStatuses: { 403: 1 } } } }),
    mk("direct", { firstPage: { direct: 200 }, refusals: [{ route: "direct", status: 403, page: 40 }] }),
    mk("direct", { firstPage: { direct: 200 }, refusals: [] }),
  ]);
  assert.deepEqual(t.per.relay, { attempts: 2, refused: 1 });
  assert.deepEqual(t.per.direct, { attempts: 2, refused: 1 });
  assert.equal(t.conditional.direct, 1, "relay mode's direct fallback leg is still left out");
  assert.deepEqual(t.refusedAfterServing, { relay: 1, direct: 1 });
});

/* ---- M2: an exhausted pool is loud ---- */
function m2World() {
  const once = new Set();
  return world((route, n, page) => {
    if (route === "relay-pre") return null;
    if (route === "relay") return denied;
    if (page >= 2 && page <= 61 && !once.has(page)) { once.add(page); return { status: 503, body: "" }; }
    return ok;
  });
}

test("M2: relay refused on page 1, 60 direct pages answer 503 once: the 40-retry pool runs out, 20 pages lost, LOUD (::error, red, summary, manifest)", async () => {
  const w = m2World();
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 337);
  assert.equal(r.attempt.route.directRetries, DIRECT_RETRY_MAX);
  check(w, r, relayRoute);
  const ex = r.attempt.route.poolExhausted;
  assert.ok(ex, "round 3 wrote no pool record: 337/357, green, no annotation");
  assert.equal(ex.directRetries.refused, 20);
  assert.equal(ex.directRetries.size, DIRECT_RETRY_MAX);
  assert.equal(ex.pagesLost, 20);
  assert.equal(ex.routeExtras, undefined, "the route pool did not run out");
  const ann = routeAnnotations({ route: relayRoute, attempt: r.attempt });
  const err = ann.find((l) => l.startsWith("::error title=archive paid budget::"));
  assert.ok(err, ann.join("\n"));
  assert.match(err, /direct-retry pool \(40\)/);
  assert.match(err, /20 extra request\(s\) refused/);
  assert.match(err, /20 page\(s\) lost/);
  assert.ok(routeFailure({ route: relayRoute, attempt: r.attempt }), "the run must end red");
  assert.match(routeSummary({ route: relayRoute, attempt: r.attempt }), /POOL EXHAUSTED[^\n]*direct-retry pool \(40\)[^\n]*20 page\(s\) lost/);
  const m = manifestOf(r, relayRoute);
  assert.ok(routeProblemLines(m).some((l) => /direct-retry pool \(40\)/.test(l)), "the workflow's fail step prints it too");
  assert.equal(prevRelayFailed(m), true, "the relay refused page 1: that, not the pool, sets the flag");
});

test("M2: the route-extras pool running out (renamed slugs) is loud too, and names that pool", async () => {
  const w = world((route, n, page) => (route === "relay-pre" ? null : page <= 75 ? { status: 404, body: "" } : ok));   // slugs 1-25
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.attempt.route.routeExtras, ROUTE_SLACK);
  const ex = r.attempt.route.poolExhausted;
  assert.ok(ex);
  assert.ok(ex.routeExtras.refused > 0);
  assert.equal(ex.routeExtras.size, ROUTE_SLACK);
  assert.equal(ex.directRetries, undefined);
  const ann = routeAnnotations({ route: relayRoute, attempt: r.attempt });
  assert.ok(ann.some((l) => /^::error title=archive paid budget::.*route-extras pool \(20\)/.test(l)), ann.join("\n"));
  assert.ok(routeFailure({ route: relayRoute, attempt: r.attempt }));
});

test("M2: no pool ran out → no budget error, no pool record, and the run is not made red by it", async () => {
  const w = world(relayOnly((n) => (n === 1 ? ok : n <= 4 ? denied : ok)));
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.attempt.route.poolExhausted, undefined);
  assert.equal(r.attempt.route.extrasRefusedByBudget, undefined);
  assert.ok(!routeAnnotations({ route: relayRoute, attempt: r.attempt }).some((l) => /paid budget/.test(l)));
  assert.equal(routeFailure({ route: relayRoute, attempt: r.attempt }), null);
});

test("M2 decision: an exhausted pool alone does NOT set prev_relay_failed; only the relay's own record does", () => {
  const clean = { requests: 357, pagesOk: 357, httpStatuses: { 200: 357 } };
  const m = (relay, extra = {}) => ({ collect: { complete: true }, sources: { "snow-forecast": { ok: false, attempt: { status: "partial", route: { mode: "relay", perRoute: { relay }, ...extra } } } } });
  const pool = { poolExhausted: { directRetries: { size: 40, refused: 20 }, pagesLost: 20 }, extrasRefusedByBudget: 20 };
  assert.equal(prevRelayFailed(m(clean, pool)), false);
  assert.equal(prevRelayFailed(m({ ...clean, denials: 1 }, pool)), true);
});

test("M2: the plan no longer says the source stops when the budget is reached", () => {
  const doc = readFileSync(join(ROOT, "claude/plan-snowforecast-relay-trial-2026-12-21.md"), "utf8");
  assert.doesNotMatch(doc, /If the budget is reached, the source stops: `::error`, a red run/);
});

/* ---- L2: pins ---- */
test("L2a: a 429 that arrives THROUGH the relay makes the next request (its direct fallback) wait 60 s", async () => {
  const w = world(relayOnly((n) => (n === 5 ? { status: 429, body: "" } : ok)));
  const r = await collect({ ...w.base, io: w.io, route: relayRoute });
  assert.equal(r.pages, 357);
  let seen = 0;
  const i = w.events.findIndex((e) => e === "relay" && ++seen === 5);
  assert.ok(i > 0);
  assert.equal(w.events[i + 1], `nap${RATE_LIMIT_WAIT_MS}`);
  assert.equal(w.events[i + 2], "direct", "the paused request is the page's direct fallback");
  check(w, r, relayRoute);
});

for (const [name, dAns] of [["403", denied], ["503", { status: 503, body: "" }]]) {
  test(`L2b: relay 404 while direct answers ${name}: undecided (not the site's 404): the slug's other tiers still go relay, prevRelayFailed = 1`, async () => {
    // relay serves pages 1-3; page 4 (slug 1, top): relay 404, direct ${name}
    const w = world((route, n, page) => (route === "relay-pre" ? null : page === 4 ? (route === "relay" ? { status: 404, body: "" } : dAns) : ok));
    const r = await collect({ ...w.base, io: w.io, route: relayRoute });
    const relay = r.attempt.route.perRoute.relay;
    assert.equal(relay.notFound, undefined, "not counted as the site's 404");
    assert.equal(w.hits.relay, 357, "pages 5 and 6 (same slug) still asked through the relay");
    assert.equal(prevRelayFailed(manifestOf(r, relayRoute)), true);
    check(w, r, relayRoute);
  });
}

/* ---- L4: ARCHIVE_PREV_RELAY_FAILED ---- */
test("L4: the prev-relay-failed flag is set by any value but 0 / empty / unset", () => {
  for (const v of ["1", "true", "TRUE", "yes", "1 ", " 1", "on", "2"]) assert.equal(flagSet(v), true, JSON.stringify(v));
  for (const v of ["0", "", undefined, null, " ", "0 ", " 0\n"]) assert.equal(flagSet(v), false, JSON.stringify(v));
});

test("L4: collect.js and archive.yml read the flag through that one rule", () => {
  const src = readFileSync(join(ROOT, "scripts/archive/collect.js"), "utf8");
  assert.match(src, /prevRelayFailed: prevRelayFailedFlag\(process\.env\.ARCHIVE_PREV_RELAY_FAILED\)/);
  assert.doesNotMatch(src, /ARCHIVE_PREV_RELAY_FAILED === "1"/);
  const y = YAML.parse(readFileSync(join(ROOT, ".github/workflows/archive.yml"), "utf8"));
  const s = y.jobs.archive.steps.find((x) => x.name === "Start a later Snow-Forecast retry");
  assert.doesNotMatch(s.run, /PREV_RELAY_FAILED:-0\}" = "1"/);
});

const jqOk = (() => { try { execFileSync("jq", ["--version"]); return true; } catch { return false; } })();
test("L4: the workflow's retry step carries an earlier 'true' / 'yes' / '1 ' on as prev_relay_failed=1, even with a clean relay this attempt", { skip: !jqOk && "jq not installed here" }, () => {
  const y = YAML.parse(readFileSync(join(ROOT, ".github/workflows/archive.yml"), "utf8"));
  const s = y.jobs.archive.steps.find((x) => x.name === "Start a later Snow-Forecast retry");
  const clean = { collect: { complete: true }, sources: { "snow-forecast": { ok: false, attempt: { status: "failed", route: { mode: "relay", perRoute: { relay: { requests: 357, pagesOk: 357, httpStatuses: { 200: 357 } } } } } } } };
  for (const [prev, want] of [["true", 1], ["yes", 1], ["1 ", 1], ["TRUE", 1], ["0", 0], ["", 0]]) {
    const dir = mkdtempSync(join(tmpdir(), "rr4-"));
    try {
      mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
      symlinkSync(join(ROOT, "scripts"), join(dir, "scripts"));
      symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
      writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify(clean));
      writeFileSync(join(dir, "bin", "gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\nif [ "$1" = api ]; then echo '{"workflow_runs":[]}'; fi\n`);
      chmodSync(join(dir, "bin", "gh"), 0o755);
      const res = spawnSync("bash", ["-e", "-o", "pipefail", "-c", s.run], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, CUR: "0", REPO: "o/r", SELF: "1", PREV_RELAY_FAILED: prev } });
      let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
      assert.match(calls, new RegExp(`-f prev_relay_failed=${want}\\b`), `${JSON.stringify(prev)}: ${calls}${res.stderr}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("L4: sf-route-cli.js flag prints 1 or 0 by the same rule", () => {
  for (const [v, want] of [["true", "1"], ["1 ", "1"], ["0", "0"], ["", "0"]]) {
    const out = execFileSync("node", [join(ROOT, "scripts/archive/sf-route-cli.js"), "flag", v], { encoding: "utf8" }).trim();
    assert.equal(out, want, JSON.stringify(v));
  }
});

/* ---- L3 (trivial part): more separators scrubbed; the known gaps are documented, not claimed ---- */
test("L3: '/', '+', %20, &nbsp; and the numeric dash entities between the words are scrubbed", () => {
  for (const t of ["snow/forecast", "snow+forecast", "snow%20forecast", "snow&nbsp;forecast", "snow&#160;forecast", "snow&#8211;forecast", "snow&#x2013;forecast", "snow&#8209;forecast", "Snow-Forecast.com"]) {
    assert.doesNotMatch(rt.scrubPaid(t), /snow/i, t);
  }
});
