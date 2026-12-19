import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { phase, PHASE_BUDGETS_MS, TAIL_MARGIN_MS, STEP_LIMIT_MS, PER_ATTEMPT_MS, TRIES, PAUSE_MS } from "../scripts/season/phase.js";
import { awdbFetch, awdbBudget, TOTAL_BUDGET_MS, AWDB_TIMEOUT_MS, AWDB_WAITS_MS } from "../scripts/season/awdb-fetch.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wfOf = (name, job) => parse(read(`../.github/workflows/${name}`)).jobs[job];

/* A fake clock: fetches that "stall" cost their full timeout, pauses cost their length. */
function clock() { let t = 0; return { now: () => t, advance: (ms) => { t += ms; }, get t() { return t; } }; }
const stalled = (c, log = []) => async (u, o) => { log.push({ at: c.t, timeoutMs: o.timeoutMs, retries: o.retries }); c.advance(o.timeoutMs); throw new Error("fetch failed (timeout)"); };

test("worst-case table: every phase budget is stated, and AWDB + tail + margin fits the 11-minute Build step", () => {
  const rows = Object.entries(PHASE_BUDGETS_MS);
  const total = rows.reduce((a, [, ms]) => a + ms, 0);
  console.log("  [worst case] " + rows.map(([k, ms]) => `${k} ${ms / 1000} s`).join(" + ") + ` = ${total / 1000} s; + margin ${TAIL_MARGIN_MS / 1000} s = ${(total + TAIL_MARGIN_MS) / 1000} s; step limit ${STEP_LIMIT_MS / 1000} s`);
  assert.deepEqual(Object.keys(PHASE_BUDGETS_MS), ["awdb", "onthesnow", "avalanche", "cpc", "enso"]);
  assert.equal(PHASE_BUDGETS_MS.awdb, TOTAL_BUDGET_MS, "the AWDB budget IS the awdbBudget (stations call included)");
  assert.equal(total, 585_000);
  assert.ok(total + TAIL_MARGIN_MS < STEP_LIMIT_MS, `${total + TAIL_MARGIN_MS} ms must be under ${STEP_LIMIT_MS} ms`);
  const wf = wfOf("season.yml", "season");
  assert.equal(wf.steps.find((s) => /Build public/.test(s.name))["timeout-minutes"] * 60_000, STEP_LIMIT_MS);
  // normal run (2026-12-19 logs) is far inside every budget: AWDB ~70 s, onthesnow ~100 s, avalanche ~27 s, CPC ~15 s, ENSO <1 s
  const normal = { awdb: 70_000, onthesnow: 100_000, avalanche: 27_000, cpc: 15_000, enso: 1_000 };
  for (const [k, ms] of Object.entries(normal)) assert.ok(ms < PHASE_BUDGETS_MS[k], `${k}: a normal run must not be cut short`);
  // per-request caps
  assert.ok(PER_ATTEMPT_MS * TRIES + PAUSE_MS < PHASE_BUDGETS_MS.enso + 30_000);
  assert.equal(TRIES, 2);
});

test("season.yml: every step has its own limit; the longest failure chains stay under the 15-minute job limit; issue step still runs on failure/cancel", () => {
  const wf = wfOf("season.yml", "season");
  const lim = (re) => (wf.steps.find((s) => re.test(s.name ?? "")) ?? {})["timeout-minutes"];
  const [build, commit, redeploy, issue] = [lim(/Build public/), lim(/Commit season/), lim(/Redeploy/), lim(/Open an issue/)];
  for (const [n, v] of Object.entries({ build, commit, redeploy, issue })) assert.ok(v > 0, `${n} needs timeout-minutes`);
  const buildWorstMin = (PHASE_BUDGETS_MS.awdb + PHASE_BUDGETS_MS.onthesnow + PHASE_BUDGETS_MS.avalanche + PHASE_BUDGETS_MS.cpc + PHASE_BUDGETS_MS.enso + TAIL_MARGIN_MS) / 60_000;
  const job = wf["timeout-minutes"];
  assert.equal(job, 15);
  assert.ok(build + issue < job, "build times out -> commit and redeploy skipped -> issue");
  assert.ok(buildWorstMin + commit + redeploy + issue < job, `${buildWorstMin} + ${commit} + ${redeploy} + ${issue} must be under ${job}`);
  assert.match(wf.steps.find((s) => /Open an issue/.test(s.name)).if, /^\(failure\(\) \|\| cancelled\(\)\)/);
  for (const s of wf.steps.filter((s) => s.run)) assert.ok(s["timeout-minutes"], `step "${s.name}" has no limit`);
});

test("pages.yml: the build job and every build step have limits (a hung step ends RED so the alert job fires); normal run is far inside them", () => {
  const b = wfOf("pages.yml", "build");
  assert.equal(b["timeout-minutes"], 15);
  const total = b.steps.reduce((a, s) => a + (s["timeout-minutes"] ?? 0), 0);
  assert.ok(b.steps.every((s) => s["timeout-minutes"] > 0), "every step needs its own limit");
  assert.ok(total <= 14, `step limits sum to ${total} min, must stay under the 15-min job limit`);
  // measured on 40 successful runs (2026-12-19): build job 39-75 s, longest step (npm test) ~20 s; the smallest limit is 60 s per quick step, 3 min for npm ci/test
  const lim = (re) => b.steps.find((s) => re.test(s.name ?? s.run ?? s.uses ?? ""))["timeout-minutes"];
  assert.ok(lim(/npm test/) * 60 >= 20 * 5 && lim(/npm ci/) >= 3);
  const alert = wfOf("pages.yml", "alert");
  assert.match(alert.if, /needs\.build\.result == 'failure'/);
  assert.doesNotMatch(read("../.github/workflows/pages.yml"), /\$\{\{[^}]*[-+*/][^}]*\d[^}]*\}\}/, "no arithmetic inside ${{ }}");
});

test("static guard: build.js makes no network call or sleep outside a phase budget", () => {
  const src = read("../scripts/season/build.js").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
  assert.doesNotMatch(src, /\bfetchText\(/);
  assert.doesNotMatch(src, /[^.\w]sleep\(/);
  assert.doesNotMatch(src, /\bfetch\(/);
  for (const k of ["avalanche", "cpc", "enso", "onthesnow"]) assert.match(src, new RegExp(`phase\\("${k}", PHASE_BUDGETS_MS\\.${k}\\)`), k);
  assert.match(src, /awdbBudget\(\{ totalMs: PHASE_BUDGETS_MS\.awdb \}\)/);
  assert.match(src, /awdbFetch\(`\$\{API\}\/stations\?stationTriplets=\*:\*:SNTL`, \{ budget \}\)/, "the stations call counts in the AWDB budget");
  assert.match(src, /awdbFetch\(`\$\{API\}\/data\?\$\{q\}`, \{ budget \}\)/);
});

test("AWDB, everything stalled (fake clock): stations call + chunks never pass 300 s; chunk 3 cannot start at 510 s", async () => {
  const c = clock(); const seen = [];
  const budget = awdbBudget({ now: c.now });
  const io = { budget, fetchText: stalled(c, seen), sleep: async (ms) => { c.advance(ms); }, log: () => {} };
  let err;
  try {
    await awdbFetch("https://x/stations", io);          // the stations call: 3 attempts of 45 s + 30 s + 90 s = 255 s alone
  } catch (e) { err = e; }
  assert.ok(err && /fetch failed/.test(err.message));
  assert.ok(c.t <= 255_000, `stations call alone took ${c.t}`);
  // old rule: a chunk could start at any time under 9 min. Now: whatever is left is shared, attempt by attempt.
  const t1 = c.t;
  await awdbFetch("https://x/data", io).catch(() => {});
  assert.ok(c.t <= TOTAL_BUDGET_MS, `total ${c.t} ms exceeded ${TOTAL_BUDGET_MS}`);
  for (const a of seen) assert.ok(a.at + a.timeoutMs <= TOTAL_BUDGET_MS, `an attempt at ${a.at} with timeout ${a.timeoutMs} ends past the budget`);
  assert.equal(budget.remainingMs(), 0);
  console.log(`  [awdb stalled] stations call ended at ${t1 / 1000} s, 1st chunk call at ${c.t / 1000} s (budget ${TOTAL_BUDGET_MS / 1000} s); attempts: ${seen.map((a) => `${a.at / 1000}+${a.timeoutMs / 1000}`).join(", ")}`);
});

test("AWDB: a 45 s timeout shrinks to what is left (remaining 10 s -> 10 s attempt); nothing is tried at 0 s left", async () => {
  const c = clock(); const seen = [];
  const budget = awdbBudget({ now: c.now, totalMs: 100_000 });
  c.advance(90_000);
  await awdbFetch("u", { budget, fetchText: stalled(c, seen), sleep: async (ms) => { c.advance(ms); }, log: () => {} }).catch(() => {});
  assert.deepEqual(seen.map((a) => a.timeoutMs), [10_000]);
  assert.equal(c.t, 100_000);
  seen.length = 0;
  await assert.rejects(awdbFetch("u", { budget, fetchText: stalled(c, seen), sleep: async () => {}, log: () => {} }), /budget spent/);
  assert.equal(seen.length, 0);
});

test("AWDB without a budget behaves exactly as before (3 tries, 45 s each)", async () => {
  const seen = [];
  await awdbFetch("u", { fetchText: async (u, o) => { seen.push(o); return { status: 200, text: "" }; }, sleep: async () => {}, log: () => {} });
  assert.deepEqual(seen, [{ timeoutMs: AWDB_TIMEOUT_MS, retries: 0 }]);
  assert.deepEqual(AWDB_WAITS_MS, [30_000, 90_000]);
});

/* Every secondary phase, all requests stalled, loop shaped like the build's (one request then a politeness pause, until done). */
test("each secondary phase with every request stalled ends at its budget, whatever the item count", async () => {
  const shapes = { onthesnow: { items: 65, pause: 1500 }, avalanche: { items: 54 + 20, pause: 500 }, cpc: { items: 180, pause: 0 }, enso: { items: 1, pause: 0 } };
  for (const [name, { items, pause }] of Object.entries(shapes)) {
    const c = clock(); const seen = [];
    const bud = phase(name, PHASE_BUDGETS_MS[name], { now: c.now, io: { fetchText: stalled(c, seen), sleep: async (ms) => { c.advance(ms); } } });
    let skipped = 0, failed = 0;
    for (let i = 0; i < items; i++) {
      if (bud.expired()) { skipped++; continue; }
      try { await bud.get("https://x/" + i); } catch { failed++; }
      await bud.sleep(pause);
    }
    assert.ok(c.t <= PHASE_BUDGETS_MS[name], `${name}: ${c.t} > ${PHASE_BUDGETS_MS[name]}`);
    for (const a of seen) assert.ok(a.timeoutMs <= PER_ATTEMPT_MS && a.retries === 0, name);
    console.log(`  [${name} stalled] ${items} items: ended at ${c.t / 1000} s of ${PHASE_BUDGETS_MS[name] / 1000} s budget; ${failed} failed loudly, ${skipped} skipped`);
  }
});

/* Real servers (real fetchText, real timers), with the clock shrunk by giving the phase tiny budgets. */
const serve = (handler) => new Promise((res) => { const hits = []; const srv = createServer((q, r) => { hits.push(Date.now()); handler(q, r); }); srv.listen(0, "127.0.0.1", () => res({ srv, hits, url: `http://127.0.0.1:${srv.address().port}/x` })); });

test("real stalled server: a 400 ms phase budget cuts the 20 s attempt short and ends the phase on time", async () => {
  const { srv, hits, url } = await serve(() => {});
  const t0 = Date.now(); const bud = phase("t", 400);
  try { await assert.rejects(bud.get(url)); } finally { srv.closeAllConnections?.(); srv.close(); }
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.equal(hits.length >= 1 && hits.length <= TRIES, true);
  assert.ok(bud.expired() || Date.now() - t0 >= 350);
});

test("real server answering 429: not retried, no 60 s / 120 s sleeps, one hit, fails loudly at once", async () => {
  const { srv, hits, url } = await serve((q, r) => { r.writeHead(429); r.end("slow down"); });
  const t0 = Date.now();
  try { await assert.rejects(phase("t", 60_000).get(url), /429/); } finally { srv.close(); }
  assert.equal(hits.length, 1);
  assert.ok(Date.now() - t0 < 1500);
});

test("real server answering 503: one retry after the pause, then fails; 404 comes back as a status, not a retry", async () => {
  const s5 = await serve((q, r) => { r.writeHead(503); r.end("x"); });
  try { await assert.rejects(phase("t", 60_000, { io: { sleep: async () => {} } }).get(s5.url), /503/); } finally { s5.srv.close(); }
  assert.equal(s5.hits.length, TRIES);
  const s4 = await serve((q, r) => { r.writeHead(404); r.end("no"); });
  try { assert.equal((await phase("t", 60_000).get(s4.url)).status, 404); } finally { s4.srv.close(); }
  assert.equal(s4.hits.length, 1);
});

test("real server that stalls its body: cut off by the attempt timeout", async () => {
  const { srv, url } = await serve((q, r) => { r.writeHead(200, { "Content-Length": "1000" }); r.write("abc"); });
  const t0 = Date.now();
  try { await assert.rejects(phase("t", 500, { io: { sleep: async () => {} } }).get(url)); } finally { srv.closeAllConnections?.(); srv.close(); }
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

test("phase pauses are cut to the time left", async () => {
  const c = clock(); const naps = [];
  const bud = phase("t", 1000, { now: c.now, io: { sleep: async (ms) => { naps.push(ms); c.advance(ms); } } });
  c.advance(800); await bud.sleep(1500); assert.deepEqual(naps, [200]); assert.ok(bud.expired());
});
