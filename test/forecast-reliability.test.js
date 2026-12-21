import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, existsSync, copyFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

/* 2026-12-21 (reliability round 4), forecast.yml.
 *  - Job and step limits are replayed against the REAL durations of every forecast.yml run 12-06..12-20
 *    (test/fixtures/forecast-run-durations.json, pulled from the REST API): no run that finished on its own may be cut short.
 *  - The fresh forecast is committed before the slow weather fetch; the retry dispatch comes straight after the scrape.
 *  - The commit steps are run in bash against a real local git remote, including a remote that refuses every push.
 * Nothing here calls the network, Open-Meteo or GitHub. */

const load = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));
const wf = load("forecast.yml");
const fetchJob = wf.jobs.fetch;
const steps = fetchJob.steps;
const byName = (re) => steps.find((s) => re.test(s.name ?? ""));
const idx = (re) => steps.findIndex((s) => re.test(s.name ?? ""));
const fx = JSON.parse(readFileSync(new URL("./fixtures/forecast-run-durations.json", import.meta.url), "utf8"));

// ---------- limits replayed against real runs ----------

const LIMIT = (re) => {
  const s = byName(re);
  assert.ok(s?.["timeout-minutes"], `${re} has a timeout`);
  return s["timeout-minutes"] * 60;
};

test("real data: the fixture covers two weeks of runs, including the 12-20 slow-weather day", () => {
  assert.ok(fx.runs.length >= 30);
  assert.ok(fx.runs.some((r) => r.id === 50680074377), "the 12-20 21:07 run");
  assert.ok(fx.runs.some((r) => r.branch !== "main"), "includes the branch dispatch of 12-18");
});

test("replay: no step that finished on its own in the last 14 days is cut short by its limit; the tightest margin is reported", () => {
  const limits = [
    [/^Scrape forecast$/, "Scrape forecast"],
    [/^Scrape skier reports$/, "Scrape skier reports"],
    [/^Fetch NWS weather$/, "Fetch NWS weather"],
    [/^Write the radar read-out$/, "Write the radar read-out"],
    [/^Write the radar read-out \(Tabulator snowfall\)$/, "Write the radar read-out (Tabulator snowfall)"],
  ];
  const rows = [];
  for (const [re, name] of limits) {
    const lim = LIMIT(re);
    const done = fx.runs.flatMap((r) => r.steps.filter(([n, , sec]) => n === name && sec != null).map(([, c, sec]) => ({ id: r.id, c, sec })));
    assert.ok(done.length >= 25, `${name}: enough samples`);
    const worst = done.reduce((a, b) => (b.sec > a.sec ? b : a));
    assert.ok(worst.sec < lim, `${name}: slowest ${worst.sec}s (run ${worst.id}) must stay under the ${lim}s limit`);
    rows.push({ step: name, limit_s: lim, slowest_s: worst.sec, run: worst.id, margin: +(lim / worst.sec).toFixed(2) });
  }
  console.log(JSON.stringify(rows));
  const tightest = rows.reduce((a, b) => (b.margin < a.margin ? b : a));
  console.log(`tightest step margin: ${tightest.step} ${tightest.margin}x (run ${tightest.run})`);
  assert.ok(tightest.margin >= 1.4, `margin ${tightest.margin} on ${tightest.step}`);
});

test("replay: the fetch job limit clears the slowest of 12-06..12-20 by more than 2x, and the gate limit is untouched", () => {
  const jobs = fx.runs.map((r) => ({ id: r.id, sec: r.jobs.fetch?.sec })).filter((j) => j.sec != null);
  const worst = jobs.reduce((a, b) => (b.sec > a.sec ? b : a));
  const lim = fetchJob["timeout-minutes"] * 60;
  console.log(`fetch job: limit ${lim}s, slowest ${worst.sec}s (run ${worst.id}), margin ${(lim / worst.sec).toFixed(2)}x`);
  assert.ok(lim / worst.sec > 2, "job limit margin");
  const gateWorst = Math.max(...fx.runs.map((r) => r.jobs.gate?.sec ?? 0));
  assert.ok(wf.jobs.gate["timeout-minutes"] * 60 > gateWorst);
});

test("replay: the forecast commit comes earlier than before in every real run, and by 12+ minutes on the slow days", () => {
  const rows = [];
  for (const r of fx.runs) {
    const names = r.steps.map((s) => s[0]);
    const iOld = names.indexOf("Commit if changed");
    const iWx = names.indexOf("Fetch NWS weather");
    if (iOld < 0 || iWx < 0) continue;
    const sum = (to) => r.steps.slice(0, to).reduce((t, s) => t + (s[2] ?? 0), 0);
    const oldSec = sum(iOld), newSec = sum(iWx);
    assert.ok(newSec <= oldSec);
    rows.push({ id: r.id, created: r.created.slice(5, 16), old_s: oldSec, new_s: newSec, saved_s: oldSec - newSec });
  }
  assert.ok(rows.length >= 20);
  const slow = rows.find((x) => x.id === 50680074377);
  console.log(JSON.stringify(rows.filter((x) => x.saved_s > 400)));
  assert.ok(slow.saved_s >= 12 * 60, `12-20 21:07 run saves ${slow.saved_s}s`);
});

// ---------- structure ----------

test("a dispatch from a branch cannot scrape or publish: gate and fetch are skipped unless ref is main", () => {
  assert.match(wf.jobs.gate.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(fetchJob.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(fetchJob.if, /needs\.gate\.outputs\.go == 'true'/);
  assert.equal(fetchJob.needs, "gate", "fetch still waits for the gate, so a skipped gate skips it");
});

test("order: scrape, then the retry dispatch, then the forecast commit and its redeploys, then weather and read-out, then the late commit", () => {
  const order = ["^Scrape forecast$", "^Start a later retry", "^Scrape skier reports$", "^Commit the forecast$", "^Redeploy the site$",
    "^Refresh the anchored terrain maps$", "^Fetch NWS weather$", "^Write the radar read-out$", "^Commit the weather row and read-out$", "^Redeploy the site \\(weather row and read-out\\)$", "^Fail the run if"]
    .map((p) => idx(new RegExp(p)));
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(new Set(order).size, order.length);
});

test("the forecast commit carries only the scraped files; the weather and read-out commit carries only its own", () => {
  const early = byName(/^Commit the forecast$/).run, late = byName(/^Commit the weather row and read-out$/).run;
  // 2026-12-21: published as whole files by scripts/ops/publish-whole-file.js (test/ops-publish-whole-file.test.js)
  assert.match(early, /publish-whole-file\.js --message "forecast: [^\n]*\n\s*public\/forecast\.json public\/history\.json public\/reports\.json\n/);
  assert.doesNotMatch(early, /weather\.json|editorial/);
  assert.match(late, /publish-whole-file\.js --message "forecast weather and read-out: [^\n]*\n\s*--what [^\n]*\n\s*public\/weather\.json public\/editorial\.json public\/editorial-ours\.json\n/);
  assert.match(late, /editorial-ours\.json/);
  assert.doesNotMatch(late, /forecast\.json|history\.json|reports\.json/);
});

test("the retry step and its 3-attempt cap are unchanged, and it no longer depends on weather or the read-out", () => {
  const r = byName(/Start a later retry/);
  assert.match(r.if, /steps\.scrape\.outcome == 'failure' && fromJSON\(inputs\.attempt \|\| '1'\) < 3/);
  assert.equal(r["continue-on-error"], true);
  assert.ok(idx(/Start a later retry/) < idx(/Fetch NWS weather/));
});

test("every red path still reaches the issue step (failure() || cancelled()), and the late steps only start after the forecast is out", () => {
  assert.match(steps.find((s) => /Open an issue on failure/.test(s.name)).if, /failure\(\) \|\| cancelled\(\)/);
  const fail = byName(/^Fail the run if/);
  for (const k of ["scrape", "reports", "weather", "readout"]) assert.match(fail.if, new RegExp(`steps\\.${k}\\.outcome == 'failure'`));
  // the weather step keeps continue-on-error (a weather failure must not cost the forecast) and now has a hard limit
  assert.equal(byName(/^Fetch NWS weather$/)["continue-on-error"], true);
  assert.ok(byName(/^Fetch NWS weather$/)["timeout-minutes"] >= 20);
});

// ---------- run the commit steps against a real git remote ----------

const sh = (cwd, cmd, env = {}) => spawnSync("bash", ["-ec", cmd], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });

function repo({ refusePush = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "fc-"));
  const origin = join(root, "origin.git"), work = join(root, "work"), other = join(root, "other"), bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "sleep"), "#!/bin/bash\nexit 0\n"); chmodSync(join(bin, "sleep"), 0o755);
  const g = (cwd, c) => { const r = sh(cwd, c); assert.equal(r.status, 0, r.stderr); };
  g(root, `git init -q --bare -b main origin.git && git init -q -b main work && cd work
           git config user.email t@t && git config user.name t && mkdir -p public && for f in forecast history reports weather editorial; do echo '{"v":0}' > public/$f.json; done
           git add -A && git commit -q -m init && git remote add origin ../origin.git && git push -q -u origin main`);
  g(root, "git clone -q origin.git other");
  // the commit steps run scripts/ops/publish-whole-file.js from the checkout (untracked here; it only publishes the paths it is given)
  mkdirSync(join(work, "scripts/ops"), { recursive: true });
  for (const f of ["publish-whole-file.js", "publish-whole-file-lib.js"]) copyFileSync(new URL(`../scripts/ops/${f}`, import.meta.url), join(work, "scripts/ops", f));
  // the library imports the app's own check (src/lib/readout.js and what it imports)
  cpSync(new URL("../src/lib", import.meta.url), join(work, "src/lib"), { recursive: true });
  if (refusePush) { writeFileSync(join(origin, "hooks/pre-receive"), "#!/bin/bash\necho refused >&2\nexit 1\n"); chmodSync(join(origin, "hooks/pre-receive"), 0o755); }
  const out = join(root, "gh_out"); writeFileSync(out, "");
  return { root, origin, work, other, bin, out };
}
const runStep = (s, r) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", s.run], { cwd: r.work, env: { ...process.env, PATH: `${r.bin}:${process.env.PATH}`, GITHUB_OUTPUT: r.out, GITHUB_STEP_SUMMARY: join(r.root, "gh_sum") }, encoding: "utf8" });
const filesOfHead = (r, ref = "HEAD") => spawnSync("git", ["show", "--name-only", "--format=%s", ref], { cwd: r.work, encoding: "utf8" }).stdout.trim().split("\n");

test("forecast commit: pushes forecast, history and reports only, leaves weather and the read-out for the second commit", () => {
  const r = repo();
  // what the scrape steps leave in the tree at that point in a real run: the scraped files only
  for (const f of ["forecast", "history", "reports"]) writeFileSync(join(r.work, `public/${f}.json`), `{"v":1,"f":"${f}"}`);
  const res = runStep(byName(/^Commit the forecast$/), r);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
  const files = filesOfHead(r);
  assert.match(files[0], /^forecast: /);
  assert.deepEqual(files.slice(1).filter(Boolean).sort(), ["public/forecast.json", "public/history.json", "public/reports.json"]);
  assert.equal(sh(r.origin, "git log -1 --format=%s main").stdout.trim().startsWith("forecast: "), true);
  // then the slow steps write the weather row and the read-outs; the late commit takes exactly those, with pushed=true again
  for (const f of ["weather", "editorial"]) writeFileSync(join(r.work, `public/${f}.json`), `{"v":1,"f":"${f}"}`);
  writeFileSync(join(r.work, "public/editorial-ours.json"), "{}");
  writeFileSync(r.out, "");
  const late = runStep(byName(/^Commit the weather row and read-out$/), r);
  assert.equal(late.status, 0, late.stdout + late.stderr);
  assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
  assert.deepEqual(filesOfHead(r).slice(1).filter(Boolean).sort(), ["public/editorial-ours.json", "public/editorial.json", "public/weather.json"]);
});

test("forecast commit: nothing changed is a clean no-op, with no pushed output (no redeploy)", () => {
  const r = repo();
  const res = runStep(byName(/^Commit the forecast$/), r);
  assert.equal(res.status, 0);
  assert.doesNotMatch(readFileSync(r.out, "utf8"), /pushed/);
});

test("forecast commit: a remote that refuses every push ends the step RED with ::error, no pushed output", () => {
  const r = repo({ refusePush: true });
  writeFileSync(join(r.work, "public/forecast.json"), '{"v":2}');
  const res = runStep(byName(/^Commit the forecast$/), r);
  assert.notEqual(res.status, 0);
  assert.match(res.stdout, /::error::push failed after 3 tries/);
  assert.doesNotMatch(readFileSync(r.out, "utf8"), /pushed/);
  const late = repo({ refusePush: true });
  writeFileSync(join(late.work, "public/weather.json"), '{"v":2}');
  const l = runStep(byName(/^Commit the weather row and read-out$/), late);
  assert.notEqual(l.status, 0);
  assert.match(l.stdout, /::error::push failed after 3 tries \(weather row and read-out are NOT live; the forecast itself already is\)/);
});

test("forecast commit: survives another job pushing to main in between (fetch, whole-file choice, then push)", () => {
  const r = repo();
  sh(r.other, "git config user.email t@t && git config user.name t && echo '{\"x\":1}' > public/blend-forecast.json && git add -A && git commit -q -m other && git push -q origin main");
  writeFileSync(join(r.work, "public/forecast.json"), '{"v":3}');
  const res = runStep(byName(/^Commit the forecast$/), r);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(readFileSync(r.out, "utf8"), /pushed=true/);
  assert.equal(existsSync(join(r.work, "public/blend-forecast.json")), true);
});
