import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { phase, deadline, writeDegraded, PHASE_BUDGETS_MS, TAIL_MARGIN_MS, STEP_LIMIT_MS, PER_ATTEMPT_MS, TRIES, HARD_DEADLINE_MS, USABLE_MS, LATE_RESERVE_MS } from "../scripts/season/phase.js";
import { keptHistory, withHistory } from "../scripts/season/avalanche.js";
import { awdbFetch, awdbBudget, TOTAL_BUDGET_MS, AWDB_ATTEMPT_CAP_MS, AWDB_WAITS_MS } from "../scripts/season/awdb-fetch.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wfOf = (name, job) => parse(read(`../.github/workflows/${name}`)).jobs[job];

/* A fake clock: fetches that "stall" cost their full timeout, pauses cost their length. */
function clock() { let t = 0; return { now: () => t, advance: (ms) => { t += ms; }, get t() { return t; } }; }
const stalled = (c, log = []) => async (u, o) => { log.push({ at: c.t, timeoutMs: o.timeoutMs, retries: o.retries }); c.advance(o.timeoutMs); throw new Error("fetch failed (timeout)"); };

const FIXTURE = JSON.parse(read("./fixtures/season-run-durations.json")).runs;
const LATE = ["onthesnow", "avalanche", "cpc", "enso"];

test("shared deadline: the budgets, the Build step limit and the job chain are consistent (arithmetic printed)", () => {
  assert.equal(HARD_DEADLINE_MS, 510_000);
  assert.equal(USABLE_MS + TAIL_MARGIN_MS, HARD_DEADLINE_MS);
  assert.equal(PHASE_BUDGETS_MS.awdb, USABLE_MS - LATE_RESERVE_MS, "AWDB gets everything the later phases are not reserved");
  assert.equal(PHASE_BUDGETS_MS.awdb, TOTAL_BUDGET_MS, "the AWDB budget IS the awdbBudget (stations call included)");
  assert.deepEqual(Object.keys(PHASE_BUDGETS_MS), ["awdb", "onthesnow", "avalanche", "cpc", "enso"]);
  const wf = wfOf("season.yml", "season");
  const step = (re) => wf.steps.find((s) => re.test(s.name ?? s.uses ?? ""));
  const [checkout, setup, build, commit, redeploy, issue] = [/checkout/, /setup-node/, /Build public/, /Commit season/, /Redeploy/, /Open an issue/].map((re) => step(re)["timeout-minutes"]);
  const job = wf["timeout-minutes"];
  assert.equal(build * 60_000, STEP_LIMIT_MS);
  assert.ok(HARD_DEADLINE_MS < STEP_LIMIT_MS, "our own deadline fires before the step limit");
  const hang = checkout + setup + build + issue;                                  // build hangs to its step limit; commit/redeploy skipped
  const late = checkout + setup + HARD_DEADLINE_MS / 60_000 + commit + redeploy + issue; // build runs to the very end, then every later step runs to its limit
  console.log(`  [chain] hung build: ${checkout}+${setup}+${build}+${issue} = ${hang} min; slowest success path: ${checkout}+${setup}+${HARD_DEADLINE_MS / 60_000}+${commit}+${redeploy}+${issue} = ${late} min; job limit ${job} min`);
  assert.equal(job, 15);
  assert.ok(hang < job && late < job);
  // the slowest healthy runs (53 successful runs) fit the usable time with room to spare
  const worstTotal = Math.max(...FIXTURE.map((r) => r.total));
  assert.ok(worstTotal * 1000 < USABLE_MS * 0.9, `slowest healthy run ${worstTotal} s vs usable ${USABLE_MS / 1000} s`);
});

/* The real per-phase durations of every successful run (2026-12-19), replayed through the real phase/deadline objects on a fake clock:
   no healthy run may be cut short, refused or failed. (The earlier "normal run" test compared invented numbers with the budgets.) */
test("REPLAY: all 53 real successful runs fit their budgets; none would be cut short, flagged or failed", () => {
  assert.equal(FIXTURE.length, 53);
  const rows = [];
  for (const run of FIXTURE) {
    const c = clock(); const dl = deadline({ now: c.now });
    const awdb = awdbBudget({ now: c.now, totalMs: dl.capFor(PHASE_BUDGETS_MS.awdb) });
    c.advance(run.awdb * 1000);
    assert.ok(awdb.remainingMs() > 0, `${run.id}: AWDB ${run.awdb} s used up its budget`);
    assert.doesNotThrow(() => awdb.check(), `${run.id}: awdb check`);
    for (const k of LATE) {
      if (run[k] == null) continue;
      const bud = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl });
      assert.ok(bud.totalMs > run[k] * 1000, `${run.id}: ${k} took ${run[k]} s but its budget was ${bud.totalMs / 1000} s (cut short)`);
      c.advance(run[k] * 1000);
      assert.ok(!bud.expired() && !bud.timedOut, `${run.id}: ${k} flagged`);
    }
    assert.ok(dl.remainingMs() > 0, `${run.id}: whole build overran the shared deadline`);
    rows.push({ id: run.id, awdb: run.awdb, headroom: Math.round(dl.remainingMs() / 1000) });
  }
  const tightest = rows.sort((a, b) => a.headroom - b.headroom)[0];
  const slowestAwdb = Math.max(...FIXTURE.map((r) => r.awdb));
  const maxOf = (k) => Math.max(...FIXTURE.map((r) => r[k] ?? 0));
  console.log(`  [replay] 53/53 fit. slowest AWDB ${slowestAwdb} s of ${PHASE_BUDGETS_MS.awdb / 1000}; ots ${maxOf("onthesnow")}/${PHASE_BUDGETS_MS.onthesnow / 1000}, avalanche ${maxOf("avalanche")}/${PHASE_BUDGETS_MS.avalanche / 1000}, cpc ${maxOf("cpc")}/${PHASE_BUDGETS_MS.cpc / 1000}, enso ${maxOf("enso")}/${PHASE_BUDGETS_MS.enso / 1000}; tightest run ${tightest.id} had ${tightest.headroom} s of the shared deadline left`);
  // the replay is only meaningful if the fixture really holds the slow runs the review found
  assert.ok(slowestAwdb >= 311 && maxOf("cpc") >= 101 && maxOf("onthesnow") >= 118);
});

test("shared deadline: AWDB stalled to its cap leaves the later phases exactly the reserve, whole build never passes the hard deadline", async () => {
  const c = clock(); const dl = deadline({ now: c.now });
  const naps = async (ms) => { c.advance(ms); };
  const awdb = awdbBudget({ now: c.now, totalMs: dl.capFor(PHASE_BUDGETS_MS.awdb) });
  await awdbFetch("https://x/stations", { budget: awdb, fetchText: stalled(c), sleep: naps, log: () => {} }).catch(() => {});
  await awdbFetch("https://x/data", { budget: awdb, fetchText: stalled(c), sleep: naps, log: () => {} }).catch(() => {});
  assert.equal(c.t, PHASE_BUDGETS_MS.awdb);
  assert.equal(dl.remainingMs(), LATE_RESERVE_MS);
  const flagged = [];
  for (const [k, items, pause] of [["onthesnow", 65, 1500], ["avalanche", 74, 500], ["cpc", 180, 0], ["enso", 1, 0]]) {
    const bud = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl, io: { fetchText: stalled(c), sleep: naps } });
    for (let i = 0; i < items; i++) { if (bud.expired()) continue; await bud.get("https://x/" + i).catch(() => {}); await bud.sleep(pause); }
    if (bud.timedOut) flagged.push(k);
  }
  assert.ok(c.t <= USABLE_MS, `${c.t} ms > usable ${USABLE_MS}`);
  assert.ok(c.t + TAIL_MARGIN_MS <= HARD_DEADLINE_MS && HARD_DEADLINE_MS < STEP_LIMIT_MS);
  assert.deepEqual(flagged, ["onthesnow", "avalanche", "cpc", "enso"], "every later phase is flagged (loud) when AWDB ate the whole budget");
  console.log(`  [stalled everything] ended at ${c.t / 1000} s of ${HARD_DEADLINE_MS / 1000} s; flagged out of time: ${flagged.join(", ")}`);
});

test("a phase flags timedOut only when the budget ran out, not on an ordinary failure; budget 0 is flagged at once", async () => {
  const bad = phase("t", 60_000, { io: { fetchText: async () => { throw new Error("HTTP down"); }, sleep: async () => {} } });
  await assert.rejects(bad.get("u"), /HTTP down/);
  assert.equal(bad.timedOut, false);
  const c = clock(); const dl = deadline({ now: c.now, totalMs: 1000 }); c.advance(1000);
  const none = phase("t", 60_000, { now: c.now, deadline: dl });
  assert.equal(none.totalMs, 0); assert.equal(none.timedOut, true); assert.equal(none.expired(), true);
});

test("degraded phases reach the workflow: writeDegraded appends degraded=<names> to GITHUB_OUTPUT; nothing when none or no file", () => {
  const f = join(mkdtempSync(join(tmpdir(), "go-")), "out"); writeFileSync(f, "pushed=x\n");
  assert.equal(writeDegraded([], f), false);
  assert.equal(writeDegraded(["avalanche", "cpc"], f), true);
  assert.equal(readFileSync(f, "utf8"), "pushed=x\ndegraded=avalanche,cpc\n");
  assert.equal(writeDegraded(["cpc"], ""), false);   // no file (not undefined: CI sets GITHUB_OUTPUT, which the default would pick up)
});

test("season.yml: a degraded run raises the deduped season-failure issue (not just an annotation); redeploy failure says the file WAS pushed", () => {
  const wf = wfOf("season.yml", "season");
  const issue = wf.steps.find((s) => /Open an issue/.test(s.name));
  assert.match(issue.if, /steps\.build\.outputs\.degraded != ''/);
  assert.match(issue.if, /failure\(\) \|\| cancelled\(\)/);
  // 2026-12-20: push runs used to skip the issue step (a push build shipped 18/33 resort reports and raised nothing)
  assert.doesNotMatch(issue.if, /github\.event_name/, "no trigger is excluded: push runs raise the issue too");
  assert.match(issue.with.script, /context\.sha/, "the head commit sha is in the issue text");
  assert.equal(wf.steps.find((s) => /Build public/.test(s.name)).id, "build");
  assert.match(issue.with.script, /labels: "season-failure"/);
  assert.match(issue.with.script, /redeploy step failed/);
  assert.match(issue.with.script, /WAS refreshed and pushed to main/);
  assert.equal(issue.env.REDEPLOY, "${{ steps.redeploy.outcome }}");
  assert.equal(wf.steps.find((s) => /Redeploy/.test(s.name)).id, "redeploy");
  // run the script's decision with each outcome combination
  const decide = (env) => {
    const src = issue.with.script;
    let captured; const github = { rest: { issues: { listForRepo: async () => ({ data: [] }), create: async (x) => { captured = x; }, createComment: async () => {} } } };
    const fn = new Function("github", "context", "process", `return (async () => { ${src} })();`);
    return fn(github, { serverUrl: "https://g", repo: { owner: "o", repo: "r" }, runId: 1, eventName: "push", sha: "abc123def" }, { env }).then(() => captured);
  };
  return Promise.all([
    decide({ DEGRADED: "cpc", BUILD: "success", COMMIT: "success", REDEPLOY: "success" }).then((x) => { assert.match(x.title, /ran out of time/); assert.match(x.body, /WAS built and saved.*cpc/); }),
    decide({ DEGRADED: "", BUILD: "success", COMMIT: "success", REDEPLOY: "failure" }).then((x) => { assert.match(x.body, /WAS refreshed and pushed.*redeploy step failed/); assert.doesNotMatch(x.body, /was not refreshed/); }),
    decide({ DEGRADED: "", BUILD: "failure", COMMIT: "skipped", REDEPLOY: "skipped" }).then((x) => { assert.match(x.body, /was not refreshed/); assert.match(x.title, /build failed/); }),
    decide({ DEGRADED: "enso", BUILD: "success", COMMIT: "failure", REDEPLOY: "skipped" }).then((x) => { assert.match(x.body, /was not refreshed.*enso/); }),
    decide({ DEGRADED: "onthesnow", BUILD: "success", COMMIT: "success", REDEPLOY: "success" }).then((x) => { assert.match(x.body, /Triggered by: push, commit abc123def/); assert.deepEqual(x.labels, ["season-failure"]); }),
  ]);
});

test("avalanche: a resort skipped for time keeps its 14-day history (no stub entry); the next run that reaches it continues that history", () => {
  const hist = [["2026-12-17", 2], ["2026-12-18", 3]];
  const prev = { a: { max: 3, history: hist }, b: { max: 1, history: [["2026-12-18", 1]] } };
  const out = { b: { max: 2, history: withHistory(prev.b, "2026-12-19", 2) } };
  const kept = keptHistory({ prev, out, skippedIds: ["a", "b", "never-had-one"] });
  assert.deepEqual(kept, { a: hist }, "b was refreshed (in out), 'never-had-one' has nothing to keep");
  // skipped again the next day: history comes from the kept list, not lost
  assert.deepEqual(keptHistory({ prev: {}, prevKept: kept, out: {}, skippedIds: ["a"] }), { a: hist });
  // and when reached again, it continues
  assert.deepEqual(withHistory({ history: kept.a }, "2026-12-20", 4), [...hist, ["2026-12-20", 4]]);
  const src = read("../scripts/season/build.js");
  assert.match(src, /avalancheHistoryKept/); assert.match(src, /prevKept\[r\.id\]/);
});

test("pages.yml: the build job and every build step have limits (a hung step ends RED so the alert job fires); normal run is far inside them", () => {
  const b = wfOf("pages.yml", "build");
  assert.equal(b["timeout-minutes"], 15);
  const total = b.steps.reduce((a, s) => a + (s["timeout-minutes"] ?? 0), 0);
  assert.ok(b.steps.every((s) => s["timeout-minutes"] > 0), "every step needs its own limit");
  assert.ok(total <= 14, `step limits sum to ${total} min, must stay under the 15-min job limit`);
  // measured on 40 successful runs (2026-12-19): build job 39-75 s, longest step (npm test) 38 s at most; the smallest limit is 60 s per quick step, 3 min for npm ci/test
  const lim = (re) => b.steps.find((s) => re.test(s.name ?? s.run ?? s.uses ?? ""))["timeout-minutes"];
  assert.ok(lim(/npm test/) * 60 >= 38 * 4 && lim(/npm ci/) >= 3);
  const alert = wfOf("pages.yml", "alert");
  assert.match(alert.if, /needs\.build\.result == 'failure'/);
  assert.doesNotMatch(read("../.github/workflows/pages.yml"), /\$\{\{[^}]*[-+*/][^}]*\d[^}]*\}\}/, "no arithmetic inside ${{ }}");
});

test("static guard: build.js makes no network call or sleep outside a phase budget", () => {
  const src = read("../scripts/season/build.js").split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
  assert.doesNotMatch(src, /\bfetchText\(/);
  assert.doesNotMatch(src, /[^.\w]sleep\(/);
  assert.doesNotMatch(src, /\bfetch\(/);
  for (const k of ["avalanche", "cpc", "enso", "onthesnow"]) assert.match(src, new RegExp(`phase\\("${k}", PHASE_BUDGETS_MS\\.${k}, \\{ deadline: dl \\}\\)`), k);
  assert.match(src, /awdbBudget\(\{ totalMs: dl\.capFor\(PHASE_BUDGETS_MS\.awdb\) \}\)/);
  assert.match(src, /awdbFetch\(`\$\{API\}\/stations\?stationTriplets=\*:\*:SNTL`, \{ budget, label: "stations" \}\)/, "the stations call counts in the AWDB budget");
  assert.match(src, /awdbFetch\(`\$\{API\}\/data\?\$\{q\}`, \{ budget, label: `chunk \$\{i \/ CHUNK\}` \}\)/);
});

test("AWDB, everything stalled (fake clock): stations call + chunks never pass the 375 s AWDB budget; chunk 3 cannot start at 510 s", async () => {
  const c = clock(); const seen = [];
  const budget = awdbBudget({ now: c.now });
  const io = { budget, fetchText: stalled(c, seen), sleep: async (ms) => { c.advance(ms); }, log: () => {} };
  let err;
  try {
    await awdbFetch("https://x/stations", io);          // the stations call: 150 s + 30 s + 150 s + (90 s pause cut to the 45 s left) = the whole 375 s budget
  } catch (e) { err = e; }
  assert.ok(err && /fetch failed/.test(err.message));
  assert.ok(c.t <= TOTAL_BUDGET_MS, `stations call alone took ${c.t}`);
  // old rule: a chunk could start at any time under 9 min. Now: whatever is left is shared, attempt by attempt.
  const t1 = c.t;
  await awdbFetch("https://x/data", io).catch(() => {});
  assert.ok(c.t <= TOTAL_BUDGET_MS, `total ${c.t} ms exceeded ${TOTAL_BUDGET_MS}`);
  for (const a of seen) assert.ok(a.at + a.timeoutMs <= TOTAL_BUDGET_MS, `an attempt at ${a.at} with timeout ${a.timeoutMs} ends past the budget`);
  assert.equal(budget.remainingMs(), 0);
  console.log(`  [awdb stalled] stations call ended at ${t1 / 1000} s, 1st chunk call at ${c.t / 1000} s (budget ${TOTAL_BUDGET_MS / 1000} s); attempts: ${seen.map((a) => `${a.at / 1000}+${a.timeoutMs / 1000}`).join(", ")}`);
});

test("AWDB: a 150 s cap shrinks to what is left (remaining 10 s -> 10 s attempt); nothing is tried at 0 s left", async () => {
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

test("AWDB without a budget behaves exactly as before (3 tries, 150 s cap each)", async () => {
  const seen = [];
  await awdbFetch("u", { fetchText: async (u, o) => { seen.push(o); return { status: 200, text: "" }; }, sleep: async () => {}, log: () => {} });
  assert.deepEqual(seen, [{ timeoutMs: AWDB_ATTEMPT_CAP_MS, retries: 0 }]);
  assert.deepEqual(AWDB_WAITS_MS, [30_000, 90_000]);
});

/* 2026-12-20: the 12-08 pattern. A healthy but slow AWDB (chunks >= 61 s each, a 51 s stations call; here 90 s stations and 100 s chunks to be
   harsh) must succeed on the FIRST attempt of every call: no retry, no pause, and the whole AWDB phase must fit its budget. */
test("slow healthy day (12-08 pattern): 90 s stations call and 100 s chunks succeed first time, no retry, and fit the AWDB budget", async () => {
  const c = clock(); const seen = []; const logs = []; let naps = 0;
  const budget = awdbBudget({ now: c.now, totalMs: 375_000 });
  const slow = (ms) => async (u, o) => { seen.push(o.timeoutMs); assert.ok(ms < o.timeoutMs, `a ${ms / 1000} s answer must fit the ${o.timeoutMs / 1000} s allowed`); c.advance(ms); return { status: 200, text: "{}" }; };
  const io = (ms, label) => ({ budget, label, fetchText: slow(ms), sleep: async () => { naps++; }, log: (l) => logs.push(l) });
  await awdbFetch("https://x/stations", io(90_000, "stations"));
  for (let k = 0; k < 2; k++) { await awdbFetch("https://x/data", io(100_000, `chunk ${k}`)); budget.record(true); }   // 90 + 2 x 100 = 290 s
  assert.equal(naps, 0, "no pause, so no retry");
  assert.equal(logs.filter((l) => l.startsWith("AWDB attempt")).length, 3);
  assert.equal(logs.filter((l) => l.startsWith("::warning::")).length, 0);
  assert.ok(budget.attempts().every((a) => a.attempt === 1));
  assert.ok(c.t <= TOTAL_BUDGET_MS);
  assert.ok(seen.every((t) => t > 45_000), "the old 45 s cap would have aborted every one of these");
  // the same days replayed through the OLD 45 s cap fail: one 90 s call = 45 abort + 30 pause + 45 abort + 90 pause + 45 abort = 255 s, then the build fails
  const old = clock(); let tries = 0;
  const oldCap = async () => { tries++; old.advance(45_000); throw new Error("fetch failed (timeout)"); };   // a 90 s answer never fits a 45 s cap
  await awdbFetch("https://x/stations", { fetchText: oldCap, timeoutMs: 45_000, sleep: async (ms) => { old.advance(ms); }, log: () => {} }).catch(() => {});
  assert.equal(old.t, 255_000); assert.equal(tries, 3);
});

test("fixture: the slowest real run (AWDB 311.5 s) with a 90 s stations call and the rest in 3 chunks makes only first attempts, no retries", async () => {
  const worst = FIXTURE.reduce((m, r) => (r.awdb > m.awdb ? r : m));
  const c = clock(); const dl = deadline({ now: c.now });
  const budget = awdbBudget({ now: c.now, totalMs: dl.capFor(PHASE_BUDGETS_MS.awdb) });
  const slow = (ms) => async () => { c.advance(ms); return { status: 200, text: "{}" }; };
  const io = (ms, label) => ({ budget, label, fetchText: slow(ms), sleep: async () => { throw new Error("a pause means a retry"); }, log: () => {} });
  await awdbFetch("https://x/stations", io(90_000, "stations"));
  const rest = (worst.awdb * 1000 - 90_000) / 3;
  for (let k = 0; k < 3; k++) { budget.check(); await awdbFetch("https://x/data", io(rest, `chunk ${k}`)); budget.record(true); }
  assert.equal(Math.round(c.t), Math.round(worst.awdb * 1000));
  assert.equal(budget.attempts().length, 4);
  assert.ok(budget.attempts().every((a) => a.attempt === 1));
  assert.ok(dl.remainingMs() >= LATE_RESERVE_MS, "the later phases keep their reserve");
});

test("a truly stalled request on a slow day is still aborted within the budget: attempts are cut to what is left, the call ends loud at the budget", async () => {
  const c = clock(); const seen = [];
  const budget = awdbBudget({ now: c.now, totalMs: 375_000 });
  // one healthy 100 s chunk, then AWDB goes silent on every attempt
  await awdbFetch("https://x/a", { budget, fetchText: async () => { c.advance(100_000); return { status: 200, text: "" }; }, sleep: async () => {}, log: () => {} });
  await assert.rejects(awdbFetch("https://x/c", { budget, fetchText: stalled(c, seen), sleep: async (ms) => { c.advance(ms); }, log: () => {} }), /fetch failed|budget/);
  assert.deepEqual(seen.map((a) => a.timeoutMs), [150_000, 95_000], "first attempt gets the 150 s cap; after the 30 s pause the retry gets only what the budget has left (375 - 100 - 150 - 30)");
  assert.equal(c.t, 375_000);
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
