import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { unreported, main, marker, LOOKBACK_HOURS, allPages } from "../scripts/ops/cancelled-runs.js";
import { main as wdIssue, decide as wdDecide, LABEL as WD_LABEL, REMIND_MS, FAIL_MARK, OK_MARK } from "../scripts/ops/watchdog-issue.js";

const NOW = Date.parse("2026-12-19T20:00:00Z");
const iso = (hAgo) => new Date(NOW - hAgo * 3600_000).toISOString();
const run = (id, hAgo, conclusion = "cancelled") => ({ id, head_branch: "main", conclusion, created_at: iso(hAgo), event: "workflow_dispatch", html_url: `https://x/runs/${id}` });

test("only cancelled runs inside the look-back window and not yet reported are returned", () => {
  const runs = [run(1, 2), run(2, 30), run(3, 3, "success"), run(4, 5), run(5, 1, "failure")];
  const got = unreported(runs, { now: NOW, reportedText: `see ${marker(4)}` }).map((r) => r.id);
  assert.deepEqual(got, [1]);
  assert.equal(LOOKBACK_HOURS, 26);
});

function fakeGh({ cancelled = {}, issues = {}, jobs = {}, comments = {}, reopenFails = false }) {
  const posts = [], reopened = [], queries = [];
  const page = (all, path) => { const m = path.match(/per_page=(\d+)&page=(\d+)/); const n = Number(m[1]), pg = Number(m[2]); return all.slice((pg - 1) * n, pg * n); };
  const gh = ([path]) => {
    let m;
    queries.push(path);
    if ((m = path.match(/workflows\/([\w.-]+)\/runs\?status=cancelled/))) return { workflow_runs: cancelled[m[1]] ?? [] };
    if ((m = path.match(/issues\?state=(open|closed)&labels=([\w-]+)/))) return page((issues[m[2]] ?? []).filter((i) => (m[1] === "closed") === (i.state === "closed")), path);
    if ((m = path.match(/issues\/(\d+)\/comments\?/))) return page(comments[m[1]] ?? [], path);
    if ((m = path.match(/actions\/runs\/(\d+)\/jobs/))) return { total_count: jobs[m[1]] ?? 0 };
    throw new Error("unexpected " + path);
  };
  const reopen = (p) => { if (reopenFails) throw new Error("403 forbidden"); const n = Number(p.match(/issues\/(\d+)$/)[1]); reopened.push(n); for (const l of Object.values(issues)) for (const i of l) if (i.number === n) i.state = "open"; };
  const post = (p, f) => { posts.push([p, f]); if (/\/issues$/.test(p)) (issues[f.labels[0]] ??= []).push({ number: 900 + posts.length, body: f.body, state: "open" }); };
  return { gh, posts, post, reopen, reopened, queries, issues };
}

test("scenario: a scheduled archive run displaced from the queue (0 jobs) raises a new issue, once", async () => {
  const f = fakeGh({ cancelled: { "archive.yml": [run(77, 3)] } });
  const logs = [];
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, log: (s) => logs.push(s) }), 1);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0][0], "repos/o/r/issues");
  assert.deepEqual(f.posts[0][1].labels, ["archive-failure"]);
  assert.match(f.posts[0][1].body, /BEFORE any job started/);
  assert.match(f.posts[0][1].body, new RegExp(marker(77)));
  assert.match(logs.join("\n"), /::error title=archive\.yml run 77 was cancelled::displaced/);
});

test("scenario: already reported in a comment -> nothing posted on the next hourly pass", async () => {
  const f = fakeGh({ cancelled: { "archive.yml": [run(77, 3)] }, issues: { "archive-failure": [{ number: 9, body: "old" }] }, comments: { 9: [{ body: `x ${marker(77)}` }] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, log: () => {} }), 0);
  assert.equal(f.posts.length, 0);
});

test("scenario: a job-timeout cancel (jobs started) comments on the open issue instead of opening another", async () => {
  const f = fakeGh({ cancelled: { "forecast.yml": [run(88, 2)] }, issues: { "scrape-failure": [{ number: 4, body: "" }] }, jobs: { 88: 2 } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, log: () => {} }), 1);
  assert.equal(f.posts[0][0], "repos/o/r/issues/4/comments");
  assert.match(f.posts[0][1].body, /cancelled while running/);
});

/* The watchdog step itself, run in bash against a fake `gh`. */
const wd = parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check.steps.find((s) => /Start the archive/.test(s.name));
/* Fake `gh api`: the run list for .../archive.yml/runs, and for .../actions/runs/<id>/jobs the job count (what `--jq .total_count` prints). */
function watchdog(runs, jobs = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wd-")); mkdirSync(join(dir, "bin"));
  // jobs[id] is a number (printed, exit 0) or { out, code } (printed, then exit with code: simulates an API error)
  const jobCase = Object.entries(jobs).map(([id, n]) => { const o = typeof n === "object" ? n : { out: n, code: 0 }; return `*/actions/runs/${id}/jobs*) printf '%s\\n' '${o.out}'; exit ${o.code};;`; }).join("\n");
  writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\nif [ "$1" = api ]; then case "$2" in\n${jobCase}\n*/actions/runs/*/jobs*) echo 0;;\n*) cat <<'EOF2'\n${JSON.stringify({ workflow_runs: runs })}\nEOF2\n;;\nesac; fi\n`);
  chmodSync(join(dir, "bin/gh"), 0o755);
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", wd.run], { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, REPO: "o/r", MAX_AGE_HOURS: "13", SETUP_RETRY: wd.env.SETUP_RETRY, SETUP_CAP: wd.env.SETUP_CAP, SLOT_WAIT_MIN: wd.env.SLOT_WAIT_MIN, NOW_OVERRIDE: "2026-01-01T10:00:00Z", GITHUB_STEP_SUMMARY: join(dir, "sum.md") }, encoding: "utf8" });
  let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
  return { ...r, started: /gh workflow run archive\.yml/.test(calls), calls, jobCalls: (calls.match(/\/jobs/g) ?? []).length };
}
let nextId = 1000;
const wr = (hAgo, over) => ({ id: nextId++, head_branch: "main", status: "completed", conclusion: "success", display_title: "Archive forecasts", run_started_at: new Date(Date.now() - hAgo * 3600_000).toISOString(), ...over });

test("watchdog: a displaced (cancelled) scheduled run plus a recent Snow-Forecast retry is NOT 'on time': it starts a full run", () => {
  const r = watchdog([wr(10, { display_title: "Archive forecasts (Snow-Forecast retry 1)" }), wr(14, { conclusion: "cancelled" }), wr(26)]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.started, r.stdout);
  assert.match(r.stdout, /Archive overdue/);
});

test("watchdog: unchanged behaviour when a full pass ran recently (13 h threshold untouched)", () => {
  assert.ok(!watchdog([wr(5), wr(17)]).started);
  assert.ok(watchdog([wr(14)]).started);
  assert.match(wd.env.MAX_AGE_HOURS, /13/);
  assert.ok(!watchdog([wr(1, { status: "in_progress", conclusion: null }), wr(20)]).started, "a running run means nothing to do");
});

/* Runaway guard (2026-12-19 review): a cancelled run that STARTED a job (a job timeout ends "cancelled") must count as a
 * start, or hourly timeouts would start a full paid 357-page scrape every hour. A displaced run (0 jobs) must not count. */
test("watchdog: a timed-out (cancelled, job started) run counts as a start; a displaced (0 jobs) run does not", () => {
  const timedOut = wr(5, { conclusion: "cancelled" });
  assert.ok(!watchdog([timedOut, wr(20)], { [timedOut.id]: 1 }).started, "a run that started and timed out 5 h ago: no new scrape yet");
  const displaced = wr(5, { conclusion: "cancelled" });
  assert.ok(watchdog([displaced, wr(20)], { [displaced.id]: 0 }).started, "displaced before any job: still overdue");
});

test("watchdog simulation: hourly ticks over 72 h (trace printed)", () => {
  const H = 3600_000;
  // Each scenario is a function: given the sim hour and the runs so far, what does a watchdog-started run end as?
  const simulate = (name, { seed, endOf, hours = 72 }) => {
    const runs = seed.map((r) => ({ ...r })); // r = {id, at (sim hour of start), title, conclusion, jobs}
    const starts = [];
    for (let t = 0; t < hours; t++) {
      const asOf = (r) => ({ id: r.id, head_branch: "main", status: t - r.at < (r.lasts ?? 1) ? "in_progress" : "completed", conclusion: t - r.at < (r.lasts ?? 1) ? null : r.conclusion, display_title: r.title ?? "Archive forecasts", run_started_at: new Date(Date.now() - (t - r.at) * H).toISOString() });
      const visible = runs.filter((r) => r.at <= t).map(asOf).reverse();
      const jobs = Object.fromEntries(runs.map((r) => [r.id, r.jobs ?? 1]));
      const res = watchdog(visible, jobs);
      assert.equal(res.status, 0, res.stderr);
      if (res.started) { starts.push(t); runs.push({ id: nextId++, at: t, ...endOf(t) }); }
    }
    console.log(`  [sim] ${name}: watchdog-started runs at hour(s) ${JSON.stringify(starts)} (${starts.length} in ${hours} h)`);
    return starts;
  };
  const ok = { conclusion: "success", jobs: 1, lasts: 1 };
  const to = { conclusion: "cancelled", jobs: 1, lasts: 1 };
  // normal day: the Worker starts a good run every 12 h (hours 0, 12, ...), so the watchdog never starts one
  const normal = simulate("normal day (good run every 12 h)", { seed: [0, 12, 24, 36, 48, 60].map((at) => ({ id: nextId++, at, ...ok })), endOf: () => ok });
  assert.deepEqual(normal, []);
  // repeated 60-min timeouts: the only run is 14 h old at hour 0; every watchdog-started run times out. At most one per 13 h.
  const timeouts = simulate("every run times out after 60 min", { seed: [{ id: nextId++, at: -14, ...ok }], endOf: () => to });
  assert.ok(timeouts.length >= 1 && timeouts.length <= Math.ceil(72 / 13), `runaway: ${timeouts}`);
  for (let i = 1; i < timeouts.length; i++) assert.ok(timeouts[i] - timeouts[i - 1] >= 13, `starts closer than 13 h: ${timeouts}`);
  // displaced scheduled run (0 jobs, cancelled) + a recent Snow-Forecast retry + an old good run: must start ONE full run, then settle
  const displaced = simulate("displaced scheduled run + recent retry", {
    seed: [{ id: nextId++, at: -26, ...ok }, { id: nextId++, at: -14, conclusion: "cancelled", jobs: 0 }, { id: nextId++, at: -10, title: "Archive forecasts (Snow-Forecast retry 1)", ...ok }],
    endOf: () => ok,
  });
  // (no Worker in this sim, so a later start at 13 h is just the next overdue check: what matters is exactly one start in the first 13 h)
  assert.deepEqual(displaced.filter((h) => h < 13), [0]);
});

/* Spam guard (2026-12-19 review): issue #1 passes 100 comments; the dedupe markers must still be found. */
test("scenario: more than 100 comments on the issue: a marker on page 2 or 3 is still found, nothing re-posted", async () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => ({ body: `noise ${i}` }));
  const cs = [...filler(100), ...filler(60), { body: `old report ${marker(77)}` }, ...filler(10)]; // marker is comment 161: page 2
  const f = fakeGh({ cancelled: { "archive.yml": [run(77, 3)] }, issues: { "archive-failure": [{ number: 1, body: "x", state: "open" }] }, comments: { 1: cs } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, log: () => {} }), 0);
  assert.equal(f.posts.length, 0);
  // and with the marker on page 3 of 250
  const f2 = fakeGh({ cancelled: { "archive.yml": [run(77, 3)] }, issues: { "archive-failure": [{ number: 1, body: "x" }] }, comments: { 1: [...filler(220), { body: marker(77) }, ...filler(29)] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f2.gh, post: f2.post, log: () => {} }), 0);
  // a genuinely new run is still reported on that issue
  const f3 = fakeGh({ cancelled: { "archive.yml": [run(77, 3), run(78, 2)] }, issues: { "archive-failure": [{ number: 1, body: "x" }] }, comments: { 1: [...filler(130), { body: marker(77) }] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f3.gh, post: f3.post, log: () => {} }), 1);
  assert.match(f3.posts[0][1].body, new RegExp(marker(78)));
  assert.equal(f3.posts[0][0], "repos/o/r/issues/1/comments");
});

test("allPages: an endless list is an error, not a silent truncation", () => {
  assert.throws(() => allPages(() => Array.from({ length: 100 }, () => ({})), "x", { maxPages: 3 }), /refusing to guess/);
});

const mainOf = (f) => main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, reopen: f.reopen, log: () => {} });
const openIssues = (f, label = "archive-failure") => f.issues[label].filter((i) => i.state !== "closed");

test("B: issue closed 5 h ago + a new cancelled run: the issue is REOPENED and commented (visible in the open list); its old marker is still honoured", async () => {
  const closed = { number: 1, body: "", state: "closed", closed_at: iso(5) };
  const f = fakeGh({ cancelled: { "archive.yml": [run(77, 8), run(78, 2)] }, issues: { "archive-failure": [closed] }, comments: { 1: [{ body: marker(77) }] } });
  assert.equal(await mainOf(f), 1);
  assert.deepEqual(f.reopened, [1], "reopened before commenting");
  assert.equal(f.posts[0][0], "repos/o/r/issues/1/comments");
  assert.match(f.posts[0][1].body, new RegExp(marker(78)));
  assert.doesNotMatch(f.posts[0][1].body, new RegExp(marker(77)));
  assert.equal(openIssues(f).length, 1, "the report is on an OPEN issue");
});

test("B: reopen refused (permissions) -> a NEW open issue is created, never a silent comment on the closed one", async () => {
  const f = fakeGh({ cancelled: { "archive.yml": [run(78, 2)] }, issues: { "archive-failure": [{ number: 1, body: "", state: "closed", closed_at: iso(5) }] }, reopenFails: true });
  assert.equal(await mainOf(f), 1);
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0][0], "repos/o/r/issues");
  assert.equal(openIssues(f).length, 1);
});

test("B: issue closed 30 h ago (outside the window): a fresh issue is opened, nothing reopened", async () => {
  const f = fakeGh({ cancelled: { "archive.yml": [run(79, 2)] }, issues: { "archive-failure": [{ number: 1, body: "", state: "closed", closed_at: iso(30) }] } });
  assert.equal(await mainOf(f), 1);
  assert.deepEqual(f.reopened, []);
  assert.equal(f.posts[0][0], "repos/o/r/issues");
  assert.equal(openIssues(f).length, 1);
});

test("B: an open issue present: commented there, no reopen, no new issue (even with a closed one in the window)", async () => {
  const f = fakeGh({ cancelled: { "archive.yml": [run(80, 2)] }, issues: { "archive-failure": [{ number: 1, body: "", state: "closed", closed_at: iso(3) }, { number: 2, body: "", state: "open" }] } });
  assert.equal(await mainOf(f), 1);
  assert.deepEqual(f.reopened, []);
  assert.equal(f.posts[0][0], "repos/o/r/issues/2/comments");
});

test("B: 100+ comments on a closed issue: its marker on page 2 is found, so nothing is reopened or posted", async () => {
  const filler = Array.from({ length: 150 }, (_, i) => ({ body: `noise ${i}` }));
  const f = fakeGh({ cancelled: { "archive.yml": [run(81, 2)] }, issues: { "archive-failure": [{ number: 1, body: "", state: "closed", closed_at: iso(4) }] }, comments: { 1: [...filler, { body: marker(81) }] } });
  assert.equal(await mainOf(f), 0);
  assert.deepEqual(f.reopened, []); assert.equal(f.posts.length, 0);
});

test("B: 40 recently closed issues cannot hide the one open issue (open and closed are queried separately)", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ number: 100 + i, body: "", state: "closed", closed_at: iso(2) }));
  const f = fakeGh({ cancelled: { "archive.yml": [run(82, 1)] }, issues: { "archive-failure": [...many, { number: 7, body: "", state: "open" }] } });
  assert.equal(await mainOf(f), 1);
  assert.equal(f.posts[0][0], "repos/o/r/issues/7/comments");
  assert.deepEqual(f.reopened, []);
  assert.ok(f.queries.some((q) => /state=open&labels=archive-failure/.test(q)));
  assert.ok(f.queries.some((q) => /state=closed&labels=archive-failure&since=/.test(q)));
});

test("B: two new runs in one pass land on ONE issue (reopen once, second goes to the now-open issue)", async () => {
  const f = fakeGh({ cancelled: { "archive.yml": [run(83, 2), run(84, 1)] }, issues: { "archive-failure": [{ number: 1, body: "", state: "closed", closed_at: iso(5) }] } });
  assert.equal(await mainOf(f), 2);
  assert.deepEqual(f.reopened, [1]);
  assert.deepEqual(f.posts.map((p) => p[0]), ["repos/o/r/issues/1/comments", "repos/o/r/issues/1/comments"]);
});

/* --- watchdog review fixes (2026-12-19): the jobs lookup only when it can change the answer; one issue per state change --- */
const bad = (code = 1, out = "HTTP 502: Bad Gateway") => ({ out, code });

test("watchdog (b): an unreadable jobs count for an OLD cancelled run (older than 13 h, cannot decide anything) does NOT fail the tick; no lookup is even made", () => {
  const old = wr(20, { conclusion: "cancelled" });
  const r = watchdog([wr(14), old, wr(30)], { [old.id]: bad() });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.jobCalls, 0, "no jobs lookup for a run that cannot change the outcome");
  assert.ok(r.started, "14 h since the last real start: overdue, started as before");
});

test("watchdog (b): an unreadable jobs count that MATTERS (cancelled 5 h ago, last real run 20 h ago) fails the tick and starts nothing", () => {
  for (const jb of [bad(), { out: "", code: 0 }, { out: "null", code: 0 }, { out: "abc", code: 0 }, { out: "99999999999", code: 0 }]) {
    const c = wr(5, { conclusion: "cancelled" });
    const r = watchdog([c, wr(20)], { [c.id]: jb });
    assert.equal(r.status, 1, `jobs answer ${JSON.stringify(jb)}: ${r.stdout}`);
    assert.ok(!r.started);
    assert.match(r.stdout, /::error title=Watchdog cannot read the jobs of run/);
  }
});

test("watchdog (b): no lookup when already on time or when a run is active, even if a cancelled run's count would be unreadable", () => {
  const c = wr(3, { conclusion: "cancelled" });
  const onTime = watchdog([c, wr(5)], { [c.id]: bad() });
  assert.equal(onTime.status, 0); assert.equal(onTime.jobCalls, 0); assert.ok(!onTime.started);
  const c2 = wr(3, { conclusion: "cancelled" });
  const active = watchdog([wr(1, { status: "in_progress", conclusion: null }), c2, wr(20)], { [c2.id]: bad() });
  assert.equal(active.status, 0); assert.equal(active.jobCalls, 0); assert.ok(!active.started);
});

test("watchdog (b): newest cancelled run decides first; a displaced one (0 jobs) then an older timed-out one (jobs) -> on time; both displaced -> overdue", () => {
  const a = wr(2, { conclusion: "cancelled" }), b = wr(8, { conclusion: "cancelled" });
  assert.ok(!watchdog([a, b, wr(20)], { [a.id]: 0, [b.id]: 1 }).started);
  const c = wr(2, { conclusion: "cancelled" }), d = wr(8, { conclusion: "cancelled" });
  assert.ok(watchdog([c, d, wr(20)], { [c.id]: 0, [d.id]: 0 }).started);
});

test("watchdog (c): every step has its own timeout-minutes, summing under the job limit; the issue step runs with always() and sees the overdue outcome", () => {
  const job = parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check;
  for (const st of job.steps) assert.ok(st["timeout-minutes"] > 0, `step ${st.name ?? st.uses} has no limit`);
  const sum = job.steps.reduce((a, st) => a + st["timeout-minutes"], 0);
  assert.ok(sum < job["timeout-minutes"], `step limits ${sum} must be under the job limit ${job["timeout-minutes"]}`);
  const issue = job.steps.find((st) => /watchdog-failing issue/.test(st.name));
  assert.match(issue.if, /always\(\)/);
  assert.equal(issue.env.OVERDUE_OUTCOME, "${{ steps.overdue.outcome }}");
  assert.match(issue.run, /watchdog-issue\.js/);
});

/* A fake issue tracker for watchdog-issue.js: posts are timestamped with the simulated time. */
function tracker() {
  const t = { clock: 0, issues: [], comments: {}, posts: [], failList: false };
  const stamp = () => new Date(t.clock).toISOString();
  t.gh = ([path]) => {
    if (t.failList) throw new Error("HTTP 502");
    let m;
    if (/issues\?state=open&labels=watchdog-failing/.test(path)) return t.issues.filter((i) => i.state === "open").slice(0, 1);
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) return (t.comments[m[1]] ?? []).slice((m[3] - 1) * m[2], m[3] * m[2]);
    throw new Error("unexpected " + path);
  };
  t.post = (path, f) => {
    t.posts.push([path, f]);
    let m;
    if (/\/issues$/.test(path)) { const n = 500 + t.issues.length; t.issues.push({ number: n, state: "open", created_at: stamp() }); t.comments[n] = []; }
    else if ((m = path.match(/issues\/(\d+)\/comments$/))) t.comments[m[1]].push({ body: f.body, created_at: stamp() });
  };
  t.tick = (outcome) => wdIssue({ repo: "o/r", outcome, runUrl: "https://x/run", now: t.clock, gh: t.gh, post: t.post, log: () => {} });
  return t;
}

test("watchdog (a): a failure that persists for 24 hourly ticks posts at most 5 times (first + a reminder every 6 h), then ONE recovery comment, then silence", async () => {
  const t = tracker(); const H = 3600_000; const acts = [];
  for (let h = 0; h < 24; h++) { t.clock = h * H; acts.push(await t.tick("failure")); }
  const failing = t.posts.length;
  console.log(`  [watchdog issue] 24 failing ticks -> ${failing} posts at ticks ${acts.map((a, i) => (a === "none" ? null : i)).filter((x) => x != null)}`);
  assert.ok(failing <= 5, `${failing} posts in 24 ticks`);
  assert.equal(acts[0], "create");
  assert.equal(t.posts[0][0], "repos/o/r/issues");
  assert.deepEqual(t.posts[0][1].labels, [WD_LABEL]);
  const at = acts.map((a, i) => (a === "none" ? null : i)).filter((x) => x != null);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 6, `reminders closer than 6 h: ${at}`);
  // recovery: exactly one comment, then nothing while healthy
  t.clock = 24 * H; assert.equal(await t.tick("success"), "recovered");
  const afterRecovery = t.posts.length;
  assert.match(t.posts.at(-1)[1].body, /Recovered/);
  assert.ok(t.posts.at(-1)[1].body.includes(OK_MARK));
  for (let h = 25; h < 30; h++) { t.clock = h * H; assert.equal(await t.tick("success"), "none"); }
  assert.equal(t.posts.length, afterRecovery, "healthy ticks after recovery post nothing");
  // a NEW failure after recovery is reported at once (not held back by the 6 h spacing)
  t.clock = 30 * H; assert.equal(await t.tick("failure"), "comment");
  t.clock = 31 * H; assert.equal(await t.tick("failure"), "none");
  assert.equal(t.issues.length, 1, "one issue the whole time, never a duplicate");
});

test("watchdog (a): healthy ticks with no open issue post nothing; a skipped/cancelled overdue step does nothing", async () => {
  const t = tracker();
  for (let h = 0; h < 5; h++) { t.clock = h * 3600_000; assert.equal(await t.tick("success"), "none"); }
  assert.equal(await t.tick("skipped"), "none"); assert.equal(await t.tick("cancelled"), "none");
  assert.equal(t.posts.length, 0);
});

test("watchdog (a): an issue lookup failure is red on a failing tick (the alert could not be raised) but only a warning on a passing tick", async () => {
  const t = tracker(); t.failList = true;
  await assert.rejects(t.tick("failure"), /502/);
  assert.equal(await t.tick("success"), "none");
});

test("watchdog (a): decide(): a legacy open issue with no markers counts as failing since its creation", () => {
  const now = Date.parse("2026-12-19T20:00:00Z");
  const issue = { number: 1, created_at: new Date(now - 7 * 3600_000).toISOString() };
  assert.equal(wdDecide({ failed: true, issue, comments: [], now }), "comment");
  assert.equal(wdDecide({ failed: true, issue: { ...issue, created_at: new Date(now - 5 * 3600_000).toISOString() }, comments: [], now }), "none");
  assert.equal(wdDecide({ failed: false, issue, comments: [], now }), "recovered");
  assert.equal(wdDecide({ failed: true, issue, comments: [{ body: FAIL_MARK, created_at: new Date(now - REMIND_MS).toISOString() }], now }), "comment");
});

test("2026-12-21 (a): a cancelled archive.yml run on a BRANCH is not reported (it never scraped); the same run on main is; other workflows are unchanged", async () => {
  const br = { ...run(31, 3), head_branch: "ops/some-branch" }, mn = { ...run(32, 3), head_branch: "main" }, noField = run(33, 3); delete noField.head_branch;
  const f = fakeGh({ cancelled: { "archive.yml": [br], "forecast.yml": [{ ...run(41, 3), head_branch: "ops/x" }] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, log: () => {} }), 1, "only forecast.yml's run (not filtered)");
  assert.ok(!f.posts.some(([, b]) => b.body.includes(marker(31))));
  const g = fakeGh({ cancelled: { "archive.yml": [br, mn, noField] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: g.gh, post: g.post, log: () => {} }), 2, "main run and a run with no head_branch field");
  const text = g.posts.map(([, b]) => b.body).join("\n");
  assert.ok(text.includes(marker(32)) && text.includes(marker(33)) && !text.includes(marker(31)));
});
