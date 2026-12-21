import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { SCHEDULE } from "../workers/scheduler/index.js";
import { evaluate, gather, main, hourlyFiles, STALL_HOURS, FORECAST_HOURS, LABEL, FAIL_MARK, OK_MARK } from "../scripts/ops/scheduler-stall.js";

const H = 3600_000;
const NOW = Date.parse("2026-12-21T00:07:00Z");
const ago = (h) => new Date(NOW - h * H).toISOString();
const hist = JSON.parse(readFileSync(new URL("./fixtures/watchdog/scheduler-history-2026-12-06_21.json", import.meta.url), "utf8"));

test("B: the hourly set is read from the Worker's SCHEDULE (every: 1), not typed in", () => {
  const f = hourlyFiles();
  assert.deepEqual(f.sort(), [...new Set(SCHEDULE.filter((s) => s.every === 1).map((s) => s.file))].sort());
  for (const must of ["blend.yml", "wind-obs.yml", "extra-models.yml", "dynamical-history.yml", "watchdog.yml"]) assert.ok(f.includes(must), must);
  assert.ok(!f.includes("archive.yml") && !f.includes("temps.yml"));
  console.log(`  [stall] hourly Worker workflows watched: ${f.join(", ")}`);
});

const ok = () => ({ now: NOW, newest: { "blend.yml": ago(0.9), "wind-obs.yml": ago(0.9) }, forecastAt: ago(6), prevWatchdogAt: ago(1) });
test("B: thresholds: workflow dispatch > 3 h, forecast.json > 30 h, previous watchdog > 3 h; never started = stalled", () => {
  assert.equal(evaluate(ok()).stalled, false);
  assert.equal(evaluate({ ...ok(), newest: { "blend.yml": ago(3), "wind-obs.yml": ago(1) } }).stalled, false, "exactly 3 h is still fine");
  assert.match(evaluate({ ...ok(), newest: { "blend.yml": ago(3.1), "wind-obs.yml": ago(1) } }).reasons[0], /blend\.yml was last started by the scheduler 3\.1 h ago/);
  assert.equal(evaluate({ ...ok(), newest: { "blend.yml": null } }).stalled, true);
  assert.equal(evaluate({ ...ok(), forecastAt: ago(30) }).stalled, false);
  assert.equal(evaluate({ ...ok(), forecastAt: ago(30.1) }).stalled, true);
  assert.equal(evaluate({ ...ok(), forecastAt: ago(24) }).stalled, false, "one missed scrape (24 h) is not a scheduler stall");
  assert.equal(evaluate({ ...ok(), prevWatchdogAt: ago(3.5) }).stalled, true);
  assert.equal(evaluate({ ...ok(), prevWatchdogAt: null }).stalled, true);
  assert.equal(evaluate({ ...ok(), forecastAt: "garbage" }).stalled, true, "an unreadable age is never 'fine'");
  assert.ok(evaluate(ok()).lines.some((l) => /previous watchdog run 1\.0 h ago/.test(l)), "the previous watchdog age is always in the summary");
  assert.equal(STALL_HOURS, 3); assert.equal(FORECAST_HOURS, 30);
});

/* a fake gh serving the recorded history up to `tick` (this run, created at the tick, is excluded by id) */
function histGh(tick) {
  return ([path]) => {
    let m;
    if ((m = path.match(/workflows\/([\w.-]+)\/runs\?event=workflow_dispatch&per_page=5/))) {
      return { workflow_runs: (hist.dispatch[m[1]] ?? []).filter((r) => Date.parse(r.at) <= tick).slice(-5).reverse().map((r) => ({ id: r.id, created_at: r.at })) };
    }
    if (/workflows\/watchdog\.yml\/runs\?per_page=5/.test(path)) return { workflow_runs: hist.watchdog.filter((r) => Date.parse(r.at) <= tick).slice(-5).reverse().map((r) => ({ id: r.id, created_at: r.at })) };
    throw new Error("unexpected " + path);
  };
}
const forecastAtTick = (tick) => { const c = hist.forecastCommits.filter((t) => Date.parse(t) <= tick).at(-1); return new Date(Date.parse(c) - 17 * 60_000).toISOString(); };

test("B: replay over the REAL 15 days at every real watchdog run: which ticks would alert, and why", async () => {
  const posts = [], issues = [], comments = {};
  const gh = ([path]) => {
    let m;
    if (/issues\?state=open&labels=scheduler-stalled/.test(path)) return issues.filter((i) => i.state === "open").slice(0, 1);
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) return (comments[m[1]] ?? []).slice((m[3] - 1) * m[2], m[3] * m[2]);
    return cur.gh([path]);
  };
  let cur;
  const alerts = [];
  const start = Date.parse("2026-12-07T00:00:00Z");
  for (const w of hist.watchdog.filter((r) => Date.parse(r.at) >= start)) {
    const tick = Date.parse(w.at) + 20_000; // the check runs ~20 s into the run
    cur = { gh: histGh(tick) };
    const r = await main({
      repo: "o/r", runId: w.id, runUrl: "https://x/run", now: tick, gh,
      post: (p, f) => { posts.push([new Date(tick).toISOString(), p, f.body.includes(OK_MARK) ? "recovered" : "alert"]); let n; if (/\/issues$/.test(p)) { n = issues.length + 1; issues.push({ number: n, state: "open", created_at: new Date(tick).toISOString() }); comments[n] = []; } else { n = p.match(/issues\/(\d+)\/comments/)[1]; comments[n].push({ body: f.body, created_at: new Date(tick).toISOString() }); } },
      log: () => {}, readForecast: () => JSON.stringify({ generatedAt: forecastAtTick(tick) }),
    });
    if (r.stalled) alerts.push(`${new Date(tick).toISOString().slice(0, 16)}Z ${r.reasons.map((x) => x.slice(0, 70)).join(" | ")}`);
  }
  console.log(`  [stall replay] ${hist.watchdog.filter((r) => Date.parse(r.at) >= start).length} real watchdog ticks since 12-07: ${alerts.length} stalled ticks\n    ${alerts.join("\n    ") || "(none)"}\n  [stall replay] issue traffic: ${posts.map((p) => `${p[0].slice(5, 16)} ${p[1].endsWith("/issues") ? "OPEN" : p[2]}`).join("; ") || "none"}`);
  // every alert in the real 15 days is the 33 h forecast gap (12-17 21:16 -> 12-19 06:16); no hourly-workflow stall, no watchdog gap above 3 h
  for (const a of alerts) assert.match(a, /forecast\.json is/, a);
  assert.ok(posts.length <= 3, `issue traffic in 15 real days: ${posts.length}`);
});

test("B: gather: excludes the current run, reads previous watchdog age, treats an empty list as never, and a bad answer is an error", () => {
  const rows = { "blend.yml": [{ id: 5, created_at: ago(0) }, { id: 4, created_at: ago(1) }], "wind-obs.yml": [], "watchdog.yml": [{ id: 9, created_at: ago(0) }, { id: 8, created_at: ago(2.5) }] };
  const gh = ([path]) => { const m = path.match(/workflows\/([\w.-]+)\/runs/); return { workflow_runs: rows[m[1]] }; };
  const g = gather({ repo: "o/r", runId: 5, gh, files: ["blend.yml", "wind-obs.yml"], readForecast: () => JSON.stringify({ generatedAt: ago(2) }) });
  assert.equal(g.newest["blend.yml"], ago(1));
  assert.equal(g.newest["wind-obs.yml"], null);
  assert.equal(g.prevWatchdogAt, ago(0), "run 9 is not this run (5)");
  assert.throws(() => gather({ repo: "o/r", runId: 5, gh: () => ({}), files: ["blend.yml"], readForecast: () => "{}" }), /no workflow_runs/);
  assert.throws(() => gather({ repo: "o/r", runId: 5, gh, files: ["blend.yml"], readForecast: () => JSON.stringify({ generatedAt: "x" }) }), /usable generatedAt/);
  assert.throws(() => gather({ repo: "o/r", runId: 5, gh, files: ["blend.yml"], readForecast: () => "not json" }));
});

/* issue state machine: 24 ticks */
function tracker() {
  const t = { clock: 0, issues: [], comments: {}, posts: [] };
  t.gh = ([path]) => {
    let m;
    if (/issues\?state=open&labels=scheduler-stalled/.test(path)) return t.issues.filter((i) => i.state === "open").slice(0, 1);
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) return (t.comments[m[1]] ?? []).slice((m[3] - 1) * m[2], m[3] * m[2]);
    throw new Error("unexpected " + path);
  };
  t.post = (p, f) => { t.posts.push([p, f]); let m; const stamp = new Date(t.clock).toISOString(); if (/\/issues$/.test(p)) { const n = 700 + t.issues.length; t.issues.push({ number: n, state: "open", created_at: stamp }); t.comments[n] = []; } else if ((m = p.match(/issues\/(\d+)\/comments$/))) t.comments[m[1]].push({ body: f.body, created_at: stamp }); };
  return t;
}
const sim = async (t, stalledAt) => {
  const acts = [];
  for (let h = 0; h < 24; h++) {
    t.clock = NOW + h * H;
    const r = await main({ repo: "o/r", runId: 1, runUrl: "https://x/r", now: t.clock, gh: (a) => (/actions\/workflows/.test(a[0]) ? { workflow_runs: [{ id: 2, created_at: new Date(t.clock - (stalledAt(h) ? 5 : 0.5) * H).toISOString() }] } : t.gh(a)), post: t.post, log: () => {}, readForecast: () => JSON.stringify({ generatedAt: new Date(t.clock - 4 * H).toISOString() }) });
    acts.push(r.act);
  }
  return acts;
};

test("B/D: 24 ticks, scheduler down for ticks 2-13 (12 h): 1 issue opened, reminders only every 6 h (<= 3 posts), ONE recovered comment, then silence", async () => {
  const t = tracker();
  const acts = await sim(t, (h) => h >= 2 && h <= 13);
  console.log(`  [stall 24-tick sim] actions per tick: ${acts.map((a, i) => (a === "none" ? "." : `${i}:${a}`)).join(" ")}; posts=${t.posts.length}`);
  assert.equal(acts[2], "create");
  assert.deepEqual(t.posts[0][1].labels, [LABEL]);
  assert.ok(t.posts[0][1].body.includes(FAIL_MARK));
  assert.equal(acts.filter((a) => a === "comment").length, 1, "one reminder at 6 h (ticks 2..13 = 12 h: create at 2, reminder at 8)");
  assert.equal(acts.filter((a) => a === "recovered").length, 1);
  assert.equal(acts[14], "recovered");
  assert.ok(acts.slice(15).every((a) => a === "none"));
  assert.equal(t.issues.length, 1);
  assert.ok(t.posts.length <= 3);
});

test("B/D: a healthy scheduler for 24 ticks posts nothing at all", async () => {
  const t = tracker();
  await sim(t, () => false);
  assert.equal(t.posts.length, 0);
});

test("B: wired into watchdog.yml: its own step, always(), outside the archive start, timeouts under the job limit", () => {
  const job = parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check;
  const st = job.steps.find((s) => /scheduler/i.test(s.name ?? ""));
  assert.ok(st, "no scheduler step");
  assert.match(st.if, /always\(\)/);
  assert.match(st.run, /scheduler-stall\.js/);
  assert.equal(st.env.RUN_ID, "${{ github.run_id }}");
  assert.ok(job.steps.indexOf(st) > job.steps.findIndex((s) => s.id === "overdue"));
  const sum = job.steps.reduce((a, s) => a + s["timeout-minutes"], 0);
  assert.ok(sum < job["timeout-minutes"], `${sum} vs ${job["timeout-minutes"]}`);
});
