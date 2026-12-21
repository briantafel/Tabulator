import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runStep, newStepScript } from "./ops-watchdog-harness.mjs";

/* 2026-12-21 follow-up (a)+(b). a) Only runs on main can count as an archive start: a dispatch on a branch now ends GREEN without
 * scraping (archive.yml ref guard), so counting it would declare the archive "on time" when nothing was collected.
 * b) A failed run whose archive job has steps but none named exactly "Collect" is an error (red + issue), never silently
 * classified as "died in set-up" (which starts paid replacement runs). */
const oldFilterRun = readFileSync(new URL("./fixtures/watchdog/overdue-step-before-branch-filter.sh", import.meta.url), "utf8");
const hist = JSON.parse(readFileSync(new URL("./fixtures/watchdog/archive-history-2026-12-05_21.json", import.meta.url), "utf8"));
const fullJobs = JSON.parse(readFileSync(new URL("./fixtures/watchdog/jobs-50378480155.json", import.meta.url), "utf8"));
const newRun = newStepScript().run;
const H = 3600_000;
let id = 7000;
const wr = (hAgo, over = {}) => ({ id: id++, head_branch: "main", status: "completed", conclusion: "success", event: "workflow_dispatch", display_title: "Archive forecasts", created_at: new Date(Date.now() - hAgo * H).toISOString(), run_started_at: new Date(Date.now() - hAgo * H).toISOString(), ...over });

test("a: a green dispatch on a BRANCH is not an archive start: overdue main history still gets its run (the old query would have said on time)", () => {
  const runs = [wr(1, { head_branch: "ops/archive-collect-deadline" }), wr(15)];
  const now = runStep({ run: newRun, runs });
  assert.equal(now.status, 0, now.stderr); assert.ok(now.started, "last MAIN run is 15 h old: overdue, start one");
  const old = runStep({ run: oldFilterRun, runs });
  assert.ok(!old.started && /on time/.test(old.stdout), "the pre-filter script counts the branch run (this is the bug the filter closes)");
});

test("a: a branch run that is queued or running does not block the check, and a main run still does", () => {
  assert.ok(runStep({ run: newRun, runs: [wr(0.1, { head_branch: "x", status: "in_progress", conclusion: null }), wr(15)] }).started);
  const r = runStep({ run: newRun, runs: [wr(0.1, { status: "queued", conclusion: null }), wr(15)] });
  assert.ok(!r.started); assert.match(r.stdout, /queued or running/);
});

test("a: the query itself asks for branch=main (and the answer is filtered again)", () => {
  const r = runStep({ run: newRun, runs: [wr(1)] });
  assert.match(r.calls, /actions\/workflows\/archive\.yml\/runs\?per_page=10&branch=main/);
});

test("a: an answer whose runs carry no head_branch is an ERROR (red, nothing started), never 'no runs on main'", () => {
  const noField = [wr(1), wr(15)]; for (const r of noField) delete r.head_branch;
  const r = runStep({ run: newRun, runs: noField });
  assert.equal(r.status, 1); assert.ok(!r.started);
  assert.match(r.stdout, /::error title=Watchdog cannot read the archive runs::/);
  assert.match(r.summary, /could not decide/);
});

test("a: REPLAY over the 337 real hourly ticks: decisions (start / red) are identical with and without the main filter", () => {
  const D = Date.now(), T0 = Date.parse("2026-12-07T00:07:00Z"), T1 = Date.parse("2026-12-21T00:07:00Z");
  let n = 0, starts = 0, diffs = [];
  for (let tick = T0; tick <= T1; tick += H) {
    const delta = D - tick, sh = (iso) => (iso ? new Date(Date.parse(iso) + delta).toISOString() : iso);
    const w = hist.runs.filter((r) => Date.parse(r.created_at) <= tick).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, 10).map((r) => {
      const done = Date.parse(r.updated_at) <= tick;
      return { ...r, status: done ? "completed" : "in_progress", conclusion: done ? r.conclusion : null, created_at: sh(r.created_at), run_started_at: sh(r.run_started_at), updated_at: sh(r.updated_at) };
    });
    const f = (run) => { const r = runStep({ run, runs: w, jobs: hist.jobs, env: { NOW_OVERRIDE: new Date(tick).toISOString() } }); return { started: r.started, red: r.status !== 0 }; };
    const a = f(oldFilterRun), b = f(newRun);
    n++; if (b.started) starts++;
    if (a.started !== b.started || a.red !== b.red) diffs.push(new Date(tick).toISOString());
  }
  console.log(`  [branch filter replay] ${n} ticks, ${starts} starts with the filter; ticks whose decision differs from the pre-filter script: ${diffs.length}`);
  assert.deepEqual(diffs, []);
  assert.ok(hist.runs.every((r) => r.head_branch === "main"), "fixture: every real run was on main");
});

const archiveJob = (steps) => ({ total_count: 2, jobs: [{ name: "gate", conclusion: "success", steps: [] }, { name: "archive", conclusion: "failure", steps }] });
test("b: a failed run whose archive job has steps but NONE named Collect: red + ::error::, nothing started (not 'died in set-up')", () => {
  const f = wr(2, { conclusion: "failure" });
  const renamed = archiveJob([{ name: "Set up job", conclusion: "success" }, { name: "Collect sources", conclusion: "failure" }, { name: "Package raw files and Parquet", conclusion: "skipped" }]);
  const r = runStep({ run: newRun, runs: [f, wr(15)], jobs: { [f.id]: renamed } });
  assert.equal(r.status, 1, r.stdout); assert.ok(!r.started);
  assert.match(r.stdout, /::error title=Archive run \d+ has no step named Collect::/);
  assert.match(r.summary, /no step is named exactly Collect/);
});

test("b: unchanged: real run 50378480155 (Collect skipped) is still 'died in set-up'; no steps at all or no archive job is too; a run that reached Collect still counts", () => {
  const f = wr(2, { id: 50378480155, conclusion: "failure" });
  assert.ok(runStep({ run: newRun, runs: [f, wr(15)], jobs: { 50378480155: fullJobs } }).started);
  for (const jobs of [archiveJob([]), { total_count: 1, jobs: [{ name: "gate", conclusion: "failure", steps: [{ name: "Set up job", conclusion: "failure" }] }] }]) {
    const g = wr(2, { conclusion: "failure" });
    const r = runStep({ run: newRun, runs: [g, wr(15)], jobs: { [g.id]: jobs } });
    assert.equal(r.status, 0, r.stdout); assert.ok(r.started); assert.match(r.stdout, /failed before Collect/);
  }
  const h = wr(2, { conclusion: "failure" });
  const ok = runStep({ run: newRun, runs: [h, wr(15)], jobs: { [h.id]: archiveJob([{ name: "Set up job", conclusion: "success" }, { name: "Collect", conclusion: "failure" }]) } });
  assert.ok(!ok.started); assert.match(ok.stdout, /on time/);
});
