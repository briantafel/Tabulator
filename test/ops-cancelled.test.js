import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { unreported, main, marker, LOOKBACK_HOURS, allPages } from "../scripts/ops/cancelled-runs.js";

const NOW = Date.parse("2026-12-19T20:00:00Z");
const iso = (hAgo) => new Date(NOW - hAgo * 3600_000).toISOString();
const run = (id, hAgo, conclusion = "cancelled") => ({ id, conclusion, created_at: iso(hAgo), event: "workflow_dispatch", html_url: `https://x/runs/${id}` });

test("only cancelled runs inside the look-back window and not yet reported are returned", () => {
  const runs = [run(1, 2), run(2, 30), run(3, 3, "success"), run(4, 5), run(5, 1, "failure")];
  const got = unreported(runs, { now: NOW, reportedText: `see ${marker(4)}` }).map((r) => r.id);
  assert.deepEqual(got, [1]);
  assert.equal(LOOKBACK_HOURS, 26);
});

function fakeGh({ cancelled = {}, issues = {}, jobs = {}, comments = {} }) {
  const posts = [];
  const gh = ([path]) => {
    let m;
    if ((m = path.match(/workflows\/([\w.]+)\/runs\?status=cancelled/))) return { workflow_runs: cancelled[m[1]] ?? [] };
    if ((m = path.match(/issues\?state=all&labels=([\w-]+)/))) return issues[m[1]] ?? [];
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) { const all = comments[m[1]] ?? [], n = Number(m[2]), pg = Number(m[3]); return all.slice((pg - 1) * n, pg * n); }
    if ((m = path.match(/actions\/runs\/(\d+)\/jobs/))) return { total_count: jobs[m[1]] ?? 0 };
    throw new Error("unexpected " + path);
  };
  return { gh, posts, post: (p, f) => posts.push([p, f]) };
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
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", wd.run], { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, REPO: "o/r", MAX_AGE_HOURS: "13", GITHUB_STEP_SUMMARY: join(dir, "sum.md") }, encoding: "utf8" });
  let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
  return { ...r, started: /gh workflow run archive\.yml/.test(calls) };
}
let nextId = 1000;
const wr = (hAgo, over) => ({ id: nextId++, status: "completed", conclusion: "success", display_title: "Archive forecasts", run_started_at: new Date(Date.now() - hAgo * 3600_000).toISOString(), ...over });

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
      const asOf = (r) => ({ id: r.id, status: t - r.at < (r.lasts ?? 1) ? "in_progress" : "completed", conclusion: t - r.at < (r.lasts ?? 1) ? null : r.conclusion, display_title: r.title ?? "Archive forecasts", run_started_at: new Date(Date.now() - (t - r.at) * H).toISOString() });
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

test("scenario: the issue was closed 5 h ago: the new cancelled run is commented there, not opened as a duplicate; its old marker is still honoured", async () => {
  const closed = { number: 1, body: "", state: "closed", closed_at: iso(5) };
  const f = fakeGh({ cancelled: { "archive.yml": [run(77, 8), run(78, 2)] }, issues: { "archive-failure": [closed] }, comments: { 1: [{ body: marker(77) }] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: f.gh, post: f.post, log: () => {} }), 1);
  assert.equal(f.posts[0][0], "repos/o/r/issues/1/comments");
  assert.match(f.posts[0][1].body, new RegExp(marker(78)));
  // closed long ago (30 h): outside the window, so a fresh issue is opened
  const old = fakeGh({ cancelled: { "archive.yml": [run(79, 2)] }, issues: { "archive-failure": [{ ...closed, closed_at: iso(30) }] } });
  assert.equal(await main({ repo: "o/r", now: NOW, gh: old.gh, post: old.post, log: () => {} }), 1);
  assert.equal(old.posts[0][0], "repos/o/r/issues");
});

/* Silent-failure guard (2026-12-19 verifier): an unreadable job count used to be treated as "0 jobs" (exit green, paid scrape started). */
test("watchdog: an unreadable job count FAILS LOUDLY and starts nothing (null, empty, abc, negative, 1.5, huge, HTTP error)", () => {
  const bad = { null: "null", empty: "", abc: "abc", negative: "-1", decimal: "1.5", huge: "12345678901234", http: { out: "gh: HTTP 502 Bad Gateway", code: 1 }, http403: { out: "gh: HTTP 403 rate limit exceeded", code: 1 } };
  for (const [name, v] of Object.entries(bad)) {
    const r = watchdog([wr(1, { conclusion: "cancelled" }, ), wr(20)].map((x, i) => (i === 0 ? { ...x, id: 555 } : x)), { 555: v });
    assert.equal(r.status, 1, `${name}: must exit non-zero, got ${r.status}\n${r.stdout}${r.stderr}`);
    assert.ok(!r.started, `${name}: must NOT start a scrape`);
    assert.match(r.stdout, /::error title=Watchdog cannot read the jobs of run 555::/, name);
    assert.match(r.stdout, /Not starting an archive run this tick/, name);
    console.log(`  [adversarial] jobs=${JSON.stringify(v)} -> exit ${r.status}, started=${r.started}`);
  }
  // control: the same trace with a valid count behaves as before (timed out 1 h ago counts as a start; no scrape)
  const ok = watchdog([wr(1, { conclusion: "cancelled", id: 556 }), wr(20)], { 556: 1 });
  assert.equal(ok.status, 0); assert.ok(!ok.started);
  // one bad lookup among several: still fails, still nothing started even though the archive IS overdue (the run list says 30 h)
  const overdue = watchdog([wr(30), wr(31, { conclusion: "cancelled", id: 557 })], { 557: "null" });
  assert.equal(overdue.status, 1); assert.ok(!overdue.started);
});

/* The alert step: fake `gh`, trace which REST calls it makes. */
const alertStep = parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check.steps.find((s) => /Raise an issue if the overdue check failed/.test(s.name));
function alertRun(existing) {
  const dir = mkdtempSync(join(tmpdir(), "wa-")); mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\ncase "$*" in *"issues?state=open"*) echo "${existing}";; esac\n`);
  chmodSync(join(dir, "bin/gh"), 0o755);
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", alertStep.run], { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, REPO: "o/r", RUN_URL: "https://x/runs/1" }, encoding: "utf8" });
  return { ...r, calls: readFileSync(join(dir, "calls.log"), "utf8") };
}
test("watchdog alert step: opens one issue when none is open, comments when one is (deduped); runs only when the check step failed", () => {
  const none = alertRun("");
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.calls, /-X POST repos\/o\/r\/issues -f title=[\s\S]*labels\[\]=watchdog-failing/);
  assert.doesNotMatch(none.calls, /comments/);
  const some = alertRun("42");
  assert.equal(some.status, 0, some.stderr);
  assert.match(some.calls, /-X POST repos\/o\/r\/issues\/42\/comments/);
  assert.doesNotMatch(some.calls, /-f title=/);
  assert.match(alertStep.if, /steps\.overdue\.outcome == 'failure'/);
  assert.match(alertStep.if, /always\(\)/);
  const steps = parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check.steps;
  assert.equal(steps.find((s) => /Start the archive/.test(s.name)).id, "overdue");
  assert.match(wd.run, /Not starting an archive run this tick/);
});
