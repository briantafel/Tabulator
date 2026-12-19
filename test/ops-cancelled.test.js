import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { unreported, main, marker, LOOKBACK_HOURS } from "../scripts/ops/cancelled-runs.js";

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
    if ((m = path.match(/issues\?state=open&labels=([\w-]+)/))) return issues[m[1]] ?? [];
    if ((m = path.match(/issues\/(\d+)\/comments/))) return comments[m[1]] ?? [];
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
function watchdog(runs) {
  const dir = mkdtempSync(join(tmpdir(), "wd-")); mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\nif [ "$1" = api ]; then cat <<'EOF2'\n${JSON.stringify({ workflow_runs: runs })}\nEOF2\nfi\n`);
  chmodSync(join(dir, "bin/gh"), 0o755);
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", wd.run], { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, REPO: "o/r", MAX_AGE_HOURS: "13", GITHUB_STEP_SUMMARY: join(dir, "sum.md") }, encoding: "utf8" });
  let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
  return { ...r, started: /gh workflow run archive\.yml/.test(calls) };
}
const wr = (hAgo, over) => ({ status: "completed", conclusion: "success", display_title: "Archive forecasts", run_started_at: new Date(Date.now() - hAgo * 3600_000).toISOString(), ...over });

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
