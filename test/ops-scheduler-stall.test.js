import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { SCHEDULE } from "../workers/scheduler/index.js";
import { evaluate, gather, main, hourlyFiles, STALL_HOURS, FORECAST_HOURS, LABEL, FAIL_MARK, OK_MARK, STALE_LABEL, STALE_TITLE, STALE_FAIL_MARK, STALE_OK_MARK } from "../scripts/ops/scheduler-stall.js";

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
  assert.equal(evaluate({ ...ok(), forecastAt: ago(30.1) }).stalled, false, "a stale forecast is its OWN condition (forecast-stale), not a scheduler stall");
  assert.equal(evaluate({ ...ok(), forecastAt: ago(30) }).forecastStale, false);
  assert.equal(evaluate({ ...ok(), forecastAt: ago(30.1) }).forecastStale, true);
  assert.equal(evaluate({ ...ok(), forecastAt: ago(24) }).stalled, false, "one missed scrape (24 h) is not a scheduler stall");
  assert.equal(evaluate({ ...ok(), prevWatchdogAt: ago(3.5) }).stalled, true);
  assert.equal(evaluate({ ...ok(), prevWatchdogAt: null }).stalled, true);
  assert.equal(evaluate({ ...ok(), forecastAt: "garbage" }).stalled, true, "an unreadable age is never 'fine': red, not 'stale'");
  assert.equal(evaluate({ ...ok(), forecastAt: "garbage" }).forecastStale, false);
  assert.ok(evaluate(ok()).lines.some((l) => /previous watchdog run 1\.0 h ago/.test(l)), "the previous watchdog age is always in the summary");
  assert.equal(STALL_HOURS, 3); assert.equal(FORECAST_HOURS, 30);
});

/* a fake gh serving the recorded history up to `tick` (this run, created at the tick, is excluded by id) */
function histGh(tick) {
  return ([path]) => {
    let m;
    // health.yml and guard.yml (2026-12-27) did not exist in the recorded period: the replay treats them as on time
    if (/workflows\/(health|guard)\.yml\/runs\?event=workflow_dispatch/.test(path)) return { workflow_runs: [{ id: 0, created_at: new Date(tick).toISOString() }] };
    if (/workflows\/[\w.-]+$/.test(path)) return { state: "active" };
    if ((m = path.match(/workflows\/([\w.-]+)\/runs\?event=workflow_dispatch&per_page=5/))) {
      return { workflow_runs: (hist.dispatch[m[1]] ?? []).filter((r) => Date.parse(r.at) <= tick).slice(-5).reverse().map((r) => ({ id: r.id, created_at: r.at })) };
    }
    if (/workflows\/watchdog\.yml\/runs\?per_page=5/.test(path)) return { workflow_runs: hist.watchdog.filter((r) => Date.parse(r.at) <= tick).slice(-5).reverse().map((r) => ({ id: r.id, created_at: r.at })) };
    throw new Error("unexpected " + path);
  };
}
const forecastAtTick = (tick) => { const c = hist.forecastCommits.filter((t) => Date.parse(t) <= tick).at(-1); return new Date(Date.parse(c) - 17 * 60_000).toISOString(); };

/* a fake issue tracker keyed by label: open issue per label, comments, and every post stamped with the simulated time */
function labelTracker() {
  const t = { clock: 0, issues: [], comments: {}, posts: [] };
  const stamp = () => new Date(t.clock).toISOString();
  t.gh = ([path]) => {
    let m;
    if ((m = path.match(/issues\?state=open&labels=([\w-]+)/))) return t.issues.filter((i) => i.state === "open" && i.label === m[1]).slice(0, 1);
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) return (t.comments[m[1]] ?? []).slice((m[3] - 1) * m[2], m[3] * m[2]);
    return null;
  };
  t.post = (p, f) => {
    let n;
    if (/\/issues$/.test(p)) { n = 700 + t.issues.length; t.issues.push({ number: n, state: "open", label: f.labels[0], created_at: stamp() }); t.comments[n] = []; t.posts.push({ at: stamp(), label: f.labels[0], kind: "OPEN", title: f.title, body: f.body }); }
    else { n = p.match(/issues\/(\d+)\/comments$/)[1]; t.comments[n].push({ body: f.body, created_at: stamp() }); const lab = t.issues.find((i) => i.number === Number(n)).label; t.posts.push({ at: stamp(), label: lab, kind: f.body.includes(OK_MARK) || f.body.includes(STALE_OK_MARK) ? "recovered" : "reminder", body: f.body }); }
  };
  return t;
}

/* The replay over the REAL 15 days at every real watchdog run. "before" = the code as it was before 2026-12-21 (a stale forecast was a
   scheduler stall: the step turned red on every tick). Its numbers are pinned here from running it on the same fixture. */
const BEFORE = { stalledTicks: 4, issuePosts: 2 };   // measured 2026-12-21 by running the old module over this fixture: red at 12-19 03:07, 04:07, 05:07, 06:07; issue OPEN 03:07, recovered 07:07
test("e: replay over the REAL 15 days at every real watchdog run: the 33 h forecast gap is a forecast-stale condition, the step stays green, the scheduler is never blamed", async () => {
  const t = labelTracker();
  const redAlerts = [], staleTicks = [];
  const start = Date.parse("2026-12-07T00:00:00Z");
  const ticks = hist.watchdog.filter((r) => Date.parse(r.at) >= start);
  for (const w of ticks) {
    const tick = Date.parse(w.at) + 20_000; // the check runs ~20 s into the run
    t.clock = tick;
    const logs = [];
    const gh = (a) => t.gh(a) ?? histGh(tick)(a);
    const r = await main({ repo: "o/r", runId: w.id, runUrl: "https://x/run", now: tick, gh, post: t.post, log: (x) => logs.push(x), readForecast: () => JSON.stringify({ generatedAt: forecastAtTick(tick) }) });
    if (r.stalled) redAlerts.push(`${new Date(tick).toISOString().slice(0, 16)}Z ${r.reasons.map((x) => x.slice(0, 70)).join(" | ")}`);
    if (r.forecastStale) { staleTicks.push(new Date(tick).toISOString().slice(0, 16) + "Z"); assert.ok(logs.some((l) => /^::warning title=Forecast data is stale::/.test(l)) && !logs.some((l) => /^::error/.test(l)), "a warning, never an ::error::"); }
  }
  const by = (label) => t.posts.filter((p) => p.label === label);
  console.log(`  [stall replay] ${ticks.length} real watchdog ticks since 12-07. BEFORE (pinned): ${BEFORE.stalledTicks} red ticks, ${BEFORE.issuePosts} issue posts, all blaming the scheduler (forecast.json 30.1-33 h old). NOW: ${redAlerts.length} red ticks (scheduler/watchdog); forecast-stale ticks (green, own issue): ${staleTicks.length} (${staleTicks[0] ?? "-"} .. ${staleTicks.at(-1) ?? "-"}); issue traffic: scheduler-stalled ${by(LABEL).length} posts, forecast-stale ${by(STALE_LABEL).map((p) => `${p.at.slice(5, 16)} ${p.kind}`).join("; ") || "none"}`);
  assert.deepEqual(redAlerts, [], "no scheduler / watchdog-gap stall in the real 15 days (the largest hourly gap was 1.0 h)");
  assert.equal(by(LABEL).length, 0, "the scheduler is never blamed for a stale forecast");
  assert.ok(staleTicks.length >= 1, "the 33 h gap is seen");
  const st = by(STALE_LABEL);
  assert.equal(st.filter((p) => p.kind === "OPEN").length, 1, "opened once");
  assert.equal(st.filter((p) => p.kind === "recovered").length, 1, "one recovered comment");
  assert.ok(st.length <= 3, `forecast-stale issue traffic: ${st.length}`);
  assert.match(st[0].title, /scrape is the likely cause/);
  assert.ok(!/scheduler stalled|Check the Worker|Cron Events/i.test(st[0].body.replace(/not the scheduler|scheduler itself looks fine|scheduler stalled" issue/g, "")), "the stale issue does not tell the owner to look at the Worker");
});

test("B: gather: excludes the current run, reads previous watchdog age, treats an empty list as never, and a bad answer is an error", () => {
  const rows = { "blend.yml": [{ id: 5, created_at: ago(0) }, { id: 4, created_at: ago(1) }], "wind-obs.yml": [], "watchdog.yml": [{ id: 9, created_at: ago(0) }, { id: 8, created_at: ago(2.5) }] };
  const gh = ([path]) => { if (/workflows\/[\w.-]+$/.test(path)) return { state: "active" }; const m = path.match(/workflows\/([\w.-]+)\/runs/); return { workflow_runs: rows[m[1]] }; };
  const g = gather({ repo: "o/r", runId: 5, gh, files: ["blend.yml", "wind-obs.yml"], readForecast: () => JSON.stringify({ generatedAt: ago(2) }) });
  assert.equal(g.newest["blend.yml"], ago(1));
  assert.equal(g.newest["wind-obs.yml"], null);
  assert.equal(g.prevWatchdogAt, ago(0), "run 9 is not this run (5)");
  assert.throws(() => gather({ repo: "o/r", runId: 5, gh: ([p]) => (/workflows\/[\w.-]+$/.test(p) ? { state: "active" } : {}), files: ["blend.yml"], readForecast: () => "{}" }), /no workflow_runs/);
  assert.throws(() => gather({ repo: "o/r", runId: 5, gh, files: ["blend.yml"], readForecast: () => JSON.stringify({ generatedAt: "x" }) }), /usable generatedAt/);
  assert.throws(() => gather({ repo: "o/r", runId: 5, gh, files: ["blend.yml"], readForecast: () => "not json" }));
});

/* issue state machine: 24 ticks */
function tracker() {
  const t = { clock: 0, issues: [], comments: {}, posts: [] };
  t.gh = ([path]) => {
    let m;
    if ((m = path.match(/issues\?state=open&labels=([\w-]+)/))) return t.issues.filter((i) => i.state === "open" && i.label === m[1]).slice(0, 1);
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) return (t.comments[m[1]] ?? []).slice((m[3] - 1) * m[2], m[3] * m[2]);
    throw new Error("unexpected " + path);
  };
  t.post = (p, f) => { t.posts.push([p, f]); let m; const stamp = new Date(t.clock).toISOString(); if (/\/issues$/.test(p)) { const n = 700 + t.issues.length; t.issues.push({ number: n, state: "open", label: f.labels[0], created_at: stamp }); t.comments[n] = []; } else if ((m = p.match(/issues\/(\d+)\/comments$/))) t.comments[m[1]].push({ body: f.body, created_at: stamp }); };
  return t;
}
const sim = async (t, stalledAt, staleAt = () => false, out = {}) => {
  const acts = [];
  out.stalled = []; out.staleActs = []; out.stale = [];
  for (let h = 0; h < 24; h++) {
    t.clock = NOW + h * H;
    const r = await main({ repo: "o/r", runId: 1, runUrl: "https://x/r", now: t.clock, gh: (a) => (/actions\/workflows\/[\w.-]+$/.test(a[0]) ? { state: "active" } : /actions\/workflows/.test(a[0]) ? { workflow_runs: [{ id: 2, created_at: new Date(t.clock - (stalledAt(h) ? 5 : 0.5) * H).toISOString() }] } : t.gh(a)), post: t.post, log: () => {}, readForecast: () => JSON.stringify({ generatedAt: new Date(t.clock - (staleAt(h) ? 40 : 4) * H).toISOString() }) });
    acts.push(r.act); out.stalled.push(r.stalled); out.staleActs.push(r.staleAct); out.stale.push(r.forecastStale);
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

test("e: 24 ticks, scheduler healthy but forecast.json 40 h old for ticks 2-13: ONE forecast-stale issue (scrape named as the likely cause), reminder every 6 h, ONE recovered comment, the step is green on every tick, no scheduler issue", async () => {
  const t = tracker(), out = {};
  await sim(t, () => false, (h) => h >= 2 && h <= 13, out);
  const staleActs = out.staleActs;
  console.log(`  [forecast-stale 24-tick sim] actions per tick: ${staleActs.map((a, i) => (a === "none" ? "." : `${i}:${a}`)).join(" ")}; posts=${t.posts.length}`);
  assert.ok(out.stalled.every((x) => x === false), "never red (never exit 1) for a stale forecast alone");
  assert.equal(staleActs[2], "create");
  assert.equal(staleActs.filter((a) => a === "comment").length, 1);
  assert.equal(staleActs[14], "recovered"); assert.equal(staleActs.filter((a) => a === "recovered").length, 1);
  assert.ok(staleActs.slice(15).every((a) => a === "none"));
  assert.equal(t.posts.length, 3);
  const [path, f] = t.posts[0];
  assert.equal(path, "repos/o/r/issues"); assert.deepEqual(f.labels, [STALE_LABEL]); assert.equal(f.title, STALE_TITLE);
  assert.match(f.title, /scrape is the likely cause, not the scheduler/);
  assert.ok(f.body.includes(STALE_FAIL_MARK) && !f.body.includes(FAIL_MARK));
  assert.match(f.body, /forecast\.yml/);
  assert.ok(t.posts[2][1].body.includes(STALE_OK_MARK));
  assert.ok(t.posts.every(([, b]) => !(b.labels ?? []).includes(LABEL)));
});

test("e: a scheduler stall AND a stale forecast together: two separate issues, the step is red (the scheduler part)", async () => {
  const t = tracker(), out = {};
  await sim(t, (h) => h === 3, (h) => h === 3, out);
  assert.equal(out.stalled[3], true); assert.equal(out.stale[3], true);
  assert.deepEqual(t.issues.map((i) => i.label).sort(), [STALE_LABEL, LABEL].sort());
});

test("e: a disabled-by-hand hourly workflow (dynamical-history.yml) is skipped silently and listed in the summary; any other non-active state is still checked; a state we cannot read is an error", () => {
  const rows = (f) => ({ "blend.yml": [{ id: 4, created_at: ago(0.5) }], "dynamical-history.yml": [], "watchdog.yml": [{ id: 8, created_at: ago(1) }] })[f];
  const mk = (state) => ([path]) => {
    if (/workflows\/[\w.-]+$/.test(path)) return { state: path.endsWith("dynamical-history.yml") ? state : "active" };
    return { workflow_runs: rows(path.match(/workflows\/([\w.-]+)\/runs/)[1]) };
  };
  const run = (state) => gather({ repo: "o/r", runId: 1, gh: mk(state), files: ["blend.yml", "dynamical-history.yml"], readForecast: () => JSON.stringify({ generatedAt: ago(2) }) });
  const off = run("disabled_manually");
  assert.deepEqual(off.skipped, ["dynamical-history.yml"]); assert.ok(!("dynamical-history.yml" in off.newest));
  const ev = evaluate({ now: NOW, ...off });
  assert.equal(ev.stalled, false); assert.ok(ev.lines.some((l) => /dynamical-history\.yml: skipped \(disabled by hand/.test(l)));
  // active with no dispatch at all = never started = stalled (unchanged)
  assert.equal(evaluate({ now: NOW, ...run("active") }).stalled, true);
  // GitHub switched it off itself (not the owner): the Worker's dispatch would fail on it, so it stays checked
  assert.equal(evaluate({ now: NOW, ...run("disabled_inactivity") }).stalled, true);
  assert.throws(() => gather({ repo: "o/r", runId: 1, gh: ([p]) => (/workflows\/[\w.-]+$/.test(p) ? {} : { workflow_runs: [] }), files: ["blend.yml"], readForecast: () => JSON.stringify({ generatedAt: ago(2) }) }), /no state in the answer/);
});

test("e: the step stays green for a stale forecast alone and red for a stall (exit code of the script's own logic)", async () => {
  const src = readFileSync(new URL("../scripts/ops/scheduler-stall.js", import.meta.url), "utf8");
  assert.match(src, /if \(r\.stalled\) process\.exit\(1\)/, "only `stalled` exits 1; forecastStale does not");
});
