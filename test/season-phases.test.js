import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { phase, deadline, writeDegraded, PHASE_BUDGETS_MS, TAIL_MARGIN_MS, STEP_LIMIT_MS, PER_ATTEMPT_MS, TRIES, HARD_DEADLINE_MS, USABLE_MS, LATE_RESERVE_MS, PHASE_MAX_MS, PHASE_FLOORS_MS, LATE_ORDER } from "../scripts/season/phase.js";
import { keptHistory, withHistory } from "../scripts/season/avalanche.js";
import { awdbFetch, awdbBudget, TOTAL_BUDGET_MS, AWDB_ATTEMPT_CAP_MS, AWDB_WAITS_MS } from "../scripts/season/awdb-fetch.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wfOf = (name, job) => parse(read(`../.github/workflows/${name}`)).jobs[job];

/* A fake clock: fetches that "stall" cost their full timeout, pauses cost their length. */
function clock() { let t = 0; return { now: () => t, advance: (ms) => { t += ms; }, get t() { return t; } }; }
const stalled = (c, log = []) => async (u, o) => { log.push({ at: c.t, timeoutMs: o.timeoutMs, retries: o.retries }); c.advance(o.timeoutMs); throw new Error("fetch failed (timeout)"); };

const FIXTURE = JSON.parse(read("./fixtures/season-run-durations.json")).runs;
const LATE = LATE_ORDER;   // the build's order (asserted against build.js below)

test("shared deadline: the budgets, the Build step limit and the job chain are consistent (arithmetic printed)", () => {
  assert.equal(HARD_DEADLINE_MS, 510_000);
  assert.equal(USABLE_MS + TAIL_MARGIN_MS, HARD_DEADLINE_MS);
  assert.equal(PHASE_BUDGETS_MS.awdb, USABLE_MS - LATE_RESERVE_MS, "AWDB gets everything the later phases are not reserved");
  assert.equal(PHASE_BUDGETS_MS.awdb, TOTAL_BUDGET_MS, "the AWDB budget IS the awdbBudget (stations call included)");
  assert.deepEqual(Object.keys(PHASE_BUDGETS_MS), ["awdb", "avalanche", "cpc", "enso", "onthesnow"]);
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
  // the slowest healthy runs (59 successful runs) fit the usable time with room to spare
  const worstTotal = Math.max(...FIXTURE.map((r) => r.total));
  assert.ok(worstTotal * 1000 < USABLE_MS * 0.9, `slowest healthy run ${worstTotal} s vs usable ${USABLE_MS / 1000} s`);
});

/* The real per-phase durations of every successful run (2026-12-19), replayed through the real phase/deadline objects on a fake clock:
   no healthy run may be cut short, refused or failed. (The earlier "normal run" test compared invented numbers with the budgets.) */
test("REPLAY: all 59 real successful runs fit their budgets; none would be cut short, flagged or failed", () => {
  assert.equal(FIXTURE.length, 59);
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
  console.log(`  [replay] ${FIXTURE.length}/${FIXTURE.length} fit. slowest AWDB ${slowestAwdb} s of ${PHASE_BUDGETS_MS.awdb / 1000}; ots ${maxOf("onthesnow")}/${PHASE_BUDGETS_MS.onthesnow / 1000}, avalanche ${maxOf("avalanche")}/${PHASE_BUDGETS_MS.avalanche / 1000}, cpc ${maxOf("cpc")}/${PHASE_BUDGETS_MS.cpc / 1000}, enso ${maxOf("enso")}/${PHASE_BUDGETS_MS.enso / 1000}; tightest run ${tightest.id} had ${tightest.headroom} s of the shared deadline left`);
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
  for (const [k, items, pause] of [["avalanche", 74, 500], ["cpc", 180, 0], ["enso", 1, 0], ["onthesnow", 65, 1500]]) {
    const bud = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl, io: { fetchText: stalled(c), sleep: naps } });
    for (let i = 0; i < items; i++) { if (bud.expired()) continue; await bud.get("https://x/" + i).catch(() => {}); await bud.sleep(pause); }
    if (bud.timedOut) flagged.push(k);
  }
  assert.ok(c.t <= USABLE_MS, `${c.t} ms > usable ${USABLE_MS}`);
  assert.ok(c.t + TAIL_MARGIN_MS <= HARD_DEADLINE_MS && HARD_DEADLINE_MS < STEP_LIMIT_MS);
  assert.deepEqual(flagged, ["avalanche", "cpc", "enso", "onthesnow"], "every later phase is flagged (loud) when AWDB ate the whole budget");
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
    decide({ DEGRADED: "avalanche-no-zone", DETAIL: "No zone for x.", BUILD: "success", COMMIT: "success", REDEPLOY: "success" }).then((x) => { assert.match(x.title, /no forecast zone/); assert.match(x.body, /WAS built and saved and nothing ran out of time\. No zone for x/); assert.doesNotMatch(x.body, /carried forward|not read fresh/); }),
    decide({ DEGRADED: "cpc,avalanche-no-zone", DETAIL: "No zone for x.", BUILD: "success", COMMIT: "success", REDEPLOY: "success" }).then((x) => { assert.match(x.title, /ran out of time/); assert.match(x.body, /not read fresh: cpc\. No zone for x/); }),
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
  assert.equal(b["timeout-minutes"], 18);
  const total = b.steps.reduce((a, s) => a + (s["timeout-minutes"] ?? 0), 0);
  assert.ok(b.steps.every((s) => s["timeout-minutes"] > 0), "every step needs its own limit");
  assert.ok(total <= 17, `step limits sum to ${total} min, must stay under the 18-min job limit`);
  // npm test ran 89-181 s on 2026-12-24 (a 3 min limit cut a passing run): it keeps about 2x the slowest; npm ci 3 min, quick steps 60 s
  const lim = (re) => b.steps.find((s) => re.test(s.name ?? s.run ?? s.uses ?? ""))["timeout-minutes"];
  assert.ok(lim(/npm test/) * 60 >= 181 * 1.9 && lim(/npm test/) <= 8 && lim(/npm ci/) >= 3);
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

/* ---- 2026-12-20: later phases share unused time (phase.js shareFor) ---- */
/* A fake server taking `ms` per answer; like a real one, it is cut off at the attempt's timeout (the phase shrinks that to what is left). */
const okFetch = (c, ms) => async (u, o) => { if (ms > o.timeoutMs) { c.advance(o.timeoutMs); throw new Error("fetch failed (timeout)"); } c.advance(ms); return { status: 200, text: "x" }; };
/* The resort-report loop shaped like build.js: one request, then a 1.5 s pause, until done or the budget is spent. */
async function otsLoop(c, bud, n) {
  let read = 0, skipped = 0;
  for (let i = 0; i < n; i++) { if (bud.expired()) { skipped++; continue; } try { await bud.get("https://x/" + i); read++; } catch { /* loud in build.js */ } await bud.sleep(1500); }
  return { read, skipped };
}
const phaseAt = (c, dl, k, perReqMs) => phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl, io: { fetchText: okFetch(c, perReqMs), sleep: async (ms) => { c.advance(ms); } } });

test("sharing: floors fit the AWDB reserve; maxima are not below the caps; order is the build's; arithmetic printed", () => {
  const floorSum = Object.values(PHASE_FLOORS_MS).reduce((a, b) => a + b, 0);
  assert.ok(floorSum <= LATE_RESERVE_MS, `floors ${floorSum} must fit the ${LATE_RESERVE_MS} s AWDB leaves for the later phases`);
  assert.equal(floorSum, LATE_RESERVE_MS, "the four floors use exactly the reserve: every floor is honoured at AWDB's cap");
  for (const k of LATE_ORDER) assert.ok(PHASE_MAX_MS[k] >= PHASE_BUDGETS_MS[k], `${k}: max below its cap`);
  assert.deepEqual(LATE_ORDER, ["avalanche", "cpc", "enso", "onthesnow"], "OnTheSnow last (2026-12-21)");
  assert.deepEqual(Object.keys(PHASE_FLOORS_MS).sort(), [...LATE_ORDER].sort(), "every later phase has a floor, OnTheSnow included");
  // build.js really runs them in this order (the floors only protect the phases that really come later)
  const main = read("../scripts/season/build.js").split("async function main()")[1];
  const at = { avalanche: main.indexOf("await collectAvalanche("), cpc: main.indexOf("await collectOutlook("), enso: main.indexOf("await collectEnso("), onthesnow: main.indexOf('phase("onthesnow"') };
  assert.ok(Object.values(at).every((i) => i > 0), JSON.stringify(at));
  assert.deepEqual([...LATE_ORDER].sort((a, b) => at[a] - at[b]), LATE_ORDER, `build.js order ${JSON.stringify(at)}`);
  assert.ok(main.indexOf("carryForwardReports(") > at.onthesnow, "carry-forward runs after the resort-report phase");
  // the floors sit above the slowest the 59 healthy runs needed for avalanche and ENSO (ENSO 8x); CPC's covers all but the two outlier runs (62.5 s, 101.9 s)
  const maxOf = (k) => Math.max(...FIXTURE.map((r) => r[k] ?? 0));
  assert.ok(PHASE_FLOORS_MS.avalanche >= maxOf("avalanche") * 1000, "avalanche floor above its slowest real run");
  assert.ok(PHASE_FLOORS_MS.enso >= 2 * maxOf("enso") * 1000, "ENSO floor at least 2x its slowest real run");
  const cpcs = FIXTURE.map((r) => r.cpc).filter((x) => x != null).sort((a, b) => a - b);
  assert.ok(PHASE_FLOORS_MS.cpc > cpcs.at(-3) * 1000 && PHASE_FLOORS_MS.cpc <= cpcs.at(-2) * 1000, "CPC floor covers every real run but the two outliers (62.5 s and 101.9 s)");
  // Worst case, in numbers: AWDB 375 + OnTheSnow/avalanche/CPC/ENSO share what is left of the 495 s usable; nothing can add up to more.
  const worst = PHASE_BUDGETS_MS.awdb + LATE_RESERVE_MS;
  assert.equal(worst, USABLE_MS);
  assert.ok(USABLE_MS + TAIL_MARGIN_MS === HARD_DEADLINE_MS && HARD_DEADLINE_MS < STEP_LIMIT_MS);
  console.log(`  [sharing] AWDB cap ${PHASE_BUDGETS_MS.awdb / 1000} s + later phases (shared) <= ${LATE_RESERVE_MS / 1000} s at AWDB's worst = ${worst / 1000} s usable; + ${TAIL_MARGIN_MS / 1000} s tail = ${HARD_DEADLINE_MS / 1000} s deadline < ${STEP_LIMIT_MS / 1000} s Build step < 15 min job (chain asserted above)`);
});

test("sharing: a phase never gets more than its max or what is left, never less than its floor while time exists, and ALWAYS leaves the later floors (the cap no longer overrides them)", () => {
  for (let used = 0; used <= USABLE_MS; used += 1000) {
    const c = clock(); const dl = deadline({ now: c.now }); c.advance(used);
    for (const k of LATE_ORDER) {
      const left = dl.remainingMs(); const t = dl.shareFor(k, PHASE_BUDGETS_MS[k]);
      assert.ok(t <= left && t <= PHASE_MAX_MS[k], `${k} at ${used}`);
      assert.ok(t >= Math.min(PHASE_FLOORS_MS[k] ?? 0, left), `${k} at ${used}: below its floor`);
      const after = LATE_ORDER.slice(LATE_ORDER.indexOf(k) + 1).reduce((a, x) => a + PHASE_FLOORS_MS[x], 0);
      if (left >= after + (PHASE_FLOORS_MS[k] ?? 0)) assert.ok(left - t >= after, `${k} at ${used}: took the later floors (left ${left}, got ${t}, later floors ${after})`);
    }
  }
});

test("floors protected: whatever AWDB (0-375 s) and however greedy each earlier phase is, avalanche gets >= 40 s, CPC >= 60 s, ENSO at least its 5 s floor (up to 15 s when time is spare) and OnTheSnow >= 15 s; nothing ends past 495 s", () => {
  const rnd = (() => { let x = 12345; return () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648; })();
  let cases = 0;
  for (let awdb = 0; awdb <= PHASE_BUDGETS_MS.awdb; awdb += 2500) {
    for (let trial = 0; trial < 40; trial++) {
      // trial 0: every phase takes everything it is allowed (worst case); the rest: a random share of its allowance
      const c = clock(); const dl = deadline({ now: c.now }); c.advance(awdb);
      const got = {};
      for (const k of LATE_ORDER) {
        const b = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl });
        got[k] = b.totalMs; c.advance(trial === 0 ? b.totalMs : Math.floor(b.totalMs * rnd()));
      }
      assert.ok(got.avalanche >= PHASE_FLOORS_MS.avalanche, `AWDB ${awdb / 1000} s trial ${trial}: avalanche ${got.avalanche}`);
      assert.ok(got.cpc >= PHASE_FLOORS_MS.cpc, `AWDB ${awdb / 1000} s trial ${trial}: cpc ${got.cpc}`);
      assert.ok(got.enso >= PHASE_FLOORS_MS.enso && got.enso <= PHASE_MAX_MS.enso, `AWDB ${awdb / 1000} s trial ${trial}: enso ${got.enso}`);
      assert.ok(got.onthesnow >= PHASE_FLOORS_MS.onthesnow, `AWDB ${awdb / 1000} s trial ${trial}: onthesnow ${got.onthesnow}`);
      if (awdb === PHASE_BUDGETS_MS.awdb && trial === 0) {
        assert.deepEqual(got, PHASE_FLOORS_MS, "AWDB at its cap and everything greedy: every later phase gets exactly its floor");
      }
      assert.ok(c.t <= USABLE_MS, `ended at ${c.t}`);
      assert.ok(c.t + TAIL_MARGIN_MS <= HARD_DEADLINE_MS);
      cases++;
    }
  }
  console.log(`  [floors] ${cases} AWDB x phase-duration combinations: avalanche >= 40 s, CPC >= 60 s, ENSO >= 5 s, OnTheSnow >= 15 s every time; latest finish ${USABLE_MS / 1000} s of ${HARD_DEADLINE_MS / 1000} s`);
});

test("floors protected, the verifier's two cases (new order): CPC's cap cannot take ENSO's or OnTheSnow's time; avalanche cannot eat CPC's 60 s; a stalled CPC leaves OnTheSnow its 15 s", () => {
  // 130 s left for the late phases (AWDB 365 s), avalanche and CPC greedy (stalled to their allowance)
  const c = clock(); const dl = deadline({ now: c.now }); c.advance(365_000);
  const av = phase("avalanche", PHASE_BUDGETS_MS.avalanche, { now: c.now, deadline: dl }); c.advance(av.totalMs);
  const cpc = phase("cpc", PHASE_BUDGETS_MS.cpc, { now: c.now, deadline: dl }); c.advance(cpc.totalMs);
  const enso = phase("enso", PHASE_BUDGETS_MS.enso, { now: c.now, deadline: dl }); c.advance(enso.totalMs);
  const ots = phase("onthesnow", PHASE_BUDGETS_MS.onthesnow, { now: c.now, deadline: dl });
  assert.ok(av.totalMs >= 40_000 && cpc.totalMs >= 60_000, `avalanche ${av.totalMs}, cpc ${cpc.totalMs}`);
  assert.ok(enso.totalMs >= PHASE_FLOORS_MS.enso && ots.totalMs >= PHASE_FLOORS_MS.onthesnow, `enso ${enso.totalMs}, onthesnow ${ots.totalMs}`);
  // a fast AWDB (41 s) and a CPC stalled to its 200 s maximum: OnTheSnow still has more than its slowest real run (180 s)
  const c2 = clock(); const dl2 = deadline({ now: c2.now }); c2.advance(41_000 + 37_600);   // AWDB + the slowest real avalanche
  const cpc2 = phase("cpc", PHASE_BUDGETS_MS.cpc, { now: c2.now, deadline: dl2 }); c2.advance(cpc2.totalMs);
  c2.advance(600);
  assert.equal(cpc2.totalMs, PHASE_MAX_MS.cpc);
  assert.ok(dl2.shareFor("onthesnow", PHASE_BUDGETS_MS.onthesnow) > 180_000);
});

test("sharing: AWDB fast (41 s) and the quick phases at their real typical times hand their unused time to OnTheSnow: 250+ s", () => {
  const c = clock(); const dl = deadline({ now: c.now }); c.advance(41_000);
  for (const [k, ms] of [["avalanche", 30_000], ["cpc", 28_000], ["enso", 600]]) { phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl }); c.advance(ms); }
  const ots = dl.shareFor("onthesnow", PHASE_BUDGETS_MS.onthesnow);
  assert.ok(ots >= 250_000, `OnTheSnow got ${ots / 1000} s`);
  assert.ok(ots <= dl.remainingMs());
  console.log(`  [sharing] AWDB 41 s + avalanche 30 + CPC 28 + ENSO 0.6 -> OnTheSnow may use ${ots / 1000} s (was fixed 180 s)`);
});

test("REPLAY: 2026-12-20 slow-OnTheSnow day (~10 s per resort => 330 s for 33) with a fast AWDB (41 s): all 33 read, nothing flagged; the OLD fixed 180 s cap read 18", async () => {
  const c = clock(); const dl = deadline({ now: c.now }); c.advance(41_000);
  // the quick phases first, at their healthy typical durations
  for (const [k, ms] of [["avalanche", 30_000], ["cpc", 28_000], ["enso", 600]]) {
    const b = phaseAt(c, dl, k, ms); c.advance(ms); assert.ok(!b.expired() && !b.timedOut, `${k} flagged`);
  }
  const bud = phaseAt(c, dl, "onthesnow", 8_500);                 // 8.5 s request + 1.5 s pause = 10 s per resort
  const got = await otsLoop(c, bud, 33);
  assert.deepEqual(got, { read: 33, skipped: 0 });
  assert.equal(bud.timedOut, false);
  assert.ok(dl.remainingMs() > 0);
  console.log(`  [replay slow OTS] fast AWDB 41 s + 33 x 10 s OnTheSnow; ended at ${c.t / 1000} s of ${USABLE_MS / 1000} s usable; 33/33 read`);
  // the same day under the old fixed cap (no sharing)
  const c2 = clock(); const old = phase("onthesnow", 180_000, { now: c2.now, io: { fetchText: okFetch(c2, 8_500), sleep: async (ms) => { c2.advance(ms); } } });
  assert.equal((await otsLoop(c2, old, 33)).read, 18, "this is what shipped on 2026-12-20 (18 of 33)");
});

test("REPLAY: all 59 real runs, plus the slow-OnTheSnow day, run through the shared phases: nothing is cut short", () => {
  const runs = [...FIXTURE, { id: "synthetic-slow-ots", awdb: 41, onthesnow: 330, avalanche: 30, cpc: 28, enso: 0.6, total: 400 }];
  assert.equal(runs.length, 60);
  for (const run of runs) {
    const c = clock(); const dl = deadline({ now: c.now }); c.advance(run.awdb * 1000);
    for (const k of LATE) {
      if (run[k] == null) continue;
      const bud = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl });
      assert.ok(bud.totalMs > run[k] * 1000, `${run.id}: ${k} took ${run[k]} s, budget ${bud.totalMs / 1000} s (cut short)`);
      c.advance(run[k] * 1000);
      assert.ok(!bud.expired() && !bud.timedOut, `${run.id}: ${k} flagged`);
    }
    assert.ok(dl.remainingMs() > 0, `${run.id}: overran the shared deadline`);
  }
});

test("slow AWDB (311 s) + slow later phases: degrades LOUDLY (every starved phase flagged), never passes the deadline, and the build carries on to write the file", async () => {
  const c = clock(); const dl = deadline({ now: c.now }); c.advance(311_000);
  const flagged = [];
  const slow = (k, per, n, pause) => async () => {
    const b = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl, io: { fetchText: okFetch(c, per), sleep: async (ms) => { c.advance(ms); } } });
    for (let i = 0; i < n; i++) { if (b.expired()) continue; await b.get("https://x/" + i).catch(() => {}); await b.sleep(pause); }
    if (b.timedOut || b.expired()) flagged.push(k);
  };
  await slow("avalanche", 5_000, 74, 500)();       // slow
  await slow("cpc", 3_000, 180, 0)();
  await slow("enso", 400, 1, 0)();
  await slow("onthesnow", 8_500, 33, 1500)();      // 10 s per resort: cannot finish in what is left of 184 s
  assert.ok(c.t <= USABLE_MS, `${c.t} > usable ${USABLE_MS}`);
  assert.ok(flagged.includes("onthesnow"), "the resort-report phase is flagged (loud, and the report carry-forward fills the gap)");
  assert.ok(flagged.length >= 3, `flagged: ${flagged}`);
  console.log(`  [slow AWDB 311 s + slow later phases] ended at ${c.t / 1000} s of ${USABLE_MS / 1000} s; flagged out of time: ${flagged.join(", ")}`);
});

test("sharing: stalled everything, at any AWDB duration from 0 to its 375 s cap, never passes the usable deadline", async () => {
  for (const awdbUsed of [0, 41_000, 150_000, 311_000, 375_000]) {
    const c = clock(); const dl = deadline({ now: c.now }); c.advance(awdbUsed);
    for (const [k, items, pause] of [["avalanche", 74, 500], ["cpc", 180, 0], ["enso", 1, 0], ["onthesnow", 65, 1500]]) {
      const bud = phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl, io: { fetchText: stalled(c), sleep: async (ms) => { c.advance(ms); } } });
      for (let i = 0; i < items; i++) { if (bud.expired()) continue; await bud.get("https://x/" + i).catch(() => {}); await bud.sleep(pause); }
    }
    assert.ok(c.t <= USABLE_MS, `AWDB ${awdbUsed / 1000} s: ended at ${c.t} > ${USABLE_MS}`);
  }
});

/* Cut rates on the real runs. The standard (2026-12-20/21): every real AWDB duration (59) x the real later-phase times of the 13 runs from
   2026-12-18 on, when OnTheSnow got slow (55 s -> 180 s+) = 767 cases. A phase is "cut" when it needed more time than it was allowed.
   Every second of a floor is a second off the phases BEFORE it, so floors and order are a trade, measured here per phase, honestly:
   whichever phase runs last absorbs the squeeze, so the question is not only "fewer OnTheSnow cuts" but "does anything else get cut". */
const REAL_AWDB = FIXTURE.map((r) => r.awdb);
const RECENT = FIXTURE.filter((r) => r.onthesnow != null && r.id >= "50311806223");      // 2026-12-18 14:07 and later
const ALL4 = FIXTURE.filter((r) => ["onthesnow", "avalanche", "cpc", "enso"].every((k) => r[k] != null));
const OLD_ORDER = ["onthesnow", "avalanche", "cpc", "enso"];                               // the order until 2026-12-21
const MAIN_FLOORS = { avalanche: 40_000, cpc: 60_000, enso: 15_000 };                     // origin/main before 2026-12-21
const ENSO5_FLOORS = { avalanche: 40_000, cpc: 60_000, enso: 5_000 };                     // the ENSO floor change alone
/* The allowance rule of phase.js shareFor, written out with order and floors as parameters (to replay the old set-ups). */
function allowance(order, floors, k, left) {
  const after = order.slice(order.indexOf(k) + 1).reduce((a, x) => a + (floors[x] ?? 0), 0);
  return Math.max(0, Math.min(left, Math.max(floors[k] ?? 0, Math.min(PHASE_MAX_MS[k], left - after))));
}
function replayCuts({ order, floors, set = RECENT, awdbs = REAL_AWDB, scale = {}, real = false }) {
  const cut = Object.fromEntries(order.map((k) => [k, 0])); const margin = Object.fromEntries(order.map((k) => [k, Infinity]));
  const slowest = Math.max(...awdbs); let n = 0;
  for (const aw of awdbs) for (const run of set) {
    n++;
    const c = clock(); const dl = deadline({ now: c.now }); c.advance(aw * 1000);
    for (const k of order) {
      const allow = real ? phase(k, PHASE_BUDGETS_MS[k], { now: c.now, deadline: dl }).totalMs : allowance(order, floors, k, dl.remainingMs());
      const need = run[k] * 1000 * (scale[k] ?? 1);
      if (aw === slowest) margin[k] = Math.min(margin[k], (allow - need) / 1000);
      if (need > allow) cut[k]++;
      c.advance(Math.min(need, allow));
    }
  }
  const pct = (x) => `${(Math.round(10000 * x / n) / 100).toFixed(2)}%`;
  return { n, cut, margin, pct: Object.fromEntries(order.map((k) => [k, pct(cut[k])])) };
}

test("REPLAY (767 real cases): cut rate per phase for main's set-up, the ENSO floor change alone, and OnTheSnow last; nothing else is cut", () => {
  const A = replayCuts({ order: OLD_ORDER, floors: MAIN_FLOORS });
  const B = replayCuts({ order: OLD_ORDER, floors: ENSO5_FLOORS });
  const C = replayCuts({ order: LATE_ORDER, floors: PHASE_FLOORS_MS });
  const Creal = replayCuts({ order: LATE_ORDER, floors: PHASE_FLOORS_MS, real: true });
  assert.equal(RECENT.length, 13); assert.equal(C.n, 767);
  assert.deepEqual(Creal.cut, C.cut, "the real phase/deadline objects and the written-out rule agree on every case");
  assert.deepEqual(Creal.margin, C.margin);
  assert.deepEqual(A.cut, { onthesnow: 13, avalanche: 0, cpc: 0, enso: 0 }, "main today: 1.69%");
  assert.deepEqual(B.cut, { onthesnow: 9, avalanche: 0, cpc: 0, enso: 0 }, "ENSO floor 15 -> 5 s alone: 1.17%");
  assert.deepEqual(C.cut, { avalanche: 0, cpc: 0, enso: 0, onthesnow: 2 }, "OnTheSnow last: 0.26%, and no other phase is cut");
  // on the slowest real AWDB day (311.5 s) every quick phase keeps room to spare; OnTheSnow is the one short, by less than before
  for (const k of ["avalanche", "cpc", "enso"]) assert.ok(C.margin[k] > 10, `${k}: ${C.margin[k]} s margin at the slowest AWDB`);
  assert.ok(C.margin.onthesnow > B.margin.onthesnow && B.margin.onthesnow > A.margin.onthesnow);
  // every run with all four phases (54 runs, 3,186 cases): the old order also cut CPC once; the new order cuts nothing but OnTheSnow
  const A4 = replayCuts({ order: OLD_ORDER, floors: MAIN_FLOORS, set: ALL4 }), C4 = replayCuts({ order: LATE_ORDER, floors: PHASE_FLOORS_MS, set: ALL4, real: true });
  assert.deepEqual(A4.cut, { onthesnow: 14, avalanche: 0, cpc: 1, enso: 0 });
  assert.deepEqual(C4.cut, { avalanche: 0, cpc: 0, enso: 0, onthesnow: 3 });
  const row = (name, r) => `  [cut rate] ${name.padEnd(34)} ${Object.entries(r.pct).map(([k, v]) => `${k} ${v}`).join(", ")}; margin at AWDB 311.5 s: ${Object.entries(r.margin).map(([k, v]) => `${k} ${v.toFixed(1)} s`).join(", ")}`;
  console.log(row("main (OTS first, ENSO floor 15 s)", A)); console.log(row("ENSO floor 5 s alone", B)); console.log(row("OnTheSnow last (this)", C));
  console.log(`  [cut rate] all 54 four-phase runs (${C4.n} cases): main ${JSON.stringify(A4.cut)}, OnTheSnow last ${JSON.stringify(C4.cut)}`);
  for (const s of [1.5, 2]) console.log(`  [cut rate] OnTheSnow ${s}x slower than recent: ENSO-5 alone ${replayCuts({ order: OLD_ORDER, floors: ENSO5_FLOORS, scale: { onthesnow: s } }).pct.onthesnow}, OnTheSnow last ${replayCuts({ order: LATE_ORDER, floors: PHASE_FLOORS_MS, scale: { onthesnow: s } }).pct.onthesnow}`);
});

test("REPLAY: the OnTheSnow floor (15 s) costs nothing on the real runs; 60 s would start cutting CPC", () => {
  const withOts = (f) => replayCuts({ order: LATE_ORDER, floors: { ...PHASE_FLOORS_MS, onthesnow: f }, set: ALL4 }).cut;
  assert.deepEqual(withOts(0), withOts(PHASE_FLOORS_MS.onthesnow), "same cuts as no floor at all");
  assert.equal(withOts(60_000).cpc, 1);
});

test("REPLAY: 'twice the slowest real time' as floors is not possible: 75 + 204 + 5 s of floors cut resort reports on 4 of the real healthy runs (OnTheSnow first); the chosen floors cut none, either order", () => {
  const lit = { avalanche: 75_200, cpc: 203_800, enso: 5_000 };
  assert.ok(Object.values(lit).reduce((a, b) => a + b, 0) > LATE_RESERVE_MS, "more than the 120 s AWDB leaves, so it cannot be had without cutting AWDB's 375 s");
  const cutRuns = (order, floors) => FIXTURE.filter((r) => r.onthesnow != null).filter((r) => {
    const one = replayCuts({ order, floors, set: [r], awdbs: [r.awdb] });   // a phase missing from a run's code needs 0 s
    return Object.values(one.cut).some((x) => x > 0);
  }).map((r) => r.id).sort();
  assert.deepEqual(cutRuns(OLD_ORDER, lit), ["48077732827", "48564040553", "50643152643", "50724899705"]);
  assert.deepEqual(cutRuns(OLD_ORDER, ENSO5_FLOORS), [], "each real run replayed with its own times: nothing cut");
  assert.deepEqual(cutRuns(LATE_ORDER, PHASE_FLOORS_MS), [], "each real run replayed with its own times: nothing cut");
});
