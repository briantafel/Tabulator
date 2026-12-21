import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { repo, runStep, sh } from "./lib-ops-git-harness.mjs";

/* 2026-12-21. A publish step that loses its push must end RED (::error + exit 1), a piped Python step must not hide behind tee,
 * and the redeploy still follows when something did push. The commit steps are run as written against a real local git remote
 * (one that refuses every push, one that is pushed to by another job in between). No network, nothing is dispatched. */

const load = (f) => parse(readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8"));
const step = (w, job, re) => { const s = load(w).jobs[job].steps.find((x) => re.test(x.name ?? "")); assert.ok(s, `${w}: ${re}`); return s; };

const CASES = [
  { w: "promote-temps.yml", job: "promote", re: /^Commit$/, files: ["public/temp-model.json", "public/slr.json", "public/blend.json"], tell: /judged models are NOT live/ },
  { w: "promote-longrange.yml", job: "promote", re: /^Commit$/, files: ["public/longrange-calib.json"], tell: /calibration is NOT live/ },
  { w: "ensembles-om.yml", job: "ensembles", re: /^Commit projections$/, files: ["public/projections.json", "public/calibration.json"], tell: /projections are NOT live/ },
];

for (const c of CASES) {
  const mk = (o = {}) => { const r = repo({ files: c.files, ...o }); for (const f of c.files) writeFileSync(join(r.work, f), '{"v":9}'); return r; };

  test(`${c.w}: a push that is refused three times ends the step red with ::error and no pushed output`, () => {
    const r = mk({ refusePush: true });
    const res = runStep(step(c.w, c.job, c.re), r);
    assert.notEqual(res.status, 0, res.stdout);
    assert.match(res.stdout, /::error::[^\n]*push failed after 3 tries/);
    assert.match(res.stdout, c.tell);
    assert.doesNotMatch(readFileSync(r.out, "utf8"), /pushed=true/);
  });
  test(`${c.w}: a good push exits 0 and says pushed=true; the remote has the commit`, () => {
    const r = mk();
    const res = runStep(step(c.w, c.job, c.re), r);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
    assert.match(sh(r.origin, "git log -1 --format=%s main").stdout, /\S/);
    assert.equal(sh(r.origin, "git log --oneline main | wc -l").stdout.trim(), "2");
  });
  test(`${c.w}: nothing to commit is still a quiet exit 0 (nothing was ever lost)`, () => {
    const r = repo({ files: c.files });
    const res = runStep(step(c.w, c.job, c.re), r);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.doesNotMatch(readFileSync(r.out, "utf8"), /pushed=true/);
  });
  test(`${c.w}: another job pushing to main in between is absorbed by the rebase`, () => {
    const r = mk();
    sh(r.other, "git config user.email t@t && git config user.name t && echo 1 > public/other.json && git add -A && git commit -q -m other && git push -q origin main");
    const res = runStep(step(c.w, c.job, c.re), r);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
  });
}

test("ensembles-om: a lost projections push turns the run red through 'Fail the run' (the commit step is continue-on-error so the upload still runs)", () => {
  const w = load("ensembles-om.yml").jobs.ensembles.steps;
  const commit = w.find((s) => s.id === "projcommit");
  assert.equal(commit["continue-on-error"], true);
  const fail = w.find((s) => /^Fail the run/.test(s.name));
  assert.match(fail.if, /steps\.projcommit\.outcome == 'failure'/);
  assert.match(fail.run, /steps\.projcommit\.outcome/);
  assert.ok(w.indexOf(fail) > w.findIndex((s) => /^Upload to R2/.test(s.name)), "the upload still happens before the run is turned red");
  assert.match(w.find((s) => /Open an issue/.test(s.name)).if, /failure\(\) \|\| cancelled\(\)/);
  assert.equal(w.find((s) => /^Redeploy the site/.test(s.name)).if, "steps.projcommit.outputs.pushed == 'true'", "redeploy still follows a successful push");
});

test("promote-temps / promote-longrange: the redeploy-type step after the commit still runs after a push and is skipped after a failed one", () => {
  for (const [f, re] of [["promote-temps.yml", /^Rebuild temperatures/], ["promote-longrange.yml", /^Build the odds now/]]) {
    const steps = load(f).jobs.promote.steps;
    const i = steps.findIndex((s) => /^Commit$/.test(s.name));
    const after = steps[i + 1];
    assert.match(after.name, re);
    assert.equal(after.if, undefined, "default success(): skipped when the Commit step exits 1");
  }
});

// ---- pipefail ----
test("every promote step that pipes into tee runs under shell: bash (bash -eo pipefail)", () => {
  for (const f of ["promote-temps.yml", "promote-longrange.yml"]) {
    for (const s of load(f).jobs.promote.steps) if (/\|\s*tee\b/.test(s.run ?? "")) assert.equal(s.shell, "bash", `${f}: ${s.name}`);
  }
});

function blendSandbox(json) {
  const dir = mkdtempSync(join(tmpdir(), "pt-"));
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "blend.json"), JSON.stringify(json));
  writeFileSync(join(dir, "slr.json"), JSON.stringify({ version: "slr-v2", promote: {} }));
  return dir;
}
const useDir = (s, dir) => s.run.replaceAll("/tmp/", `${dir}/`);
process.env.GITHUB_STEP_SUMMARY = join(mkdtempSync(join(tmpdir(), "sum-")), "summary.md");

test("promote-temps 'Blend' step: a blend.json without weights now FAILS the step (exit 1); under the old default shell the same script exited 0", () => {
  const s = step("promote-temps.yml", "promote", /^Blend — ship/);
  const dir = blendSandbox({ version: "blend-v1" });
  const script = useDir(s, dir);
  const strict = runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script, shell: ["-eo", "pipefail"] });
  assert.notEqual(strict.status, 0);
  assert.match(strict.stdout + strict.stderr, /blend\.json has no weights\/factors — not shipped/);
  const old = runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script, shell: ["-e"] });
  assert.equal(old.status, 0, "documents the masking this change removes");
});
test("promote-temps 'Blend' step: a good blend.json still ships and exits 0", () => {
  const s = step("promote-temps.yml", "promote", /^Blend — ship/);
  const dir = blendSandbox({ version: "blend-v1", models: ["a"], leads: [1], weights: { 1: { a: 1 } }, factors: { r: 1 }, pooled_factors: { r: 1 } });
  const r = runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script: useDir(s, dir) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Blend: shipped blend-v1/);
});
test("promote-temps 'SLR' step: 'not shipped' by judgement is a normal exit 0; a missing/corrupt slr.json fails", () => {
  const s = step("promote-temps.yml", "promote", /^SLR/);
  const dir = blendSandbox({});
  const ok = runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script: useDir(s, dir) });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr); assert.match(ok.stdout, /not shipped/);
  writeFileSync(join(dir, "slr.json"), "{ not json");
  const bad = runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script: useDir(s, dir) });
  assert.notEqual(bad.status, 0);
  assert.equal(runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script: useDir(s, dir), shell: ["-e"] }).status, 0, "old shell hid it");
});
test("promote-longrange 'Keep the leads' step: a failing script is no longer masked by tee", () => {
  const s = step("promote-longrange.yml", "promote", /^Keep the leads/);
  const dir = blendSandbox({});
  const script = "python3 -c 'import sys; print(\"boom\"); sys.exit(2)' 2>&1 | tee -a /dev/null";
  assert.notEqual(runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script }).status, 0);
  assert.equal(runStep(s, { work: dir, bin: dir, out: "/dev/null" }, { script, shell: ["-e"] }).status, 0);
  assert.equal(s.shell, "bash");
});
