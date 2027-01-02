import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";
import { repo, runStep, sh } from "./lib-ops-git-harness.mjs";

/* .github/workflows/scorecard.yml: after Verify, main only commits one file, nothing paid is named, a branch run commits nothing. */
const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const text = read(".github/workflows/scorecard.yml"), wf = parse(text), steps = wf.jobs.score.steps;
const step = (re) => { const s = steps.find((x) => re.test(x.name ?? x.uses ?? "")); assert.ok(s, String(re)); return s; };

test("it follows a green Verify on main, by that workflow's exact name", () => {
  assert.deepEqual(wf.on.workflow_run, { workflows: [parse(read(".github/workflows/verify.yml")).name], types: ["completed"], branches: ["main"] });
  assert.match(wf.jobs.score.if, /workflow_run\.conclusion == 'success'/);
  assert.equal(steps[0].with["fetch-depth"], 0);
});

test("only main commits, and only public/scorecard.json; a branch gets the log and an artifact; a push scores nothing", () => {
  const code = text.replace(/^\s*#.*$/gm, "");
  assert.deepEqual(code.match(/git add .*/g), ["git add public/scorecard.json"]);
  assert.match(step(/^Commit/).if, /^github\.ref == 'refs\/heads\/main'/);
  for (const s of [step(/^Print it instead/), step(/upload-artifact/)]) assert.match(s.if, /github\.ref != 'refs\/heads\/main'/);
  assert.match(step(/^Open an issue/).if, /\(failure\(\) \|\| cancelled\(\)\) && github\.ref == 'refs\/heads\/main'/);
  for (const s of [step(/^Check the truth/), step(/^Score/)]) assert.match(s.if, /github\.event_name != 'push'/);
  assert.deepEqual(wf.on.push["branches-ignore"], ["main"]);
});

test("nothing paid: only the two truth tables are fetched from the bucket, and no paid file or look is named", () => {
  const code = text.replace(/^\s*#.*$/gm, "");
  assert.deepEqual([...new Set(code.match(/s3:\/\/\$R2_BUCKET\/\S+?(?=")/g))], ["s3://$R2_BUCKET/verify/latest/pairs.parquet", "s3://$R2_BUCKET/verify/latest/temp_pairs.parquet"]);
  assert.doesNotMatch(code, /public\/forecast\.json|snow-forecast|score\.py look|--early/);
});

/* The check step with stand-ins for aws: today's time, one ETag per file. */
function check({ temps = true, age = 1, last = "" } = {}) {
  const r = repo({ files: ["public/scorecard.json"] });
  const root = new URL("..", import.meta.url).pathname;
  sh(r.work, `mkdir -p scripts src/data && cp -r ${root}scripts/scorecard ${root}scripts/issued ${root}scripts/model scripts/ && cp ${root}src/data/resorts.json src/data/`);
  writeFileSync(join(r.work, "public/scorecard.json"), JSON.stringify({ inputs: { fingerprint: last } }));
  const lm = new Date(Date.now() - age * 3600e3).toISOString();
  writeFileSync(join(r.bin, "aws"), `#!/bin/bash\ncase "$*" in *list-objects*) echo ${temps ? 1 : 0};; *LastModified*) echo ${lm};; *temp_pairs*) echo t1;; *) echo p1;; esac\n`);
  chmodSync(join(r.bin, "aws"), 0o755);
  const res = runStep(step(/^Check the truth/), r, { env: { R2_ACCOUNT_ID: "a", R2_BUCKET: "b", FORCE: "", GITHUB_STEP_SUMMARY: join(mkdtempSync(join(tmpdir(), "sum-")), "s") } });
  return { ...res, out: Object.fromEntries(readFileSync(r.out, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("="))) };
}

test("the check: scores new truth, skips the same truth and says so, fails on an old table, leaves out missing temperature", () => {
  const first = check();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([first.out.skip, first.out.temps], ["false", "true"]);
  const again = check({ last: first.out.fingerprint });
  assert.equal(again.out.skip, "true");
  assert.match(again.stdout, /Skipped: the truth table and the code are unchanged/);
  const cold = check({ temps: false, last: first.out.fingerprint });
  assert.deepEqual([cold.out.skip, cold.out.temps], ["false", "false"], "losing temperature is a change");
  assert.notEqual(check({ age: 60 }).status, 0);
});

test("the commit step: pushes, absorbs another push, says nothing changed, and ends red when refused", () => {
  const go = (o = {}, body = '{"v":9}') => {
    const r = repo({ files: ["public/scorecard.json"], ...o });
    writeFileSync(join(r.root, "scorecard.json"), body);
    return r;
  };
  const run = (r) => runStep(step(/^Commit/), r, { env: { RUNNER_TEMP: r.root } });
  let r = go();
  sh(r.other, "git config user.email t@t && git config user.name t && echo 1 > public/other.json && git add -A && git commit -q -m other && git push -q origin main");
  let res = run(r);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(sh(r.origin, "git show --name-only --format=%s main").stdout.trim().replace(/\d{4}-.*Z/, "T"), "scorecard: T\n\npublic/scorecard.json");
  res = run(go({}, '{"v":0}\n'));
  assert.match(res.stdout, /nothing changed/);
  res = run(go({ refusePush: true }));
  assert.notEqual(res.status, 0);
  assert.match(res.stdout, /::error[^\n]*NOT saved/);
});
