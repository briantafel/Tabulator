import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { due, DEFAULT_MINUTE, SCHEDULE } from "../workers/scheduler/index.js";

const text = readFileSync(new URL("../.github/workflows/issued-score.yml", import.meta.url), "utf8");
const wf = parse(text);
const steps = wf.jobs.counts.steps;
const commands = steps.map((s) => s.run ?? "").join("\n").replace(/^\s*#.*$/gm, "");

test("the Worker starts it once a week, Wednesday 13:07 UTC, after verify, and nothing else does", () => {
  for (let dow = 0; dow < 7; dow++) {
    const hours = [...Array(24).keys()].filter((h) => due(h, SCHEDULE, DEFAULT_MINUTE, dow).includes("issued-score.yml"));
    assert.deepEqual(hours, dow === 3 ? [13] : [], `weekday ${dow}`);
  }
  assert.deepEqual(Object.keys(wf.on), ["workflow_dispatch"]);
});

test("counts only: never a look, never --early", () => {
  const scorer = commands.match(/score\.py\s+\S+/g);
  assert.deepEqual(scorer, ["score.py counts"]);
  assert.doesNotMatch(commands, /--early|--sealed-dir|--look/);
});

test("public repo: no artifact, no commit, read-only contents, and both programs run through the quiet wrapper", () => {
  assert.doesNotMatch(text, /upload-artifact|git (add|commit|push)/);
  assert.equal(wf.permissions.contents, "read");
  for (const program of ["export_git.py", "export_r2.py", "score.py"]) {
    const run = steps.map((s) => s.run ?? "").find((r) => r.includes(program));
    assert.match(run, /weekly\.py quiet --log/, program);
  }
});

test("full history, its own concurrency group, pinned packages, output paths under the runner temp", () => {
  assert.equal(steps[0].with["fetch-depth"], 0);
  assert.deepEqual(wf.concurrency, { group: "issued-score", "cancel-in-progress": false });
  assert.match(commands, /pip install duckdb==[\d.]+ numpy==[\d.]+ pytz==[\d.]+/);
  assert.match(commands, /export_git\.py "\$RUNNER_TEMP\/out"/);
});

test("an empty or full R2 prefix reads as a number: KeyCount needs --no-paginate (the CLI's text output is None without it)", async () => {
  const { readFile } = await import("node:fs/promises");
  const yml = await readFile(new URL("../.github/workflows/issued-score.yml", import.meta.url), "utf8");
  const calls = yml.split("\n").filter((l) => l.includes("--query 'KeyCount'"));
  assert.equal(calls.length, 2);
  for (const l of calls) assert.match(l, /--no-paginate/);
});

test("the official look: by hand only, main only, sealed output in the private bucket and nowhere public", () => {
  const look = readFileSync(new URL("../.github/workflows/issued-look.yml", import.meta.url), "utf8");
  const w = parse(look);
  const runs = w.jobs.look.steps.map((s) => s.run ?? "");
  assert.deepEqual(Object.keys(w.on), ["workflow_dispatch"]);
  for (let dow = 0; dow < 7; dow++) for (let h = 0; h < 24; h++) assert.ok(!due(h, SCHEDULE, DEFAULT_MINUTE, dow).includes("issued-look.yml"));
  assert.match(runs[0], /refs\/heads\/main/);
  const code = look.replace(/^\s*#.*$/gm, "");
  assert.doesNotMatch(code, /upload-artifact|git (add|commit|push)|--early|cat [^\n]*sealed/);
  assert.equal(w.permissions.contents, "read");
  assert.deepEqual(w.concurrency, { group: "issued-look", "cancel-in-progress": false });
  for (const program of ["export_git.py", "export_r2.py", "score.py"]) {
    assert.match(runs.find((r) => r.includes(program)), new RegExp(`weekly\\.py quiet --log[^\\n]*\\n\\s*python3 scripts/issued/${program.replace(".", "\\.")}`), program);
  }
  assert.match(code, /--record "s3:\/\/\$R2_BUCKET"/);
  assert.deepEqual(Object.keys(w.on.workflow_dispatch.inputs), ["look", "rerun_reason", "confirmed_by"]);
  assert.match(code, /--rerun "\$RERUN"/);
  assert.match(code, /--confirmed-by "\$CONFIRMED"/);
});
