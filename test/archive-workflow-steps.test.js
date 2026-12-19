import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

/* The shell inside archive.yml's steps is the logic that decides whether an attempt is recorded and whether a paid
 * re-scrape starts. These tests run those very scripts (taken out of the YAML) in bash with a fake `aws`/`gh`/`jq`
 * environment, so a change to the workflow that breaks the behaviour is caught here, not in a red run. */

const load = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const wf = load("archive.yml");
const steps = wf.jobs.archive.steps;
const step = (re) => steps.find((s) => re.test(s.name ?? ""));

function sandbox({ manifest, ghRuns = "{\"workflow_runs\":[]}" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arch-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  if (manifest) writeFileSync(join(dir, "out/manifest.json"), JSON.stringify(manifest));
  // fake aws: logs every call; fake gh: logs, and answers `gh api` with ghRuns
  writeFileSync(join(dir, "bin/aws"), `#!/bin/bash\necho "aws $*" >> "${dir}/calls.log"\n`);
  writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\nif [ "$1" = api ]; then cat <<'EOF2'\n${ghRuns}\nEOF2\nfi\n`);
  chmodSync(join(dir, "bin/aws"), 0o755); chmodSync(join(dir, "bin/gh"), 0o755);
  return dir;
}
function runStep(s, dir, env = {}) {
  const r = spawnSync("bash", ["-e", "-c", s.run], { cwd: dir, env: { ...process.env, R2_ACCOUNT_ID: "acct", R2_BUCKET: "bkt", GITHUB_REPOSITORY: "o/r", REPO: "o/r", SELF: "1", PATH: `${dir}/bin:${process.env.PATH}`, ...Object.fromEntries(Object.entries(s.env ?? {}).filter(([, v]) => !String(v).includes("${{"))), ...Object.fromEntries(Object.entries(env)) }, encoding: "utf8" });
  let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
  return { ...r, calls };
}

const refused = { runId: "2026-12-19T09-00-00Z", sources: { "snow-forecast": { ok: false, rows: 0, attempt: { status: "refused", httpStatuses: { 403: 8 }, pagesTried: 8, pagesTotal: 357 } } } };

test("a fully refused Snow-Forecast retry (0 rows) still uploads runs/<id>.json, by a step that does not depend on packaging", () => {
  const s = step(/Upload the run manifest/);
  assert.ok(s, "manifest upload step exists");
  assert.match(s.if, /^always\(\)/, "runs even when an earlier step failed");
  assert.ok(!/package|steps\.(pack|parquet)/i.test(s.if), "does not depend on the Package step");
  const pkgIdx = steps.indexOf(step(/Package raw files/)), manIdx = steps.indexOf(s);
  assert.ok(manIdx < pkgIdx, "runs before the packaging step");
  const dir = sandbox({ manifest: refused });
  const r = runStep(s, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /aws s3 cp out\/manifest\.json s3:\/\/bkt\/runs\/2026-12-19T09-00-00Z\.json/);
  assert.match(r.calls, /aws s3 ls s3:\/\/bkt\/runs\/2026-12-19T09-00-00Z\.json/, "proves it landed");
});

test("no manifest at all is an error, not a quiet pass", () => {
  const r = runStep(step(/Upload the run manifest/), sandbox());
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /::error::collect\.js wrote no manifest/);
});

test("a manifest upload failure turns the run red (the final step covers it) and the step is continue-on-error only to reach that step", () => {
  const m = step(/Upload the run manifest/);
  assert.equal(m["continue-on-error"], true);
  const f = step(/Fail the run if any source/);
  assert.match(f.if, /steps\.manifest\.outcome == 'failure'/);
  assert.match(f.if, /^always\(\)/, "also runs after a failed Package step, so the red run explains itself");
});

test("a 0-row run still ends red: Package keeps failing on 'no rows converted'", () => {
  const py = readFileSync(new URL("../scripts/archive/to_parquet.py", import.meta.url), "utf8");
  assert.match(py, /raise SystemExit\("no rows converted"\)/);
});

const retry = () => step(/Start a later Snow-Forecast retry/);
const retried = (r) => /gh workflow run archive\.yml/.test(r.calls);

test("retry starts when Snow-Forecast itself was refused", () => {
  const r = runStep(retry(), sandbox({ manifest: refused }), { CUR: "0" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(retried(r)); assert.match(r.calls, /retry_attempt=1/);
});

test("Snow-Forecast 'partial' but still ok (another source failed): NO paid re-scrape", () => {
  const m = { runId: "x", sources: { "snow-forecast": { ok: true, rows: 900, attempt: { status: "partial", pagesOk: 340, pagesTried: 357, pagesTotal: 357 } }, nws: { ok: false, rows: 0 } } };
  const r = runStep(retry(), sandbox({ manifest: m }), { CUR: "0" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!retried(r), r.calls);
  assert.match(r.stdout, /not the failing source/);
});

test("Snow-Forecast ok: no retry; Snow-Forecast failed with ok=false and status 'partial' (too few pages): retry", () => {
  const ok = { runId: "x", sources: { "snow-forecast": { ok: true, attempt: { status: "ok" } } } };
  assert.ok(!retried(runStep(retry(), sandbox({ manifest: ok }), { CUR: "0" })));
  const low = { runId: "x", sources: { "snow-forecast": { ok: false, attempt: { status: "partial" } } } };
  assert.ok(retried(runStep(retry(), sandbox({ manifest: low }), { CUR: "0" })));
});

test("the workflow's retry condition stops after 2 retries", () => {
  assert.match(retry().if, /fromJSON\(inputs\.retry_attempt \|\| '0'\) < 2/);
});

/* ---- item 3: a retry must never displace a waiting scheduled run; cancelled runs must raise an alert ---- */
const pendingRuns = (status) => JSON.stringify({ workflow_runs: [{ id: 111, status }, { id: 1, status: "in_progress" }] });
const dispatched = (r) => /gh workflow run (archive|forecast)\.yml/.test(r.calls);

test("archive retry is NOT started while a scheduled run waits for the slot (it would cancel it); loud, not quiet", () => {
  for (const status of ["pending", "queued", "waiting"]) {
    const r = runStep(retry(), sandbox({ manifest: refused, ghRuns: pendingRuns(status) }), { CUR: "0", SELF: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!dispatched(r), `${status}: ${r.calls}`);
    assert.match(r.stdout, /::error::Snow-Forecast retry NOT started/);
  }
});

test("archive retry still starts when nothing else is waiting (the running run itself is ignored)", () => {
  const r = runStep(retry(), sandbox({ manifest: refused, ghRuns: JSON.stringify({ workflow_runs: [{ id: 1, status: "in_progress" }, { id: 90, status: "completed" }] }) }), { CUR: "0", SELF: "1" });
  assert.ok(dispatched(r), r.stdout + r.calls);
});

test("forecast retry has the same guard", () => {
  const f = load("forecast.yml").jobs.fetch.steps.find((x) => /Start a later retry/.test(x.name));
  const waits = runStep(f, sandbox({ ghRuns: pendingRuns("pending") }), { CUR: "1", SELF: "1" });
  assert.ok(!dispatched(waits)); assert.match(waits.stdout, /::error::Snow-Forecast scrape retry NOT started/);
  const free = runStep(f, sandbox({ ghRuns: JSON.stringify({ workflow_runs: [{ id: 1, status: "in_progress" }] }) }), { CUR: "1", SELF: "1" });
  assert.ok(dispatched(free)); assert.match(free.calls, /attempt=2/);
});

test("job timeouts end grey 'cancelled': the issue steps and the gate alert job treat that as a problem", () => {
  for (const [file, job] of [["archive.yml", "archive"], ["forecast.yml", "fetch"]]) {
    const w = load(file);
    const alert = w.jobs[job].steps.find((x) => /Open an issue on failure/.test(x.name));
    assert.match(alert.if, /failure\(\) \|\| cancelled\(\)/, `${file} issue step`);
    const g = w.jobs["alert-gate"];
    assert.ok(g, `${file} has the gate alert job`);
    assert.match(g.if, /needs\.gate\.result == 'cancelled'/); assert.match(g.if, /needs\.gate\.result == 'failure'/);
    assert.equal(g.permissions.issues, "write");
  }
  assert.match(load("season.yml").jobs.season.steps.find((x) => /Open an issue/.test(x.name)).if, /cancelled\(\)/);
});

test("retries are named so the watchdog can tell them from a full pass", () => {
  assert.match(wf["run-name"], /Snow-Forecast retry/);
  assert.match(load("forecast.yml")["run-name"], /retry attempt/);
});

test("a Snow-Forecast-only retry does not make the next scheduled full pass step aside", () => {
  const gate = wf.jobs.gate.steps.find((x) => x.id === "check").run;
  assert.match(gate, /test\("retry"\) \| not/);
});
