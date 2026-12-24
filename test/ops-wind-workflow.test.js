// wind.yml and its watchdog check (claude/wind-veto-spec-2026-12-22.md section 6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { SCHEDULE, due } from "../workers/scheduler/index.js";
import { gather, evaluate, main, LABEL, FAIL_MARK, OK_MARK, TITLE, WIND_STALL_HOURS } from "../scripts/ops/wind-stall.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wf = parse(read("../.github/workflows/wind.yml"));
const steps = wf.jobs.wind.steps;
const step = (name) => steps.find((s) => s.name === name);

/* run a step's script with stubbed node / git; returns what was called and the step outputs */
function run(s, { env = {}, plan = "go: forced", mode = "off" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "windwf-"));
  const stub = (n, body) => { writeFileSync(join(dir, n), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, n), 0o755); };
  stub("node", 'echo "node $*" >> "$CALLS"; case "$*" in *switchMode*) printf "%s\\n" "$MODE";; *--plan*) printf "%s\\n" "$PLAN";; esac');
  stub("git", 'echo "git $*" >> "$CALLS"');
  const out = join(dir, "out"), sum = join(dir, "sum"), calls = join(dir, "calls");
  for (const f of [out, sum, calls]) writeFileSync(f, "");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", s.run], {
    encoding: "utf8", cwd: dir,
    env: { PATH: `${dir}:${process.env.PATH}`, CALLS: calls, PLAN: plan, MODE: mode, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, COUNT: "false", FORCE: "false", PAID: "", ...env },
  });
  return { ...r, out: readFileSync(out, "utf8"), calls: readFileSync(calls, "utf8") };
}

test("wind.yml: dispatch only, inputs default to a paid, non-forced, publishing run", () => {
  assert.deepEqual(Object.keys(wf.on), ["workflow_dispatch"]);
  const i = wf.on.workflow_dispatch.inputs;
  assert.equal(i.force.default, false); assert.equal(i.count.default, false); assert.equal(i.paid.default, "on");
  assert.deepEqual(wf.permissions, { contents: "write", issues: "write", actions: "write" });
  assert.equal(wf.concurrency["cancel-in-progress"], false);
  assert.match(wf["run-name"], /inputs\.count && 'Wind build \(count\)'/);
  assert.ok(!steps.some((s) => /upload-artifact/.test(s.uses ?? "")), "out/ holds paid rows and the repo is public");
});

test("wind.yml: --plan runs first, and the archive read and build happen only on go", () => {
  const at = (n) => steps.indexOf(step(n));
  assert.ok(at("Go or skip") >= 0 && at("Go or skip") < at("Read the wind rows from the archive"));
  for (const n of ["Install DuckDB", "Read the wind rows from the archive", "Build the wind file"]) assert.equal(step(n).if, "steps.plan.outputs.verdict == 'go'", n);
  const go = run(step("Go or skip"), { env: { FORCE: "true", PAID: "off" } });
  assert.equal(go.status, 0, go.stderr); assert.match(go.out, /^verdict=go$/m);
  assert.match(go.calls, /build\.js --plan --force --paid=off/);
  assert.match(run(step("Go or skip"), { plan: "skip: switch is off" }).out, /^verdict=skip$/m);
  for (const bad of ["", "maybe", "go\nskip"]) assert.equal(run(step("Go or skip"), { plan: bad }).status, 1, `plan output ${JSON.stringify(bad)} must fail`);
  const b = run(step("Build the wind file"), { env: { COUNT: "true" } });
  assert.match(b.calls, /build\.js --count$/m);
});

test("wind.yml: publishes only when the switch is preview or on, never on a count run", () => {
  const p = step("Publish public/wind.json");
  assert.match(p.if, /!inputs\.count/);
  for (const mode of ["off", "count", "typo"]) {
    const r = run(p, { mode });
    assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.calls, /publish-whole-file/); assert.doesNotMatch(r.out, /published=true/);
  }
  for (const mode of ["preview", "on"]) {
    const r = run(p, { mode });
    assert.match(r.calls, /publish-whole-file\.js --message wind: .* public\/wind\.json/); assert.match(r.out, /published=true/);
  }
  assert.match(step('Open, update or close the "Wind missing" issue').if, /published == 'true'/);
  assert.ok(steps.indexOf(step("Redeploy the site")) < steps.indexOf(step('Open, update or close the "Wind missing" issue')));
  assert.match(step("Open an issue on failure").with.script, /title: "Wind build failed"/);
});

test("archive.yml starts the wind build with force after its upload, and a failed start turns it red", () => {
  const a = parse(read("../.github/workflows/archive.yml")).jobs.archive.steps;
  const s = a.find((x) => x.id === "windstart"), fail = a.find((x) => /^Fail the run if any source/.test(x.name ?? ""));
  assert.equal(s.run, "gh workflow run wind.yml --ref main -f force=true");
  assert.match(s.if, /steps\.upload\.outcome == 'success'/);
  assert.ok(a.indexOf(s) > a.findIndex((x) => x.id === "upload") && a.indexOf(s) < a.indexOf(fail));
  assert.match(fail.if, /steps\.windstart\.outcome == 'failure'/);
  const script = fail.run.replace(/\$\{\{ steps\.(\w+)\.outcome \}\}/g, (_, id) => (id === "windstart" ? "failure" : "success"));
  const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script], { encoding: "utf8" });
  assert.equal(r.status, 1); assert.match(r.stdout, /^::error::The wind build .* could not be started/m);
});

test("the Worker starts wind.yml every 3 hours from 00 UTC", () => {
  assert.deepEqual([...Array(24).keys()].filter((h) => due(h, SCHEDULE).includes("wind.yml")), [0, 3, 6, 9, 12, 15, 18, 21]);
});

const NOW = Date.parse("2026-12-23T12:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const runAt = (h, extra = {}) => ({ head_branch: "main", conclusion: "success", display_title: "Wind build", run_started_at: ago(h), ...extra });
const flags = (mode) => () => JSON.stringify(mode === undefined ? {} : { "forecast.summitWind": mode });
const gh = (runs, state = "active") => ([path]) => (/workflows\/wind\.yml$/.test(path) ? { state } : { workflow_runs: runs });
const check = (mode, runs, state) => evaluate({ now: NOW, ...gather({ repo: "o/r", gh: gh(runs, state), readFlags: flags(mode) }) }).stopped;

test("watchdog: stopped only when the switch is not off and the last successful main run is over 7 h old", () => {
  assert.equal(WIND_STALL_HOURS, 7);
  for (const mode of [undefined, "off"]) assert.equal(evaluate({ now: NOW, ...gather({ repo: "o/r", gh: () => { throw new Error("no calls when off"); }, readFlags: flags(mode) }) }).stopped, false);
  for (const mode of ["preview", "on"]) {
    assert.equal(check(mode, [runAt(7)]), false);
    assert.equal(check(mode, [runAt(7.1)]), true);
    assert.equal(check(mode, []), true, "never ran");
  }
  assert.equal(check("on", [runAt(1, { display_title: "Wind build (count)" }), runAt(9)]), true, "a count run does not reset it");
  assert.equal(check("on", [runAt(1, { head_branch: "x" }), runAt(9)]), true, "a branch run does not reset it");
  assert.equal(check("on", [], "disabled_manually"), false);
  assert.throws(() => check("on", [{ run_started_at: ago(1) }]), /head_branch/);
  assert.throws(() => check("on", [], null), /no state/);
});

test("watchdog: one issue, a reminder only after 6 h, one recovered comment", async () => {
  const t = { issues: [], comments: [], posts: [], clock: NOW };
  const track = (runs) => (a) => {
    const [path] = a;
    if (/issues\?state=open&labels=wind-stopped/.test(path)) return t.issues;
    if (/issues\/\d+\/comments/.test(path)) return t.comments;
    return gh(runs)(a);
  };
  const post = (p, f) => {
    t.posts.push(f);
    if (/\/issues$/.test(p)) t.issues.push({ number: 1, created_at: new Date(t.clock).toISOString() });
    else t.comments.push({ body: f.body, created_at: new Date(t.clock).toISOString() });
  };
  const tick = async (hours, runs) => { t.clock = NOW + hours * 3600_000; return (await main({ repo: "o/r", runUrl: "u", now: t.clock, gh: track(runs), post, log: () => {}, readFlags: flags("on") })).act; };
  const old = [runAt(8)];
  assert.equal(await tick(0, old), "create"); assert.equal(await tick(1, old), "none"); assert.equal(await tick(6, old), "comment");
  assert.equal(await tick(7, [runAt(-6.5)]), "recovered"); assert.equal(await tick(8, [runAt(-6.5)]), "none");
  assert.equal(t.posts.length, 3);
  assert.equal(t.posts[0].title, TITLE); assert.deepEqual(t.posts[0].labels, [LABEL]);
  assert.ok(t.posts[0].body.includes(FAIL_MARK) && t.posts[2].body.includes(OK_MARK));
});

test("watchdog.yml runs the check on every tick", () => {
  const job = parse(read("../.github/workflows/watchdog.yml")).jobs.check;
  const s = job.steps.find((x) => /wind-stall\.js/.test(x.run ?? ""));
  assert.match(s.if, /always\(\)/);
});
