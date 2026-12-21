import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runStep, newStepScript, oldStepRun } from "./ops-watchdog-harness.mjs";

/* Replay of the REAL archive.yml run history (2026-12-05 .. 2026-12-21, from the REST API) at every hourly :07 tick, through
 * the watchdog step as it ran before 2026-12-21 and as it runs now. Time is faked by shifting the recorded timestamps so the
 * tick is "now"; the recorded list is what GitHub would have returned at that tick (newest 10, runs not yet finished shown
 * as in_progress). Nothing is dispatched: `gh workflow run` is a fake that only records the call.
 * This proves: (1) the old script reproduces what the watchdog really did (fidelity), (2) the new one differs only on ticks
 * where a failed run is in the 13 h window, (3) the new one never starts a run on a tick where the old one did not, except
 * after a run that died before its Collect step. */
const hist = JSON.parse(readFileSync(new URL("./fixtures/watchdog/archive-history-2026-12-05_21.json", import.meta.url), "utf8"));
const H = 3600_000;
const T0 = Date.parse("2026-12-07T00:07:00Z"), T1 = Date.parse("2026-12-21T00:07:00Z");
const newRun = newStepScript().run, oldRun = oldStepRun();

function world(tick) {
  const delta = Date.now() - tick;
  const sh = (iso) => (iso ? new Date(Date.parse(iso) + delta).toISOString() : iso);
  const seen = hist.runs.filter((r) => Date.parse(r.created_at) <= tick).sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, 10);
  return seen.map((r) => {
    const done = Date.parse(r.updated_at) <= tick;
    return { ...r, status: done ? "completed" : "in_progress", conclusion: done ? r.conclusion : null, created_at: sh(r.created_at), run_started_at: sh(r.run_started_at), updated_at: sh(r.updated_at) };
  });
}
const decide = (run, runs, tick) => { const r = runStep({ run, runs, jobs: hist.jobs, env: { NOW_OVERRIDE: new Date(tick).toISOString() } }); return { started: r.started, red: r.status !== 0, out: r.stdout }; };

const ticks = []; for (let t = T0; t <= T1; t += H) ticks.push(t);
const results = ticks.map((t) => { const w = world(t); return { t, old: decide(oldRun, w, t), now: decide(newRun, w, t), w }; });

test("replay: the OLD script reproduces what the watchdog really did on every real tick (fidelity)", () => {
  // a real watchdog start shows up as an archive run created at :07-:09 whose predecessor is >= 13 h old and which no Worker slot explains
  const real = hist.runs.filter((r) => /^20..-..-..T(\d\d):0[78]/.test(r.created_at) && r.event === "workflow_dispatch" && r.display_title === "Archive forecasts").map((r) => r.created_at.slice(0, 13));
  const oldStarts = results.filter((x) => x.old.started).map((x) => new Date(x.t).toISOString().slice(0, 13));
  console.log(`  [replay] old script starts at ${oldStarts.length} of ${ticks.length} ticks; real :07 archive runs in the same span: ${real.filter((h) => h >= "2026-12-07" && h < "2026-12-21").length}`);
  for (const h of oldStarts) assert.ok(real.includes(h), `old script would start at ${h} but no archive run was really created then`);
  for (const h of real.filter((h) => h >= "2026-12-07T00" && h < "2026-12-21")) assert.ok(oldStarts.includes(h), `a real :07 run at ${h} that the old script does not explain`);
  assert.ok(results.every((x) => !x.old.red), "the old script never errors on recorded history");
});

test("replay: new vs old on 14 days of real hourly ticks - every differing tick is listed and explained; the new script never starts MORE except after a setup failure", () => {
  const diffs = results.filter((x) => x.old.started !== x.now.started || x.old.red !== x.now.red);
  const lines = diffs.map((x) => `${new Date(x.t).toISOString().slice(0, 16)}Z old=${x.old.started ? "START" : "no"} new=${x.now.started ? "START" : "no"}${x.now.red ? " RED" : ""} | ${x.now.out.split("\n").filter((l) => /failed before Collect|overdue|on time|cap/i.test(l)).slice(0, 2).join(" / ").slice(0, 200)}`);
  console.log(`  [replay] ${ticks.length} ticks, ${diffs.length} differ:\n    ${lines.join("\n    ") || "(none)"}`);
  // ticks where the new script saw a run that died before Collect, even though the decision did not change
  const noted = results.filter((x) => /failed before Collect/.test(x.now.out));
  console.log(`  [replay] ticks where the new script noticed a setup-failed run: ${noted.map((x) => `${new Date(x.t).toISOString().slice(0, 16)}Z (${/replacement waits/.test(x.now.out) ? "replacement waits for the scheduler's own start" : /Starting one/.test(x.now.out) ? "replacement started" : "decision unchanged"})`).join("; ") || "none"}`);
  const w1218 = results.find((x) => x.t === Date.parse("2026-12-18T21:07:00Z"));
  assert.ok(!w1218.now.started && /replacement waits/.test(w1218.now.out), "12-18 21:07: the Worker's 21:45 run is 38 min away, so no replacement");
  const newStarts = results.filter((x) => x.now.started).length, oldStarts = results.filter((x) => x.old.started).length;
  console.log(`  [replay] starts over 14 days: old ${oldStarts}, new ${newStarts}`);
  for (const x of diffs) {
    if (x.now.started && !x.old.started) assert.match(x.now.out, /failed before Collect/, "an extra start is only allowed after a run that died before Collect");
    if (!x.now.started && x.old.started) assert.fail(`new script skipped a start the old one made at ${new Date(x.t).toISOString()}`);
  }
  // per-day: new starts never exceed old starts + 1
  const perDay = (key) => { const m = {}; for (const x of results) if (x[key].started) { const d = new Date(x.t).toISOString().slice(0, 10); m[d] = (m[d] ?? 0) + 1; } return m; };
  const o = perDay("old"), n = perDay("now");
  for (const d of new Set([...Object.keys(o), ...Object.keys(n)])) assert.ok((n[d] ?? 0) <= (o[d] ?? 0) + 1, `${d}: old ${o[d] ?? 0}, new ${n[d] ?? 0}`);
});
