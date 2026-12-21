/* scripts/ops/publish-whole-file.js: data files are published as ONE whole copy, never merged hunk by hunk.
 *
 * The three production cases (fixtures in test/fixtures/publish-whole-file/, real files from the repo):
 *   cN.base   = public/editorial-ours.json at the forecast run's checkout
 *   cN.origin = the same file in the blend commit that the run rebased onto (the commit's parent)
 *   cN.mixed  = the same file in the production commit (what the site served)
 *   cN.ours   = the forecast run's own build. The run artifacts could not be downloaded, so this is reconstructed from
 *               the three files above (git merge-file --ours mixed origin base); the test below shows the old publish
 *               step turns it into the production file byte for byte.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, symlinkSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { publish, chooseCopy } from "../scripts/ops/publish-whole-file-lib.js";
import { oursReadoutMatches } from "../src/lib/readout.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "test/fixtures/publish-whole-file");
const SCRIPT = join(ROOT, "scripts/ops/publish-whole-file.js");
const fx = (n, k) => readFileSync(join(FIX, `${n}.${k}.json`), "utf8");
const ED = "public/editorial-ours.json", FC = "public/forecast.json", BL = "public/blend-forecast.json";

const CASES = [
  { n: "c1", commit: "8b8ed49711229c26c7ba3546873f2ee3d7f45fd2", checkout: "57133bf2", parent: "612170f8",
    blobs: { base: "76de94e93433709cf6e143187551e07e7900000c", origin: "22803dd8f207b4f532ce6137cbbce268ca11fc96", mixed: "185980ae1fd40d3a4461ea338149a5525d42f16e" },
    fc: { base: "2026-12-19T14:07:11.871Z", origin: "2026-12-19T14:07:11.871Z", ours: "2026-12-19T15:34:00.799Z" },
    bl: { base: ["2026-12-19T14:41:13.005Z", "2026-12-19T14:08:05.865Z"], origin: ["2026-12-19T15:35:50.112Z", "2026-12-19T15:07:59.062Z"] } },
  { n: "c2", commit: "79103ea7f7f2458e49cad8f0732d2276ce8d3d4a", checkout: "e5ad4158", parent: "15640b07",
    blobs: { base: "dc953ae55b5618abb6cb4d0ad82ef7b83fe99b59", origin: "b323a3376ab65021ae6ea4de4af3324a1585392f", mixed: "7418ad70af869f14609bb1a2ebf60cbdd77c1b09" },
    fc: { base: "2026-12-20T06:08:17.329Z", origin: "2026-12-20T06:08:17.329Z", ours: null /* scrape failed: forecast.json not in that commit */ },
    bl: { base: ["2026-12-20T20:38:15.883Z", "2026-12-20T20:08:05.868Z"], origin: ["2026-12-20T21:19:15.807Z", "2026-12-20T21:08:18.785Z"] } },
  { n: "c3", commit: "f16b3885dd23072e3b8ac03b44b2169e474abfad", checkout: "10030805", parent: "b20e2b44",
    blobs: { base: "383905bfa91f9678b51ce79dc31a68bfd91e3bc6", origin: "13e74b8e35b1a5ea1b9e295a7054f06c5b5d55e4", mixed: "f7403cb7b8bca769b143b98141e7c4d34afe18a1" },
    fc: { base: "2026-12-20T06:08:17.329Z", origin: "2026-12-20T06:08:17.329Z", ours: "2026-12-20T22:25:01.983Z" },
    bl: { base: ["2026-12-20T21:19:15.807Z", "2026-12-20T21:08:18.785Z"], origin: ["2026-12-20T22:39:48.577Z", "2026-12-20T22:09:00.208Z"] } },
];

/* ------------------------------------------------------------ local repos */

/* Never the runner's own files: a test that inherited GITHUB_OUTPUT / GITHUB_STEP_SUMMARY wrote "pushed=true" and
   publish summaries into the CI job's real outputs (verifier, 2026-12-21). */
const SINK = mkdtempSync(join(tmpdir(), "pwf-sink-"));
const ENV = { ...process.env, GITHUB_OUTPUT: join(SINK, "out"), GITHUB_STEP_SUMMARY: join(SINK, "sum"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 64 << 20 }).trim();
const put = (dir, files) => { for (const [p, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); } };
const commitAll = (dir, msg) => { git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", msg); };
const stamp = (generatedAt, extra = {}) => JSON.stringify({ generatedAt, ...extra, resorts: [] }, null, 1);
const blend = ([generatedAt, fetchedAt]) => JSON.stringify({ generatedAt, fetchedAt, resorts: {} }, null, 1);

/** A bare "GitHub" with `start` on main, and a runner checkout of it. */
function setup(start) {
  const root = mkdtempSync(join(tmpdir(), "pwf-"));
  const remote = join(root, "remote.git"), seed = join(root, "seed"), run = join(root, "run"), other = join(root, "other");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", seed);
  put(seed, start); commitAll(seed, "start");
  git(seed, "remote", "add", "origin", remote); git(seed, "push", "-q", "origin", "main");
  git(root, "clone", "-q", remote, run); git(root, "clone", "-q", remote, other);
  for (const d of [run, other]) { git(d, "config", "user.name", "tabulator-bot"); git(d, "config", "user.email", "actions@github.com"); }
  return { root, remote, run, other, out: join(root, "gh_out"), sum: join(root, "gh_sum") };
}
/** The other job pushes (as blend.yml did). */
function otherPushes(r, files, msg = "blend-forecast") { git(r.other, "pull", "-q", "--ff-only"); put(r.other, files); commitAll(r.other, msg); git(r.other, "push", "-q", "origin", "main"); }
const onMain = (r, p) => git(r.remote, "show", `main:${p}`) + "\n";
const onMainRaw = (r, p) => execFileSync("git", ["show", `main:${p}`], { cwd: r.remote, encoding: "utf8", maxBuffer: 64 << 20 });

/** Put the CLI, its library and the app check it imports into a runner checkout (untracked, as in the real one). */
function installScript(dir, scriptsDir = join(dir, "scripts/ops")) {
  mkdirSync(scriptsDir, { recursive: true });
  for (const f of ["publish-whole-file.js", "publish-whole-file-lib.js"]) writeFileSync(join(scriptsDir, f), readFileSync(join(ROOT, "scripts/ops", f)));
  cpSync(join(ROOT, "src/lib"), join(scriptsDir, "../../src/lib"), { recursive: true });
}

/** The publish step as it was until 2026-12-21 (blend.yml / forecast.yml). */
function oldPublish(r, paths, msg) {
  git(r.run, "add", ...paths); git(r.run, "commit", "-q", "-m", msg);
  for (let i = 0; i < 3; i++) {
    const ok = spawnSync("bash", ["-c", "git pull --rebase -X theirs -q origin main && git push -q"], { cwd: r.run, env: ENV }).status === 0;
    if (ok) return true;
    spawnSync("git", ["rebase", "--abort"], { cwd: r.run, env: ENV });
  }
  return false;
}

/** Each production case as it happened: checkout at base, blend pushes, then the forecast run publishes. */
function stage(c) {
  const r = setup({ [ED]: fx(c.n, "base"), [FC]: stamp(c.fc.base), [BL]: blend(c.bl.base), "public/weather.json": stamp("2026-01-01T00:00:00Z") });
  otherPushes(r, { [ED]: fx(c.n, "origin"), [BL]: blend(c.bl.origin) });
  // Each of the three commits also carried a new weather.json (as the late commit does now), so there is always a push.
  const ours = { [ED]: fx(c.n, "ours"), "public/weather.json": stamp("2026-12-21T00:00:00Z") };
  if (c.fc.ours) ours[FC] = stamp(c.fc.ours);
  put(r.run, ours);
  return { r, paths: Object.keys(ours) };
}

/** The property the fix guarantees: what main serves is one of the two builds, byte for byte. */
function assertWhole(text, c) {
  assert.ok(text === fx(c.n, "ours") || text === fx(c.n, "origin"), `${c.n}: main serves a file that is neither build (a hunk-wise mix)`);
}

/* ------------------------------------------------------------ tests */

test("fixtures are the real production files (blob ids from the repo)", () => {
  for (const c of CASES) for (const k of ["base", "origin", "mixed"]) {
    const id = execFileSync("git", ["hash-object", join(FIX, `${c.n}.${k}.json`)], { encoding: "utf8" }).trim();
    assert.equal(id, c.blobs[k], `${c.n}.${k}`);
  }
});

for (const c of CASES) {
  test(`${c.n} (${c.commit.slice(0, 8)}): the OLD publish step reproduces the production mix byte for byte, and it fails the whole-file check`, () => {
    const { r, paths } = stage(c);
    assert.equal(oldPublish(r, paths, "forecast"), true);
    const served = onMainRaw(r, ED);
    assert.equal(served, fx(c.n, "mixed"), "old -X theirs rebase = production commit");
    assert.throws(() => assertWhole(served, c), /neither build/);
    // The defect the app could not see: the old read-out's text under the newer blend's stamp.
    const m = JSON.parse(served), o = JSON.parse(fx(c.n, "ours"));
    assert.equal(m.blendGeneratedAt, JSON.parse(fx(c.n, "origin")).blendGeneratedAt);
    assert.equal(m.overview, o.overview);
    assert.notEqual(o.blendGeneratedAt, m.blendGeneratedAt);
  });

  test(`${c.n} (${c.commit.slice(0, 8)}): the NEW script publishes one whole file, the one written from the published blend`, () => {
    const { r, paths } = stage(c);
    writeFileSync(r.out, ""); writeFileSync(r.sum, "");
    const res = publish({ paths, message: "forecast", cwd: r.run, sleepS: 0, log: () => {}, output: r.out, summary: r.sum });
    assert.equal(res.pushed, true);
    const served = onMainRaw(r, ED);
    assertWhole(served, c);
    // In all three cases the blend's copy is the one that fits the live blend (c2: forecast + blend; c1, c3: blend only,
    // because this run's own copy was written from the older blend). The app would show it, and correctly.
    assert.equal(served, fx(c.n, "origin"));
    assert.equal(oursReadoutMatches(JSON.parse(served), JSON.parse(onMainRaw(r, BL))), true);
    assert.equal(oursReadoutMatches(JSON.parse(fx(c.n, "ours")), JSON.parse(onMainRaw(r, BL))), false, "this run's copy was written from the older blend");
    if (c.fc.ours) assert.equal(JSON.parse(onMainRaw(r, FC)).generatedAt, c.fc.ours, "the run's forecast.json is still published");
    assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n");
    assert.match(readFileSync(r.sum, "utf8"), /editorial-ours\.json: kept main's copy/);
    // The runner's checkout follows main (later steps read the published files).
    assert.equal(git(r.run, "rev-parse", "HEAD"), git(r.remote, "rev-parse", "main"));
    assert.equal(readFileSync(join(r.run, ED), "utf8"), served);
  });
}

test("this run's copy wins when it is the one written from the published pair (blend publishing a new blend + read-out)", () => {
  const F = "2026-12-21T06:08:04.997Z";
  const old = JSON.stringify({ generatedAt: "2026-12-21T06:16:05Z", forecastGeneratedAt: F, snowfall: "tabulator", blendGeneratedAt: "2026-12-21T05:37:46Z", overview: "old" }, null, 1);
  const r = setup({ [ED]: old, [FC]: stamp("2026-12-21T05:00:00Z"), [BL]: blend(["2026-12-21T05:37:46Z", "2026-12-21T05:08:00Z"]) });
  // forecast.yml publishes a new forecast + its read-out (still on the 05:37 blend) while the blend runs
  const fromForecast = JSON.stringify({ generatedAt: "2026-12-21T06:16:30Z", forecastGeneratedAt: F, snowfall: "tabulator", blendGeneratedAt: "2026-12-21T05:37:46Z", overview: "forecast run" }, null, 1);
  otherPushes(r, { [FC]: stamp(F), [ED]: fromForecast }, "forecast");
  const mine = JSON.stringify({ generatedAt: "2026-12-21T06:40:00Z", forecastGeneratedAt: F, snowfall: "tabulator", blendGeneratedAt: "2026-12-21T06:39:00Z", overview: "blend run" }, null, 1);
  put(r.run, { [BL]: blend(["2026-12-21T06:39:00Z", "2026-12-21T06:08:00Z"]), [ED]: mine });
  const res = publish({ paths: [BL, ED], message: "blend-forecast", cwd: r.run, sleepS: 0, log: () => {}, output: null, summary: null });
  assert.equal(res.pushed, true);
  assert.equal(onMainRaw(r, ED), mine);
  assert.equal(JSON.parse(onMainRaw(r, FC)).generatedAt, F, "forecast.json pushed by the other job is kept");
  assert.equal(oursReadoutMatches(JSON.parse(onMainRaw(r, ED)), JSON.parse(onMainRaw(r, BL))), true);
});

test("neither copy fits the published pair: the newer blendGeneratedAt is kept, whole", () => {
  const e = (g, b, o) => JSON.stringify({ generatedAt: g, forecastGeneratedAt: "2026-12-21T01:00:00Z", snowfall: "tabulator", blendGeneratedAt: b, overview: o });
  const pub = { "public/forecast.json": stamp("2026-12-21T09:00:00Z"), "public/blend-forecast.json": blend(["2026-12-21T09:30:00Z", "x"]) };
  const r1 = chooseCopy(ED, e("2026-12-21T08:00:00Z", "2026-12-21T07:00:00Z", "a"), e("2026-12-21T07:30:00Z", "2026-12-21T07:10:00Z", "b"), (p) => pub[p]);
  assert.equal(r1.pick, "origin"); assert.match(r1.why, /neither copy is shown by the app/);
  const r2 = chooseCopy(ED, e("2026-12-21T08:00:00Z", "2026-12-21T07:20:00Z", "a"), e("2026-12-21T07:30:00Z", "2026-12-21T07:10:00Z", "b"), (p) => pub[p]);
  assert.equal(r2.pick, "ours");
});

test("other data files: newer build stamp wins as a whole file (generatedAt, history.json updatedAt)", () => {
  assert.equal(chooseCopy("public/weather.json", stamp("2026-12-21T06:00:00Z"), stamp("2026-12-21T06:10:00Z")).pick, "origin");
  assert.equal(chooseCopy("public/weather.json", stamp("2026-12-21T06:20:00Z"), stamp("2026-12-21T06:10:00Z")).pick, "ours");
  assert.equal(chooseCopy("public/history.json", JSON.stringify({ updatedAt: "2026-12-21T06:00:00Z" }), JSON.stringify({ updatedAt: "2026-12-21T05:00:00Z" })).pick, "ours");
  const bad = chooseCopy("public/weather.json", "{not json", stamp("2026-12-21T06:10:00Z"));
  assert.equal(bad.pick, "origin"); assert.equal(bad.warn, true);
});

test("a file this run did not change is never pushed over a newer copy; nothing changed = no push, no pushed=true", () => {
  const r = setup({ [ED]: stamp("2026-12-21T01:00:00Z"), "public/weather.json": stamp("2026-12-21T01:00:00Z") });
  otherPushes(r, { [ED]: stamp("2026-12-21T02:00:00Z") });
  writeFileSync(r.out, "");
  const before = git(r.remote, "rev-parse", "main");
  const res = publish({ paths: [ED, "public/weather.json", "public/missing.json"], message: "x", cwd: r.run, sleepS: 0, log: () => {}, output: r.out, summary: null });
  assert.equal(res.pushed, false); assert.equal(res.reason, "no change");
  assert.equal(git(r.remote, "rev-parse", "main"), before);
  assert.equal(readFileSync(r.out, "utf8"), "");
});

/** pre-push hook: before our push lands, the other job pushes a newer read-out (`times` times). */
function raceHook(r, times) {
  const hook = join(r.run, ".git/hooks/pre-push");
  const count = join(r.root, "races");
  writeFileSync(hook, `#!/usr/bin/env bash
set -e
n=$(cat "${count}" 2>/dev/null || echo 0)
[ "$n" -ge ${times} ] && exit 0
echo $((n+1)) > "${count}"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
cd "${r.other}"
git pull -q --ff-only
printf '{"generatedAt":"2026-12-21T07:%02d:00Z","forecastGeneratedAt":"F","snowfall":"tabulator","blendGeneratedAt":"2026-12-21T07:%02d:00Z","overview":"race %s"}' $((n+10)) $((n+10)) $((n+1)) > public/editorial-ours.json
printf '{"generatedAt":"2026-12-21T07:%02d:00Z","resorts":{}}' $((n+10)) > public/blend-forecast.json
git add -A && git commit -q -m "race $((n+1))" && git push -q origin main
`);
  chmodSync(hook, 0o755);
  return count;
}

test("race: main moves between the choice and the push -> push rejected, fetch again, choose again, push a whole file", () => {
  const r = setup({ [ED]: JSON.stringify({ generatedAt: "2026-12-21T06:00:00Z", forecastGeneratedAt: "F", snowfall: "tabulator", blendGeneratedAt: "2026-12-21T06:00:00Z", overview: "base" }), [FC]: JSON.stringify({ generatedAt: "F" }), [BL]: blend(["2026-12-21T06:00:00Z", "x"]) });
  const mine = JSON.stringify({ generatedAt: "2026-12-21T06:30:00Z", forecastGeneratedAt: "F", snowfall: "tabulator", blendGeneratedAt: "2026-12-21T06:00:00Z", overview: "mine" });
  put(r.run, { [ED]: mine });
  raceHook(r, 1);
  writeFileSync(r.out, "");
  const logs = [];
  const res = publish({ paths: [ED], message: "forecast weather and read-out", cwd: r.run, sleepS: 0, log: (s) => logs.push(s), output: r.out, summary: null });
  // Attempt 1 chose ours (main unchanged), the hook pushed race 1, our push was rejected. Attempt 2 sees race 1, which fits
  // the published blend; it is kept whole (nothing of ours to add: main already holds exactly the chosen files).
  assert.ok(logs.some((l) => /attempt 1\/3: push of .* was rejected/.test(l)), logs.join("\n"));
  assert.match(onMainRaw(r, ED), /"overview":"race 1"/);
  // As the old step ("Everything up-to-date" -> pushed=true): main holds exactly the chosen files, so the redeploys run.
  assert.equal(res.pushed, true); assert.equal(res.alreadyOnMain, true); assert.equal(res.reason, "already on main");
  assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n");
});

test("race where ours still wins after the re-fetch: pushed on attempt 2, pushed=true once", () => {
  const r = setup({ [ED]: JSON.stringify({ generatedAt: "2026-12-21T06:00:00Z", forecastGeneratedAt: "F", snowfall: "tabulator", blendGeneratedAt: "2026-12-21T06:00:00Z", overview: "base" }), [FC]: JSON.stringify({ generatedAt: "F" }), [BL]: blend(["2026-12-21T06:00:00Z", "x"]) });
  // ours publishes the NEWEST blend and its read-out: it fits the pair after the race too
  const mine = JSON.stringify({ generatedAt: "2026-12-21T08:00:00Z", forecastGeneratedAt: "F", snowfall: "tabulator", blendGeneratedAt: "2026-12-21T08:00:00Z", overview: "mine" });
  put(r.run, { [ED]: mine, [BL]: JSON.stringify({ generatedAt: "2026-12-21T08:00:00Z", resorts: {} }) });
  raceHook(r, 1);
  writeFileSync(r.out, "");
  const res = publish({ paths: [BL, ED], message: "blend-forecast", cwd: r.run, sleepS: 0, log: () => {}, output: r.out, summary: null });
  assert.equal(res.pushed, true); assert.equal(res.attempt, 2);
  assert.equal(onMainRaw(r, ED), mine);
  assert.equal(git(r.remote, "log", "-1", "--format=%P", "main").split(" ").length, 1, "a plain fast-forward commit, no merge");
  assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n");
});

test("main moves on every try: CLI fails loudly after 3 tries (::error::, exit 1, no pushed=true, nothing of ours on main)", () => {
  const r = setup({ [ED]: JSON.stringify({ generatedAt: "2026-12-21T06:00:00Z", forecastGeneratedAt: "F", snowfall: "tabulator", blendGeneratedAt: "2026-12-21T06:00:00Z", overview: "base" }), [FC]: JSON.stringify({ generatedAt: "F" }), [BL]: blend(["2026-12-21T06:00:00Z", "x"]) });
  const mine = JSON.stringify({ generatedAt: "2026-12-21T09:00:00Z", forecastGeneratedAt: "F", snowfall: "tabulator", blendGeneratedAt: "2026-12-21T09:00:00Z", overview: "mine" });
  put(r.run, { [ED]: mine, [BL]: JSON.stringify({ generatedAt: "2026-12-21T09:00:00Z", resorts: {} }) });
  raceHook(r, 99);
  writeFileSync(r.out, "");
  const p = spawnSync("node", [SCRIPT, "--message", "blend-forecast", BL, ED], { cwd: r.run, env: { ...ENV, GITHUB_OUTPUT: r.out, PUBLISH_RETRY_SLEEP_S: "0" }, encoding: "utf8" });
  assert.equal(p.status, 1);
  assert.match(p.stdout, /::error::push failed after 3 tries \[/);
  assert.equal(readFileSync(r.out, "utf8"), "");
  assert.doesNotMatch(onMainRaw(r, ED), /"overview":"mine"/);
  assert.equal(readFileSync(join(r.root, "races"), "utf8").trim(), "3");
});

test("CLI: usage error is loud; a published run writes pushed=true and exits 0", () => {
  const r = setup({ "public/weather.json": stamp("2026-12-21T01:00:00Z") });
  assert.equal(spawnSync("node", [SCRIPT, "public/weather.json"], { cwd: r.run, env: ENV }).status, 2);
  put(r.run, { "public/weather.json": stamp("2026-12-21T02:00:00Z") });
  writeFileSync(r.out, "");
  const p = spawnSync("node", [SCRIPT, "--message", "w", "public/weather.json"], { cwd: r.run, env: { ...ENV, GITHUB_OUTPUT: r.out, PUBLISH_RETRY_SLEEP_S: "0" }, encoding: "utf8" });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n");
  assert.equal(onMain(r, "public/weather.json").trim(), stamp("2026-12-21T02:00:00Z"));
  assert.ok(existsSync(join(r.run, "public/weather.json")));
});

/* ------------------------------------------------------------ the workflows */

/** Workflow text without YAML comment lines (the comments explain the old -X theirs defect by name). */
const wf = (f) => readFileSync(join(ROOT, ".github/workflows", f), "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
/** The `run:` body of the step named `name`. */
function stepRun(text, name) {
  const i = text.indexOf(`- name: ${name}\n`);
  assert.ok(i >= 0, `step "${name}" exists`);
  const rest = text.slice(i + 1);
  const end = rest.search(/\n {6}- (name|uses):/);
  return end < 0 ? rest : rest.slice(0, end);
}

test("blend.yml and forecast.yml: no -X theirs, no pull/rebase/merge/force on the data commits; both use the whole-file script", () => {
  for (const f of ["blend.yml", "forecast.yml"]) {
    const t = wf(f);
    assert.doesNotMatch(t, /-X\s*theirs|--strategy-option[= ]theirs/, `${f}: no -X theirs`);
    assert.doesNotMatch(t, /git pull --rebase|git rebase|git merge|push (-f|--force)/, `${f}: no rebase, merge or force push`);
  }
  const steps = [
    ["forecast.yml", "Commit the forecast", ["public/forecast.json", "public/history.json", "public/reports.json"], null],
    ["forecast.yml", "Commit the weather row and read-out", ["public/weather.json", "public/editorial.json", "public/editorial-ours.json"], '--what " (weather row and read-out are NOT live; the forecast itself already is)"'],
    ["blend.yml", "Commit our forecast", ["public/blend-forecast.json", "public/editorial-ours.json"], '--what " — today\'s blend is NOT live"'],
  ];
  for (const [f, name, paths, err] of steps) {
    const s = stepRun(wf(f), name);
    assert.match(s, /shell: bash/, `${f} ${name}: shell: bash`);
    assert.match(s, /node scripts\/ops\/publish-whole-file\.js --message /, `${f} ${name}: uses the script`);
    for (const p of paths) assert.ok(s.includes(p), `${f} ${name}: publishes ${p}`);
    // the script prints the ::error:: (fetch or push, with this suffix) and exits 1; the step (bash -eo pipefail) goes red
    if (err) assert.ok(s.includes(err), `${f} ${name}: keeps its error text`);
    assert.doesNotMatch(s, /\|\|/, `${f} ${name}: no wrapper that could print "push failed" for a fetch failure`);
    assert.doesNotMatch(s, /git (add|commit|push)/, `${f} ${name}: the script does the commit and push`);
  }
});

test("works from a depth-1 checkout (actions/checkout default)", () => {
  const r = setup({ [ED]: fx("c2", "base"), [FC]: stamp("2026-12-20T06:08:17.329Z"), [BL]: blend(["2026-12-20T20:38:15.883Z", "x"]), "public/weather.json": stamp("2026-12-20T20:00:00Z") });
  const shallow = join(r.root, "shallow");
  git(r.root, "clone", "-q", "--depth", "1", `file://${r.remote}`, shallow);
  git(shallow, "config", "user.name", "tabulator-bot"); git(shallow, "config", "user.email", "actions@github.com");
  otherPushes(r, { [ED]: fx("c2", "origin"), [BL]: blend(["2026-12-21T21:19:15.807Z", "x"]) });
  put(shallow, { [ED]: fx("c2", "ours"), "public/weather.json": stamp("2026-12-20T21:20:00Z") });
  const res = publish({ paths: ["public/weather.json", "public/editorial.json", ED], message: "late", cwd: shallow, sleepS: 0, log: () => {}, output: null, summary: null });
  assert.equal(res.pushed, true);
  assertWhole(onMainRaw(r, ED), { n: "c2" });
  assert.equal(onMainRaw(r, "public/weather.json"), stamp("2026-12-20T21:20:00Z"));
});

test("blend.yml 'Commit our forecast' step, run in bash: publishes blend + read-out whole over a newer forecast run, and a refused push is loud", async () => {
  const { parse } = await import("yaml");
  const step = parse(readFileSync(join(ROOT, ".github/workflows/blend.yml"), "utf8")).jobs.blend.steps.find((s) => s.id === "projcommit");
  assert.equal(step.shell, "bash"); assert.equal(step["continue-on-error"], true);
  const run = (r, extraEnv = {}) => {
    installScript(r.run);
    writeFileSync(r.out, "");
    return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd: r.run, env: { ...ENV, GITHUB_OUTPUT: r.out, PUBLISH_RETRY_SLEEP_S: "0", ...extraEnv }, encoding: "utf8" });
  };
  const c = CASES[2]; // the blend run's side of f16b3885: forecast.yml pushed a new sheet + read-out while the blend ran
  const r = setup({ [ED]: fx(c.n, "base"), [FC]: stamp(c.fc.base), [BL]: blend(c.bl.base) });
  otherPushes(r, { [FC]: stamp(c.fc.ours), [ED]: fx(c.n, "ours") }, "forecast weather and read-out");
  const mine = JSON.stringify({ ...JSON.parse(fx(c.n, "origin")), forecastGeneratedAt: c.fc.ours }, null, 1); // written from main's newest sheet
  put(r.run, { [BL]: blend(c.bl.origin), [ED]: mine });
  const ok = run(r);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n");
  assert.equal(onMainRaw(r, ED), mine, "the blend's read-out, whole");
  assert.equal(JSON.parse(onMainRaw(r, FC)).generatedAt, c.fc.ours, "forecast.yml's newer sheet is not overwritten");

  const refused = setup({ [BL]: blend(c.bl.base) });
  writeFileSync(join(refused.remote, "hooks/pre-receive"), "#!/bin/bash\nexit 1\n"); chmodSync(join(refused.remote, "hooks/pre-receive"), 0o755);
  put(refused.run, { [BL]: blend(c.bl.origin) });
  const bad = run(refused);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /::error::push failed after 3 tries — today's blend is NOT live/);
  assert.equal(readFileSync(refused.out, "utf8"), "");
});

/* ------------------------------------------------------------ verifier round, 2026-12-21 */

test("CLI run via a symlink and from a path with spaces: it publishes (never a silent exit 0 that did nothing)", () => {
  for (const how of ["symlink", "spaces"]) {
    const r = setup({ "public/weather.json": stamp("2026-12-21T01:00:00Z") });
    const home = join(r.root, how === "spaces" ? "dir with spaces/and %20 too" : "real");
    installScript(home, join(home, "scripts/ops"));
    let entry = join(home, "scripts/ops/publish-whole-file.js");
    if (how === "symlink") { symlinkSync(entry, join(r.root, "linked.js")); entry = join(r.root, "linked.js"); }
    put(r.run, { "public/weather.json": stamp("2026-12-21T02:00:00Z") });
    writeFileSync(r.out, "");
    const p = spawnSync("node", [entry, "--message", "w", "public/weather.json"], { cwd: r.run, env: { ...ENV, GITHUB_OUTPUT: r.out, PUBLISH_RETRY_SLEEP_S: "0" }, encoding: "utf8" });
    assert.equal(p.status, 0, `${how}: ${p.stdout}${p.stderr}`);
    assert.match(p.stdout, /pushed [0-9a-f]{8} to main/, `${how}: it ran`);
    assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n", how);
    assert.equal(onMainRaw(r, "public/weather.json"), stamp("2026-12-21T02:00:00Z"), how);
  }
});

test("CLI: every run ends in 'no change', a publish, or ::error:: (no silent outcome)", () => {
  const r = setup({ "public/weather.json": stamp("2026-12-21T01:00:00Z") });
  const p = spawnSync("node", [SCRIPT, "--message", "w", "public/weather.json"], { cwd: r.run, env: { ...ENV, PUBLISH_RETRY_SLEEP_S: "0" }, encoding: "utf8" });
  assert.equal(p.status, 0); assert.match(p.stdout, /^no change$/m);
  const outside = mkdtempSync(join(tmpdir(), "pwf-nogit-"));
  const q = spawnSync("node", [SCRIPT, "--message", "w", "x.json"], { cwd: outside, env: ENV, encoding: "utf8" });
  assert.equal(q.status, 1); assert.match(q.stdout, /::error::publish-whole-file crashed, nothing published/);
});

test("already on main (this run's chosen files are exactly what main holds): pushed=true, as the old step, so the redeploys still run", () => {
  const r = setup({ "public/weather.json": stamp("2026-12-21T01:00:00Z") });
  otherPushes(r, { "public/weather.json": stamp("2026-12-21T02:00:00Z") }); // the same bytes this run built
  put(r.run, { "public/weather.json": stamp("2026-12-21T02:00:00Z") });
  writeFileSync(r.out, "");
  const before = git(r.remote, "rev-parse", "main");
  const p = spawnSync("node", [SCRIPT, "--message", "w", "public/weather.json"], { cwd: r.run, env: { ...ENV, GITHUB_OUTPUT: r.out, PUBLISH_RETRY_SLEEP_S: "0" }, encoding: "utf8" });
  assert.equal(p.status, 0, p.stdout);
  assert.equal(git(r.remote, "rev-parse", "main"), before, "no empty commit");
  assert.equal(readFileSync(r.out, "utf8"), "pushed=true\n");
  // and the old step did the same: the rebase drops the already-applied commit, `git push` says up-to-date, pushed=true
  const o = setup({ "public/weather.json": stamp("2026-12-21T01:00:00Z") });
  otherPushes(o, { "public/weather.json": stamp("2026-12-21T02:00:00Z") });
  put(o.run, { "public/weather.json": stamp("2026-12-21T02:00:00Z") });
  assert.equal(oldPublish(o, ["public/weather.json"], "w"), true, "old loop reached `echo pushed=true`");
});

test("editorial-ours, neither copy fits the pair: the copy the app SHOWS (blend stamp = published blend) beats a newer blendGeneratedAt the app would hide", () => {
  const F1 = "2026-12-21T06:08:04.997Z", F0 = "2026-12-20T22:25:01.983Z";
  const pub = { [FC]: stamp(F1), [BL]: blend(["2026-12-21T07:41:00.000Z", "2026-12-21T07:08:00.000Z"]) };
  const e = (fc, bl, o, extra = {}) => JSON.stringify({ generatedAt: "2026-12-21T08:00:00Z", forecastGeneratedAt: fc, snowfall: "tabulator", blendGeneratedAt: bl, overview: o, ...extra });
  const shown = e(F0, "2026-12-21T07:41:00.000Z", "shown");         // older forecast, but the live blend: the app shows it
  const hidden = e(F1, "2026-12-21T08:36:00.000Z", "hidden");       // a blend main does not serve: the app hides it
  const B = JSON.parse(pub[BL]);
  assert.equal(oursReadoutMatches(JSON.parse(shown), B), true); assert.equal(oursReadoutMatches(JSON.parse(hidden), B), false);
  for (const [o, g, want] of [[shown, hidden, "ours"], [hidden, shown, "origin"]]) {
    const c = chooseCopy(ED, o, g, (p) => pub[p]);
    assert.equal(c.pick, want, c.why); assert.match(c.why, /the app shows/);
  }
  // mirrors oursReadoutMatches exactly: stamps equal but no snowfall: "tabulator" = hidden by the app, so it does not count
  const noTag = e(F1, "2026-12-21T07:41:00.000Z", "untagged", { snowfall: undefined });
  assert.equal(chooseCopy(ED, noTag, shown, (p) => pub[p]).pick, "origin");
  // a blend that carries only fetchedAt (blendStamp falls back to it, as the app does)
  const pubF = { [FC]: stamp(F1), [BL]: JSON.stringify({ fetchedAt: "2026-12-21T07:08:00.000Z" }) };
  assert.equal(chooseCopy(ED, e(F0, "2026-12-21T07:08:00.000Z", "a"), e(F0, "2026-12-21T09:00:00.000Z", "b"), (p) => pubF[p]).pick, "ours");
});

test("files over 1 MiB (execFileSync's default buffer) are compared and published", () => {
  const big = (t) => JSON.stringify({ generatedAt: t, pad: "x".repeat(3 * 1024 * 1024) });
  const r = setup({ "public/weather.json": big("2026-12-21T01:00:00Z") });
  otherPushes(r, { "public/weather.json": big("2026-12-21T02:00:00Z") });
  put(r.run, { "public/weather.json": big("2026-12-21T03:00:00Z") });
  const res = publish({ paths: ["public/weather.json"], message: "w", cwd: r.run, sleepS: 0, log: () => {}, output: null, summary: null });
  assert.equal(res.pushed, true);
  assert.equal(JSON.parse(onMainRaw(r, "public/weather.json")).generatedAt, "2026-12-21T03:00:00Z");
});

test("fetch failing on every try says FETCH failed (not 'push failed'), exit 1, no pushed=true", () => {
  const r = setup({ "public/weather.json": stamp("2026-12-21T01:00:00Z") });
  put(r.run, { "public/weather.json": stamp("2026-12-21T02:00:00Z") });
  git(r.run, "remote", "set-url", "origin", join(r.root, "gone.git"));
  writeFileSync(r.out, "");
  const p = spawnSync("node", [SCRIPT, "--message", "w", "--what", " — today's blend is NOT live", "public/weather.json"], { cwd: r.run, env: { ...ENV, GITHUB_OUTPUT: r.out, PUBLISH_RETRY_SLEEP_S: "0" }, encoding: "utf8" });
  assert.equal(p.status, 1);
  assert.match(p.stdout, /::error::fetch of origin\/main failed on all 3 tries, nothing was pushed — today's blend is NOT live/);
  assert.doesNotMatch(p.stdout, /push failed/);
  assert.equal(readFileSync(r.out, "utf8"), "");
});
