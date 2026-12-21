import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { repo, runStep } from "./lib-ops-git-harness.mjs";

/* 2026-12-21, temps.yml (HELD from main: its own push trigger lists .github/workflows/temps.yml, so merging this file change
 * starts one live temperature build). Same contract as test/push-loud.test.js. */

const w = parse(readFileSync(new URL("../.github/workflows/temps.yml", import.meta.url), "utf8"));
const steps = w.jobs.temps.steps;
const commit = steps.find((s) => s.id === "commit");

test("temps: a push refused three times ends the step red with ::error, no pushed output, and the redeploy step is skipped", () => {
  const r = repo({ refusePush: true, files: ["public/temps.json"] });
  writeFileSync(join(r.work, "public/temps.json"), '{"v":9}');
  const res = runStep(commit, r);
  assert.notEqual(res.status, 0);
  assert.match(res.stdout, /::error::temps\.json push failed after 3 tries/);
  assert.doesNotMatch(readFileSync(r.out, "utf8"), /pushed=true/);
  const redeploy = steps.find((s) => /^Redeploy the site/.test(s.name));
  assert.equal(redeploy.if, "steps.commit.outputs.pushed == 'true'");
});
test("temps: a good push says pushed=true (the redeploy runs); no change is a quiet exit 0; a push by another job in between is rebased over", () => {
  let r = repo({ files: ["public/temps.json"] });
  writeFileSync(join(r.work, "public/temps.json"), '{"v":9}');
  let res = runStep(commit, r);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
  r = repo({ files: ["public/temps.json"] });
  res = runStep(commit, r);
  assert.equal(res.status, 0); assert.doesNotMatch(readFileSync(r.out, "utf8"), /pushed/);
  r = repo({ files: ["public/temps.json"] });
  runStep({ run: "git config user.email t@t && git config user.name t && echo 1 > public/other.json && git add -A && git commit -q -m other && git push -q origin main" }, { ...r, work: r.other });
  writeFileSync(join(r.work, "public/temps.json"), '{"v":9}');
  res = runStep(commit, r);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
});
test("temps: what is committed is unchanged (public/temps.json only) and the alert fires on failure or cancel, for scheduled and dispatched runs only", () => {
  assert.match(commit.run, /git add public\/temps\.json\n/);
  const issue = steps.find((s) => /Open an issue/.test(s.name));
  assert.match(issue.if, /^\(failure\(\) \|\| cancelled\(\)\) && \(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\)/);
  assert.equal(w.permissions.issues, "write");
});
