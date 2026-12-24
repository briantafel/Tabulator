import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { due, DEFAULT_MINUTE, SCHEDULE } from "../workers/scheduler/index.js";

const text = readFileSync(new URL("../.github/workflows/forward-check.yml", import.meta.url), "utf8");
const wf = parse(text);
const steps = wf.jobs.check.steps;
const step = (name) => steps.find((s) => s.name === name);

test("the Worker starts it Wednesdays 14:07 UTC, after issued-score, and nothing else does", () => {
  for (let dow = 0; dow < 7; dow++) {
    const hours = [...Array(24).keys()].filter((h) => due(h, SCHEDULE, DEFAULT_MINUTE, dow).includes("forward-check.yml"));
    assert.deepEqual(hours, dow === 3 ? [14] : [], `weekday ${dow}`);
  }
  assert.deepEqual(Object.keys(wf.on), ["workflow_dispatch"]);
});

test("check only, never the look; public repo: no artifact, no commit; both programs run through the quiet wrapper", () => {
  const code = text.replace(/^\s*#.*$/gm, "");
  assert.deepEqual(code.match(/forward\.py\s+\w+/g), ["forward.py check"]);
  assert.doesNotMatch(code, /--rehearse-from|upload-artifact|git (add|commit|push)/);
  assert.equal(wf.permissions.contents, "read");
  assert.equal(steps[0].with["fetch-depth"], 0);
  for (const program of ["export_git.py", "forward.py"]) {
    assert.match(steps.map((s) => s.run ?? "").find((r) => r.includes(program)), /weekly\.py quiet --log/, program);
  }
  assert.match(step("Open an issue on failure").if, /failure\(\) \|\| cancelled\(\)/);
});

/* Run a step's own shell with stand-ins for aws and python3, and explicit output files (CI sets the real ones). */
function run(name, { aws, python = "" }) {
  const dir = mkdtempSync(join(tmpdir(), "fwd-"));
  for (const [bin, body] of [["aws", aws], ["python3", python]]) {
    if (!body) continue;
    writeFileSync(join(dir, bin), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, bin), 0o755);
  }
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, DIR: dir, RUNNER_TEMP: dir, R2_ACCOUNT_ID: "a", R2_BUCKET: "b",
    GITHUB_RUN_ID: "1", GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary") };
  const script = step(name).run.replace(/\$\{\{ steps\.week\.outputs\.week \}\}/g, "2026-W53");
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", script], { env, encoding: "utf8" });
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  return { code: r.status, log: r.stdout + r.stderr, out: read("out"), summary: read("summary"), uploaded: read("uploaded") };
}

const marker = (week) => `case "$*" in *list-objects-v2*) echo 1;; "s3 cp"*) echo '{"week": "${week}"}' > "$4";; esac`;
const thisWeek = () => spawnSync("date", ["-u", "+%G-W%V"], { encoding: "utf8" }).stdout.trim();

test("a week already passed is skipped and the log says so; an older marker or none is checked", () => {
  const done = run("Skip if this week's check already passed", { aws: marker(thisWeek()) });
  assert.equal(done.code, 0, done.log);
  assert.match(done.out, /skip=true/);
  assert.match(done.log, /Skipped: the forward-test check already passed this week/);
  for (const aws of [marker("2026-W01"), "echo 0"]) {
    const r = run("Skip if this week's check already passed", { aws });
    assert.equal(r.code, 0, r.log);
    assert.match(r.out, /skip=false/);
  }
  const broken = run("Skip if this week's check already passed", { aws: "exit 255" });
  assert.notEqual(broken.code, 0);
});

test("a failed check is red, shows in the summary and leaves no marker; a passed one writes it", () => {
  const aws = 'echo "$*" >> "$DIR/uploaded"';
  const bad = run("Check the forward test", { aws, python: 'echo "FAILED: ensemble missing for 2026-12-26"; exit 1' });
  assert.equal(bad.code, 1, bad.log);
  assert.match(bad.summary, /FAILED: ensemble missing/);
  assert.equal(bad.uploaded, "");
  const good = run("Check the forward test", { aws, python: 'echo "decision days: fine"' });
  assert.equal(good.code, 0, good.log);
  assert.match(good.uploaded, /issued\/forward\/check-state\.json/);
});
