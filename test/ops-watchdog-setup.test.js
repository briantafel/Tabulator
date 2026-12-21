import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { runStep, newStepScript } from "./ops-watchdog-harness.mjs";

/* Item A (2026-12-21): a failed archive run that never reached its Collect step must not count as "archive on time".
 * Real shapes: run 50378480155 (2026-12-18 20:07, checkout failed after 27 s), 50494707335 (Collect ran, run red later),
 * 50495651634 (cancelled, 2 jobs). Recorded from the REST API; see test/fixtures/watchdog/. */
const hist = JSON.parse(readFileSync(new URL("./fixtures/watchdog/archive-history-2026-12-05_21.json", import.meta.url), "utf8"));
const fullJobs = JSON.parse(readFileSync(new URL("./fixtures/watchdog/jobs-50378480155.json", import.meta.url), "utf8"));
const step = newStepScript();
const H = 3600_000;
let id = 9000;
const wr = (hAgo, over = {}) => ({ id: id++, head_branch: "main", status: "completed", conclusion: "success", event: "workflow_dispatch", display_title: "Archive forecasts", created_at: new Date(Date.now() - hAgo * H).toISOString(), run_started_at: new Date(Date.now() - hAgo * H).toISOString(), ...over });
const collected = (n = 1) => ({ total_count: 2, jobs: [{ name: "gate", conclusion: "success", steps: [] }, { name: "archive", conclusion: "failure", steps: [{ name: "Set up job", conclusion: "success" }, { name: "Collect", conclusion: n ? "success" : "skipped" }] }] });
const setupDied = () => ({ total_count: 2, jobs: [{ name: "gate", conclusion: "success", steps: [] }, { name: "archive", conclusion: "failure", steps: [{ name: "Run actions/checkout@v4", conclusion: "failure" }, { name: "Collect", conclusion: "skipped" }] }] });
const go = (runs, jobs = {}, env = {}) => runStep({ run: step.run, runs, jobs, env });

test("A: the REAL run 50378480155 (checkout failed, Collect skipped) is seen as 'never reached Collect' by the jq the watchdog uses", () => {
  const f = wr(2, { id: 50378480155, conclusion: "failure" });
  const r = go([f, wr(15)], { 50378480155: fullJobs });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(r.started, "a run that died in setup is NOT a start: overdue, so a replacement is started");
  assert.match(r.stdout, /failed before Collect/);
  assert.match(r.summary, /died before Collect|failed before the Collect step/);
});

test("A: a failed run that DID reach Collect still counts as a start (unchanged)", () => {
  const f = wr(2, { conclusion: "failure" });
  const r = go([f, wr(15)], { [f.id]: collected() });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.started);
  assert.match(r.stdout, /on time/);
});

test("A: no lookup at all while a clean run is recent (the common tick is unchanged)", () => {
  const f = wr(2, { conclusion: "failure" });
  const r = go([f, wr(5)], {});
  assert.ok(!r.started); assert.equal(r.jobCalls, 0);
});

test("A: cap: one earlier setup-failed run -> replacement started; two -> NOTHING started, red, output reason=setup-cap", () => {
  const a = wr(3, { conclusion: "failure" }), b = wr(1, { conclusion: "failure" });
  const one = go([a, wr(15)], { [a.id]: setupDied() });
  assert.ok(one.started); assert.equal(one.status, 0);
  const two = go([b, a, wr(15)], { [a.id]: setupDied(), [b.id]: setupDied() });
  assert.ok(!two.started, "cap reached: no third start");
  assert.equal(two.status, 1);
  assert.match(two.stdout, /::error title=Archive runs keep failing before Collect/);
  assert.match(two.outputs, /reason=setup-cap/);
  assert.match(two.summary, /cap of 2 reached/);
});

test("A: with the cap reached, a later setup-failed run that ages out of the 13 h window frees the cap (at most 2 starts per window)", () => {
  const old = wr(12.5, { conclusion: "failure" }), mid = wr(6, { conclusion: "failure" });
  const j = (...rs) => Object.fromEntries(rs.map((r) => [r.id, setupDied()]));
  assert.equal(go([mid, old, wr(20)], j(mid, old)).status, 1);
  const old2 = wr(13.5, { conclusion: "failure" });
  const r = go([mid, old2, wr(20)], j(mid, old2));
  assert.ok(r.started, "the 13.5 h old failure is outside the window: one setup failure in window -> replacement allowed");
});

test("A: a counted run behind a setup failure ends the search (collected run 4 h old, newer setup failure 1 h old: on time)", () => {
  const good = wr(4, { conclusion: "failure" }), dead = wr(1, { conclusion: "failure" });
  const r = go([dead, good, wr(20)], { [good.id]: collected(), [dead.id]: setupDied() });
  assert.ok(!r.started, r.stdout);
});

test("A: startup_failure (0 jobs) and a run with no steps are 'never reached Collect'; a push-triggered red run 50494528268 shape (0 jobs) too", () => {
  const s = wr(2, { conclusion: "startup_failure" });
  assert.ok(go([s, wr(15)], { [s.id]: { total_count: 0, jobs: [] } }).started);
  const real = hist.runs.find((x) => x.id === 50494528268);
  assert.equal(hist.jobs[50494528268].total_count, 0);
  const p = wr(2, { conclusion: "failure", event: "push", display_title: real.display_title });
  assert.ok(go([p, wr(15)], { [p.id]: hist.jobs[50494528268] }).started);
});

test("A: an unreadable jobs answer for a failed run that matters fails loudly and starts NOTHING", () => {
  for (const raw of ["HTTP 502: Bad Gateway", "", "null", "{}", "[]"]) {
    const f = wr(2, { conclusion: "failure" });
    const r = go([f, wr(15)], { [f.id]: { raw, code: raw.startsWith("HTTP") ? 1 : 0 } });
    assert.equal(r.status, 1, `raw ${JSON.stringify(raw)}: ${r.stdout}`);
    assert.ok(!r.started);
    assert.match(r.stdout, /::error title=Watchdog cannot read the steps of failed run/);
  }
});

test("A: Snow-Forecast retry runs, skipped runs and old (>13 h) failures are never looked up or counted", () => {
  const retry = wr(2, { conclusion: "failure", display_title: "Archive forecasts (Snow-Forecast retry 1)" });
  const old = wr(14, { conclusion: "failure" });
  const r = go([retry, old, wr(15)], {});
  assert.equal(r.jobCalls, 0);
  assert.ok(r.started);
});

test("A: cancelled-run rules are unchanged: 2 jobs started (real 50495651634 shape) counts, 0 jobs (displaced) does not", () => {
  const c = wr(3, { id: 50495651634, conclusion: "cancelled" });
  assert.ok(!go([c, wr(20)], { 50495651634: hist.jobs[50495651634] }).started);
  const d = wr(3, { conclusion: "cancelled" });
  assert.ok(go([d, wr(20)], { [d.id]: { total_count: 0, jobs: [] } }).started);
});

test("A switch: SETUP_RETRY=0 restores the old rule exactly (a failed run counts, no lookup)", () => {
  const f = wr(2, { conclusion: "failure" });
  const r = go([f, wr(15)], { [f.id]: setupDied() }, { SETUP_RETRY: "0" });
  assert.ok(!r.started); assert.equal(r.jobCalls, 0);
});

test("A: the 13 h threshold and the switch values are what the workflow ships", () => {
  assert.equal(step.env.MAX_AGE_HOURS, "13");
  assert.equal(step.env.SETUP_RETRY, "1");
  assert.equal(step.env.SETUP_CAP, "2");
});

test("A: slot guard: a replacement is NOT started when the Worker starts an archive run within 120 min; it IS when the next slot is far", () => {
  const f = wr(2, { conclusion: "failure" });
  const near = go([f, wr(15)], { [f.id]: setupDied() }, { NOW_OVERRIDE: "2026-12-18T21:07:00Z" }); // slot 21:45 = 38 min away
  assert.ok(!near.started); assert.equal(near.status, 0);
  assert.match(near.stdout, /replacement waits/); assert.match(near.summary, /scheduler starts the next archive run in 38 min/);
  const far = go([f, wr(15)], { [f.id]: setupDied() }, { NOW_OVERRIDE: "2026-12-18T07:07:00Z" }); // next slot 21:45
  assert.ok(far.started);
  const edge = go([f, wr(15)], { [f.id]: setupDied() }, { NOW_OVERRIDE: "2026-12-18T19:45:00Z" }); // exactly 120 min
  assert.ok(!edge.started);
  const after = go([f, wr(15)], { [f.id]: setupDied() }, { NOW_OVERRIDE: "2026-12-18T19:44:00Z" }); // 121 min
  assert.ok(after.started);
});

test("A: a replacement is never held back by the guard when there is NO setup failure (the ordinary overdue start is unchanged)", () => {
  assert.ok(go([wr(14)], {}, { NOW_OVERRIDE: "2026-12-18T21:07:00Z" }).started);
});

test("A: the watchdog-failing issue says WHY when the cap was hit (OVERDUE_REASON=setup-cap) and keeps its old text otherwise", async () => {
  const { main: wdIssue } = await import("../scripts/ops/watchdog-issue.js");
  const posts = [];
  const gh = ([p]) => (/issues\?state=open/.test(p) ? [] : []);
  await wdIssue({ repo: "o/r", outcome: "failure", runUrl: "https://x/r", reason: "setup-cap", gh, post: (p, f) => posts.push(f.body), log: () => {} });
  await wdIssue({ repo: "o/r", outcome: "failure", runUrl: "https://x/r", reason: "", gh, post: (p, f) => posts.push(f.body), log: () => {} });
  assert.match(posts[0], /ended RED before the Collect step/);
  assert.doesNotMatch(posts[1], /before the Collect step/);
  assert.match(posts[1], /could not complete its overdue check/);
});

test("A: the workflow passes the step's reason output to the issue script", () => {
  const job = parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check;
  const st = job.steps.find((s) => /watchdog-failing issue/.test(s.name));
  assert.equal(st.env.OVERDUE_REASON, "${{ steps.overdue.outputs.reason }}");
  for (const s of job.steps.filter((x) => x.run)) assert.equal(s.shell, "bash", s.name);
  const raw = readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8");
  for (const m of raw.matchAll(/\$\{\{([^}]*)\}\}/g)) assert.doesNotMatch(m[1], /\s[-+*/%]\s|\w[-+*/%]\w/, `arithmetic inside \${{ }}: ${m[0]}`);
});
