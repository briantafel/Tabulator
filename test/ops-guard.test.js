import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { act, buildRevert, codeHash, decide, firstInstall, git, isProtected, judge, keyedChange, loadConfig, matches, prepare, readCommits, revertAndPush, RECORD_STEP } from "../scripts/ops/guard.mjs";
import { GUARD_FILES, checkGuard } from "../scripts/ops/health-check.mjs";

const shipped = loadConfig();
const cfg = { ...shipped, mode: "revert" };   // the logic is tested with reverts on; the shipped mode is checked below
const push = (work, shas) => revertAndPush(work, shas, cfg, { tested: codeHash(work, buildRevert(work, shas, cfg), cfg) });
const BOT = "actions@github.com";
const c = (o) => ({ sha: (o.sha ?? "a").repeat(40).slice(0, 40), subject: "x", message: "x", email: "claude@x", date: "2026-12-27T10:00:00Z", files: [], ...o });
const J = (o, during = () => false) => judge(c(o), cfg, during);
const pass = { headTests: "pass", baseTests: "skipped" }, fail = { headTests: "fail", baseTests: "pass" };

test("a data-only commit is never reverted, whoever made it and whatever the tests say", () => {
  for (const email of [BOT, "claude@x"]) {
    const d = J({ email, files: ["public/forecast.json", "public/blend-forecast.json", "claude/state.md"] });
    assert.equal(d.code, false);
    assert.equal(d.violation, false);
    assert.deepEqual(decide([d], fail).revert, []);
    assert.deepEqual(decide([d], pass), { revert: [], workflowFiles: [], alerts: [], forTests: false });
  }
});

test("every file a workflow commits to main is data, or a named bot's protected file", () => {
  const dir = new URL("../.github/workflows/", import.meta.url);
  const written = new Set();
  for (const f of readdirSync(dir)) {
    const text = readFileSync(new URL(f, dir), "utf8");
    for (const m of text.matchAll(/^\s*(?:if \[[^\n]*then )?git add ((?:(?:public|scripts|src)\/[^\s;]+ ?)+)/gm)) for (const p of m[1].trim().split(/\s+/)) written.add(p);
    if (text.includes("publish-whole-file.js")) for (const m of text.matchAll(/^\s+((?:public\/[\w./-]+\.json ?)+)\s*\\?$/gm)) for (const p of m[1].trim().split(/\s+/)) written.add(p);
  }
  const bots = new Set(cfg.bots.flatMap((b) => b.files));
  assert.ok(written.size > 15, [...written].join(" "));
  // regional-scenes-build.yml commits to the branch it was started on, never main
  for (const p of ["public/regional/*-relief.webp", "public/regional/scenes.json"]) written.delete(p);
  const unsafe = [...written].map((p) => p.replace("*-relief.webp", "x-relief.webp")).filter((p) => !(matches(p, cfg.data) && !isProtected(p, cfg)) && !matches(p, [...bots]));
  assert.deepEqual(unsafe, [], "a bot writes these, and the guard would revert them");
});

test("protected paths need the exact trailer; code outside them does not", () => {
  for (const f of ["scripts/blend/lib.js", "scripts/verify/build.py", "src/lib/rank.js", "public/flags.json", "public/blend.json", ".github/workflows/guard.yml", "scripts/ops/guard-paths.json"]) {
    assert.equal(J({ files: [f] }).violation, true, f);
    assert.equal(J({ files: [f], message: "fix\n\nForecast-Change: approved-by-brian\n" }).violation, false, f);
    assert.equal(J({ files: [f], message: "I did not add Forecast-Change: approved-by-brian here" }).violation, true, f);
  }
  assert.equal(J({ files: ["scripts/archive/nbm.py"] }).violation, false);
  assert.equal(J({ files: ["scripts/archive/nbm.py"] }).code, true);
});

test("a promote or refit bot is accepted only with its identity, subject, files and a run going", () => {
  const good = { email: BOT, subject: "refit: weekly blend candidate", files: ["public/blend-refit.json", "public/refit-report.json"] };
  assert.equal(J(good, (w) => w === "refit-blend.yml").violation, false);
  assert.equal(J(good).violation, true, "no run going");
  assert.equal(J({ ...good, email: "claude@x" }, () => true).violation, true);
  assert.equal(J({ ...good, files: [...good.files, "public/blend.json"] }, () => true).violation, true);
});

test("a merge counts as approved only if every merged commit that touches protected files is", () => {
  const files = ["scripts/blend/lib.js"], yes = { files, message: "Forecast-Change: approved-by-brian" }, no = { files, message: "m" };
  assert.equal(J({ files, merged: [yes, { files: ["a.js"], message: "m" }] }).violation, false);
  assert.equal(J({ files, merged: [yes, no] }).violation, true);
  assert.equal(J({ files, merged: [{ files: ["a.js"], message: "m" }] }).violation, true);
});

test("tests: revert only when base passes; never the guard's own revert; two commits is an alert", () => {
  const code = J({ sha: "1", files: ["src/App.jsx"] });
  assert.deepEqual(decide([code], fail).revert, [code.sha]);
  assert.deepEqual(decide([code], { headTests: "fail", baseTests: "fail" }).revert, [], "already broken: not this push");
  assert.deepEqual(decide([code], { headTests: "fail", baseTests: "skipped" }).revert, []);
  assert.deepEqual(decide([{ ...code, guardRevert: true }], fail).revert, [], "no revert loop");
  assert.deepEqual(decide([code, J({ sha: "9", files: ["a.js"] })], fail).revert, []);
  assert.deepEqual(decide([J({ sha: "2", files: [".github/workflows/x.yml"] })], fail).workflowFiles, [".github/workflows/x.yml"]);
});

/* ---------------- real git */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  const origin = join(root, "origin.git"), work = join(root, "work"), bot = join(root, "bot");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
  const g = (dir, ...a) => git(dir, ["-c", "user.name=t", "-c", "user.email=t@x", ...a]).trim();
  const commit = (dir, files, msg) => {
    for (const [f, v] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), v); }
    g(dir, "add", "-A"); g(dir, "commit", "-q", "-m", msg); g(dir, "push", "-q", "origin", "HEAD:main");
    return g(dir, "rev-parse", "HEAD");
  };
  const base = commit(work, { "scripts/ops/guard.mjs": "g\n", "public/flags.json": "off\n", "public/forecast.json": "1\n", "src/a.js": "good\n", ".github/workflows/w.yml": "v1\n" }, "base");
  execFileSync("git", ["clone", "-q", origin, bot], { stdio: "ignore" });
  const dataCommit = (v) => { g(bot, "pull", "-q", "origin", "main"); return commit(bot, { "public/forecast.json": v }, `forecast: ${v.trim()}`); };
  const read = (f) => { g(bot, "pull", "-q", "origin", "main"); return readFileSync(join(bot, f), "utf8"); };
  const judged = (head) => readCommits(work, base, head, cfg).map((x) => judge(x, cfg, () => true));
  return { work, bot, base, g, commit, dataCommit, read, judged };
}

test("multi-commit push with a data commit racing in: the code is reverted, the data stays, nothing is forced", () => {
  const r = repo();
  r.commit(r.work, { "public/flags.json": "on\n" }, "flip a switch");
  const head = r.commit(r.work, { "src/a.js": "bad\n", ".github/workflows/w.yml": "v2\n" }, "break it");
  r.dataCommit("2\n");   // lands after the pushed head, before the revert
  // two code commits: only the unapproved switch is undone, not whatever the tests are unhappy about
  assert.equal(decide(r.judged(head), fail).revert.length, 1);
  const alone = readCommits(r.work, `${head}^1`, head, cfg).map((x) => judge(x, cfg, () => true));
  const plan = decide(alone, fail);
  assert.deepEqual(plan.revert, [head]);
  assert.deepEqual(plan.workflowFiles, [".github/workflows/w.yml"]);
  const made = push(r.work, plan.revert);
  assert.ok(made);
  assert.equal(r.read("public/flags.json"), "on\n");
  assert.equal(r.read("src/a.js"), "good\n");
  assert.equal(r.read("public/forecast.json"), "2\n", "the data commit is not lost");
  assert.equal(r.read(".github/workflows/w.yml"), "v2\n", "workflow files are left for a person");
  // the next run judges the revert itself: not a violation, so no loop
  const next = readCommits(r.work, head, made, cfg).map((x) => judge(x, cfg, () => true));
  assert.ok(next.every((x) => !x.violation));
  assert.deepEqual(decide(next, fail).revert, []);
});

test("a commit that only pretends to be a guard revert is still a violation", () => {
  const r = repo();
  const head = r.commit(r.work, { "public/flags.json": "sneaky\n" }, `guard: revert\n\nGuard-Revert: ${r.base}`);
  assert.equal(r.judged(head)[0].violation, true);
});

test("merge commits are reverted as one unit", () => {
  const r = repo();
  r.g(r.work, "checkout", "-q", "-b", "side");
  r.g(r.work, "commit", "-q", "--allow-empty", "-m", "empty");
  writeFileSync(join(r.work, "src/a.js"), "bad\n"); r.g(r.work, "commit", "-qam", "side change");
  r.g(r.work, "checkout", "-q", "main");
  r.g(r.work, "merge", "-q", "--no-ff", "side", "-m", "merge side");
  r.g(r.work, "push", "-q", "origin", "HEAD:main");
  const judged = r.judged(r.g(r.work, "rev-parse", "HEAD"));
  assert.equal(judged.length, 1);
  push(r.work, decide(judged, fail).revert);
  assert.equal(r.read("src/a.js"), "good\n");
});

test("a revert conflict leaves main alone and raises the alarm", () => {
  const r = repo();
  const bad = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  r.commit(r.work, { "src/a.js": "built on top\n" }, "later work");
  const posts = [];
  const judged = r.judged(bad);
  const out = act({ cwd: r.work, base: r.base, head: bad, cfg, judged, ...fail, repo: "o/r", runUrl: "u", gh: () => [], run: (a) => posts.push(a.join(" ")), log: () => {} });
  assert.equal(out.bad, true);
  assert.equal(out.reverted, null);
  assert.equal(r.read("src/a.js"), "built on top\n");
  assert.equal(posts.length, 1);
  assert.match(posts[0], /THE REVERT FAILED/);
});

test("after a revert: pages (and the Worker deploy) are started by dispatch, and one issue is opened", () => {
  const posts = [];
  const judged = [J({ sha: "3", files: ["workers/scheduler/index.js"] })];
  act({ cwd: ".", base: "b".repeat(40), head: "3".repeat(40), cfg, judged, ...fail, repo: "o/r", runUrl: "u", gh: () => [], run: (a) => posts.push(a.join(" ")), push: () => "f".repeat(40), log: () => {} });
  assert.ok(posts.some((p) => p.includes("pages.yml/dispatches")));
  assert.ok(posts.some((p) => p.includes("deploy-scheduler.yml/dispatches")));
  assert.equal(posts.filter((p) => p.includes("repos/o/r/issues")).length, 1);
});

test("the workflow records its progress under the name the script and health check look for, and never force pushes", () => {
  const text = readFileSync(new URL("../.github/workflows/guard.yml", import.meta.url), "utf8");
  const y = parse(text);
  assert.ok(y.jobs.act.steps.some((s) => s.name === RECORD_STEP));
  assert.ok(text.includes(`select(.name == "${RECORD_STEP}"`));
  assert.equal(y.jobs.look.permissions.contents, "read", "tested code gets no write token");
  assert.doesNotMatch(readFileSync(new URL("../scripts/ops/guard.mjs", import.meta.url), "utf8"), /--force|push", "-q?f/);
  for (const f of GUARD_FILES) assert.ok(matches(f, cfg.protected), f);
});

test("the guard's Python tests are the ones python-tests.yml runs", () => {
  const sh = readFileSync(new URL("../scripts/ops/guard-tests.sh", import.meta.url), "utf8");
  const yml = readFileSync(new URL("../.github/workflows/python-tests.yml", import.meta.url), "utf8");
  for (const [p] of yml.matchAll(/scripts\/(?:archive|maps|issued)[\w/]*(?:\.py)?/g)) assert.ok(sh.includes(p), p);
});

test("health: a missing, changed or behind guard is red", () => {
  const r = repo();
  const gh = (sha) => ([p]) => (p.includes("/runs?") ? { workflow_runs: [{ id: 1, head_sha: sha }] } : { jobs: [{ steps: [{ name: RECORD_STEP, conclusion: "success" }] }] });
  const check = (sha) => Object.fromEntries(checkGuard({ repo: "o/r", now: Date.now() + 4 * 3600_000, cwd: r.work, gh: gh(sha), cfg }).map((i) => [i.id, i.status]));
  assert.deepEqual(check(r.base), { "guard-present": "red" });
  r.g(r.work, "rm", "-q", "scripts/ops/guard.mjs"); r.g(r.work, "commit", "-qm", "clear"); r.g(r.work, "push", "-q", "origin", "HEAD:main");
  const installed = r.commit(r.work, Object.fromEntries(GUARD_FILES.map((f) => [f, f.endsWith(".json") ? JSON.stringify(cfg) : "v1\n"])), "install");
  assert.deepEqual(check(installed), { "guard-present": "ok", "guard-unchanged": "ok", "guard-current": "ok" });
  assert.equal(check(r.base)["guard-current"], "red", "code on main that no run has checked");
  // a merge whose inner commit carries the trailer is approved
  r.g(r.work, "checkout", "-q", "-b", "side");
  writeFileSync(join(r.work, "scripts/ops/guard-tests.sh"), "v2\n"); r.g(r.work, "commit", "-qam", "approved edit\n\nForecast-Change: approved-by-brian");
  r.g(r.work, "checkout", "-q", "main"); r.g(r.work, "merge", "-q", "--no-ff", "side", "-m", "merge side"); r.g(r.work, "push", "-q", "origin", "HEAD:main");
  assert.equal(check(installed)["guard-unchanged"], "ok");
  const tampered = r.commit(r.work, { ".github/workflows/guard.yml": "off\n" }, "quietly");
  assert.equal(check(tampered)["guard-unchanged"], "red");
});

test("report mode alerts and never reverts; the shipped mode is one of the two", () => {
  assert.ok(["report", "revert"].includes(shipped.mode));
  const posts = [];
  const out = act({ cwd: ".", base: "b".repeat(40), head: "4".repeat(40), cfg: { ...shipped, mode: "report" }, judged: [J({ sha: "4", files: ["public/blend.json"] })], ...pass, repo: "o/r", runUrl: "u", gh: () => [], run: (a) => posts.push(a.join(" ")), push: () => assert.fail("must not push"), log: () => {} });
  assert.equal(out.bad, true);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /Report only/);
});

test("a branch that merged main and was fast-forwarded onto it: main's own work is neither judged nor reverted", () => {
  const r = repo();
  r.g(r.work, "checkout", "-q", "-b", "side");
  writeFileSync(join(r.work, "src/a.js"), "branch work\n"); r.g(r.work, "commit", "-qam", "branch work");
  r.g(r.work, "checkout", "-q", "main");
  r.commit(r.work, { "public/flags.json": "approved on main\n" }, "switch\n\nForecast-Change: approved-by-brian");
  const checked = r.commit(r.work, { "scripts/blend/x.js": "w\n" }, "weights\n\nForecast-Change: approved-by-brian");
  r.g(r.work, "checkout", "-q", "side");
  r.g(r.work, "merge", "-q", "--no-ff", "main", "-m", "merge main into side");
  r.g(r.work, "push", "-q", "origin", "HEAD:main");
  const judged = readCommits(r.work, checked, r.g(r.work, "rev-parse", "HEAD"), cfg).map((x) => judge(x, cfg, () => true));
  assert.equal(judged.length, 1);
  assert.equal(judged[0].unit, true);
  assert.deepEqual(judged[0].files, ["src/a.js"], "only the branch's own change");
  assert.equal(judged[0].violation, false);
  assert.deepEqual(decide(judged, fail).revert, []);
  // the same shape with an unapproved protected change on top is reported, not reverted
  const sneaky = r.commit(r.work, { "public/blend.json": "1\n" }, "quiet weights");
  const two = readCommits(r.work, checked, sneaky, cfg).map((x) => judge(x, cfg, () => true));
  assert.equal(two[0].violation, true);
  assert.deepEqual(decide(two, pass).revert, []);
  assert.equal(decide(two, pass).alerts.length, 1);
});

test("the guard's own revert is never reverted, even when it cannot be confirmed", () => {
  const c1 = J({ sha: "5", files: ["public/blend.json"], email: BOT, message: `guard: revert\n\nGuard-Revert: ${"a".repeat(40)}` });
  assert.equal(c1.guardRevert, false);
  assert.equal(c1.violation, true, "still reported");
  assert.deepEqual(decide([c1], fail).revert, []);
  assert.deepEqual(decide([c1], pass).revert, []);
});

test("first install: a last checked commit without the guard judges nothing", () => {
  const r = repo();
  assert.equal(firstInstall(r.work, r.base), false);
  r.g(r.work, "rm", "-q", "scripts/ops/guard.mjs"); r.g(r.work, "commit", "-qm", "no guard yet");
  assert.equal(firstInstall(r.work, "HEAD"), true);
});

test("a revert is pushed only if exactly its code was tested; data arriving meanwhile does not matter", () => {
  const r = repo();
  const bad = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  const tested = codeHash(r.work, buildRevert(r.work, [bad], cfg), cfg);
  r.dataCommit("7\n");
  assert.throws(() => revertAndPush(r.work, [bad], cfg, {}), /not tested/);
  assert.ok(revertAndPush(r.work, [bad], cfg, { tested }));
  assert.equal(r.read("public/forecast.json"), "7\n");
  assert.equal(r.read("src/a.js"), "good\n");
  // code that landed after the test means the tested tree is no longer what would be pushed
  const bad2 = r.commit(r.bot, { "src/a.js": "bad again\n" }, "break it again");
  r.g(r.work, "fetch", "-q", "origin");
  const t2 = codeHash(r.work, buildRevert(r.work, [bad2], cfg), cfg);
  r.commit(r.bot, { "src/b.js": "new\n" }, "more code");
  assert.throws(() => revertAndPush(r.work, [bad2], cfg, { tested: t2 }), /not tested/);
});

test("flags.json needs the trailer only for forecast-changing keys; diagnostics are exempt; the archive bot is accepted", () => {
  const keys = cfg.keyed["public/flags.json"];
  assert.equal(keyedChange('{"terrainMap":"on","temps":"on"}', '{"terrainMap":"off","temps":"on"}', keys), false);
  for (const k of ["forecast.bands", "temps", "ops.publishGate", "weather.skyOurs", "season.observedDepth", "longRange"]) assert.equal(keyedChange("{}", `{"${k}":"on"}`, keys), true, k);
  assert.equal(keyedChange('{"a":1}', "not json", keys), true);
  const r = repo();
  const flags = (o, msg) => { const sha = r.commit(r.work, { "public/flags.json": JSON.stringify(o) }, msg); return judge(readCommits(r.work, `${sha}^1`, sha, cfg)[0], cfg, () => true); };
  flags({ terrainMap: "on" }, "first\n\nForecast-Change: approved-by-brian");
  assert.equal(flags({ terrainMap: "off" }, "map switch").violation, false);
  assert.equal(flags({ terrainMap: "off", "forecast.bands": "on" }, "bands").violation, true);
  for (const f of ["scripts/model/bias_diag.py", "scripts/model/test_neighbour_shrink.py", "scripts/verify/yesterday.js", "public/terrain3d/switches.json", "scripts/ops/gate-issue.mjs"]) assert.equal(J({ files: [f] }).violation, false, f);
  for (const f of ["src/data/resorts.json", "public/regional/scenes.json", "src/lib/units.js", "scripts/maps/anchor.py", "scripts/ops/publish-whole-file-lib.js", ".github/workflows/promote-temps.yml", ".claude/agents/verifier.md"]) assert.equal(J({ files: [f] }).violation, true, f);
  const arch = { email: BOT, subject: "projections: 2026-12-27T10:14Z", files: ["public/projections.json", "public/calibration.json", "src/data/sf-elevations.json"] };
  assert.equal(J(arch, (w) => w === "archive.yml").violation, false);
  assert.equal(J({ ...arch, email: "claude@x" }, () => true).violation, true);
});

/* ---------------- the second question: do the tests still fail on the newest main with nothing undone? */
// stands in for the test run: fails on whatever is checked out if the code is broken or the data is bad
const checks = (r, seen = []) => () => {
  const at = (f) => readFileSync(join(r.work, f), "utf8");
  seen.push(git(r.work, ["rev-parse", "HEAD"]).trim());
  return at("src/a.js") === "bad\n" || at("public/forecast.json") === "BAD\n" ? 1 : 0;
};
const quiet = () => {};

test("innocent code, then bad data, then good data before the revert is built: the innocent code is NOT undone", () => {
  const r = repo();
  r.commit(r.work, { "src/b.js": "innocent\n" }, "innocent work");
  const head = r.dataCommit("BAD\n");   // the tests fail here, and pass at base
  const judged = readCommits(r.bot, r.base, head, cfg).map((x) => judge(x, cfg, () => true));
  assert.equal(decide(judged, fail).revert.length, 1, "on those two results alone it would be reverted");
  r.dataCommit("3\n");                  // good data arrives
  const made = prepare({ cwd: r.work, judged, ...fail, cfg, runTests: checks(r), log: quiet });
  assert.deepEqual(made, { headTests: "recovered", tested: null });
  const posts = [];
  const out = act({ cwd: r.work, base: r.base, head, cfg, judged, headTests: made.headTests, baseTests: "pass", repo: "o/r", runUrl: "u", gh: () => [], run: (a) => posts.push(a.join(" ")), push: () => assert.fail("must not push"), log: quiet });
  assert.equal(out.reverted, null);
  assert.equal(posts.length, 1, "still loud");
  assert.match(posts[0], /pass on the newest branch with nothing undone/);
  assert.equal(r.read("src/b.js"), "innocent\n");
});

test("bad code: fails on the newest main, passes undone, both asked of the same snapshot, then pushed", () => {
  const r = repo();
  const head = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  r.dataCommit("4\n");
  const judged = r.judged(head), seen = [];
  const run = checks(r, seen);
  // more data lands while the tests run: the revert must still be built on the snapshot that was tested as failing
  const made = prepare({ cwd: r.work, judged, ...fail, cfg, runTests: () => { const rc = run(); if (seen.length === 1) r.dataCommit("5\n"); return rc; }, log: quiet });
  assert.equal(made.headTests, "fail");
  assert.ok(made.tested);
  assert.equal(seen.length, 3, "newest twice (it failed), then the revert");
  assert.equal(git(r.work, ["rev-parse", `${seen[2]}^`]).trim(), seen[0]);
  assert.ok(revertAndPush(r.work, [head], cfg, { tested: made.tested }));
  assert.equal(r.read("src/a.js"), "good\n");
  assert.equal(r.read("public/forecast.json"), "5\n");
});

test("data still bad: the revert does not pass either, so nothing can be pushed", () => {
  const r = repo();
  r.commit(r.work, { "src/b.js": "innocent\n" }, "innocent work");
  const head = r.dataCommit("BAD\n");
  const judged = readCommits(r.bot, r.base, head, cfg).map((x) => judge(x, cfg, () => true));
  const made = prepare({ cwd: r.work, judged, ...fail, cfg, runTests: checks(r), log: quiet });
  assert.deepEqual(made, { headTests: "unexplained", tested: null });
  const posts = [];
  act({ cwd: r.work, base: r.base, head, cfg, judged, headTests: made.headTests, baseTests: "pass", repo: "o/r", runUrl: "u", gh: () => [], run: (a) => posts.push(a.join(" ")), push: () => assert.fail("must not push"), log: quiet });
  assert.match(posts[0], /also with them undone, so they are not the cause/);
  assert.doesNotMatch(posts[0], /REVERT FAILED|passed before them/);
});

test("a flaky test on the newest main reverts nothing; a test run that cannot be set up stops the run", () => {
  const r = repo();
  const head = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  let n = 0;
  assert.equal(prepare({ cwd: r.work, judged: r.judged(head), ...fail, cfg, runTests: () => (n++ ? 0 : 1), log: quiet }).headTests, "recovered");
  assert.throws(() => prepare({ cwd: r.work, judged: r.judged(head), ...fail, cfg, runTests: () => 3, log: quiet }), /could not be set up/);
});

test("report mode asks the question too (so its alert is not wrong) but builds nothing", () => {
  const r = repo();
  const head = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  const seen = [];
  const made = prepare({ cwd: r.work, judged: r.judged(head), ...fail, cfg: { ...cfg, mode: "report" }, runTests: checks(r, seen), log: quiet });
  assert.deepEqual(made, { headTests: "fail", tested: null });
  assert.equal(seen.length, 2);
});

test("an unapproved protected change is still undone when the tests have recovered", () => {
  const c1 = J({ sha: "6", files: ["public/blend.json"] }), c2 = J({ sha: "7", files: ["src/a.js"] });
  assert.deepEqual(decide([c1, c2], { headTests: "recovered", baseTests: "pass" }).revert, [c1.sha]);
});

test("away from main (a rehearsal): own label, nobody assigned, no deploy started", () => {
  const posts = [], asked = [];
  act({ cwd: ".", base: "b".repeat(40), head: "8".repeat(40), cfg, judged: [J({ sha: "8", files: ["workers/scheduler/index.js"] })], ...fail, branch: "tmp/x", repo: "o/r", runUrl: "u", gh: (a) => (asked.push(a[0]), []), run: (a) => posts.push(a.join(" ")), push: () => "f".repeat(40), log: quiet });
  assert.equal(posts.length, 1, "only the issue");
  assert.match(posts[0], /labels\[\]=guard-rehearsal/);
  assert.doesNotMatch(posts[0], /assignees|dispatches/);
  assert.ok(asked[0].includes("labels=guard-rehearsal"));
});

test("what protected code imports is protected too; the two collectors stay open; no bot writes any of them", () => {
  const added = ["scripts/archive/common.js", "scripts/archive/dynamical_ens.py", "scripts/archive/ensembles.js", "src/lib/store.js", "scripts/maps/terrain_pilot.py", "scripts/ops/watchdog-issue.js", "workers/scheduler/index.js"];
  for (const f of added) {
    assert.ok(isProtected(f, shipped), f);
    assert.equal(matches(f, shipped.data), false, f);
    assert.ok(!shipped.bots.some((b) => matches(f, b.files)), f);
  }
  for (const f of ["scripts/parse.js", "scripts/scrape.js"]) assert.equal(isProtected(f, shipped), false, f);
});

test("guard.yml pastes nothing into a shell, and pushed code never runs where the starting point is chosen", () => {
  const y = parse(readFileSync(new URL("../.github/workflows/guard.yml", import.meta.url), "utf8"));
  for (const [name, job] of Object.entries(y.jobs)) for (const s of job.steps) if (s.run) assert.ok(!s.run.includes("${{"), `${name}: ${s.name}`);
  assert.ok(y.jobs.find.steps.every((s) => !s.uses), "no checkout in find");
  assert.equal(y.jobs.act.steps.find((s) => s.id === "act").env.BASE, "${{ needs.find.outputs.base }}");
  const sh = readFileSync(new URL("../scripts/ops/guard-tests.sh", import.meta.url), "utf8");
  assert.ok(sh.indexOf("unset GH_TOKEN") < sh.indexOf("npm ci"), "install scripts are pushed code too");
});

/* Found by the rehearsal on real Actions: GitHub runs a step with `bash -e`, so the first failing test ended the step. */
function testStep(codes) {
  const y = parse(readFileSync(new URL("../.github/workflows/guard.yml", import.meta.url), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "guard-step-"));
  mkdirSync(join(dir, "guard")); mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "codes"), codes.join("\n") + "\n");
  writeFileSync(join(dir, "guard", "guard-tests.sh"), `c=$(head -1 "${dir}/codes"); sed -i 1d "${dir}/codes"; exit "$c"\n`);
  writeFileSync(join(dir, "bin", "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(dir, "out"), "");
  const r = spawnSync("bash", ["-e", "-c", y.jobs.look.steps.find((s) => s.id === "test").run], { cwd: dir, encoding: "utf8",
    env: { PATH: `${dir}/bin:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "out"), NEEDS: "true", BASE: "b" } });
  return { status: r.status, out: readFileSync(join(dir, "out"), "utf8").trim().split("\n").join(" ") };
}
test("the test step survives failing tests under GitHub's bash -e and records what happened", () => {
  assert.deepEqual(testStep([0]), { status: 0, out: "head_tests=pass base_tests=skipped" });
  assert.deepEqual(testStep([1, 0]), { status: 0, out: "head_tests=pass base_tests=skipped" });
  assert.deepEqual(testStep([1, 1, 0]), { status: 0, out: "head_tests=fail base_tests=pass" });
  assert.deepEqual(testStep([1, 1, 1]), { status: 0, out: "head_tests=fail base_tests=fail" });
  assert.equal(testStep([3]).status, 1);
  assert.equal(testStep([1, 1, 3]).status, 1);
});

/* Verifier, 2026-12-27: one bad commit must not take innocent or approved work with it. */
test("approved, innocent and bad commits together: nothing is undone for the tests, all three are listed", () => {
  const r = repo();
  const a = r.commit(r.work, { "public/blend.json": "1\n" }, "approved weights\n\nForecast-Change: approved-by-brian");
  const b = r.commit(r.work, { "src/b.js": "innocent\n" }, "innocent work");
  const head = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  const plan = decide(r.judged(head), fail);
  assert.deepEqual(plan.revert, []);
  for (const sha of [a, b, head]) assert.ok(plan.alerts[0].includes(sha.slice(0, 8)), plan.alerts[0]);
  assert.equal(prepare({ cwd: r.work, judged: r.judged(head), ...fail, cfg, runTests: () => assert.fail("nothing to undo, nothing to test"), log: quiet }).tested, null);
});

test("a merge of several code commits is not undone for the tests", () => {
  const r = repo();
  r.g(r.work, "checkout", "-q", "-b", "side");
  for (const [f, v] of [["src/b.js", "innocent\n"], ["src/a.js", "bad\n"]]) { writeFileSync(join(r.work, f), v); r.g(r.work, "add", "-A"); r.g(r.work, "commit", "-qm", f); }
  r.g(r.work, "checkout", "-q", "main");
  r.g(r.work, "merge", "-q", "--no-ff", "side", "-m", "merge side");
  r.g(r.work, "push", "-q", "origin", "HEAD:main");
  const plan = decide(r.judged(r.g(r.work, "rev-parse", "HEAD")), fail);
  assert.deepEqual(plan.revert, []);
  assert.match(plan.alerts[0], /merge of 2 code commits/);
});

test("a re-run model promotion (outside its run's window) is reported, never reverted", () => {
  const promo = { email: BOT, subject: "models: promote judged temperature / SLR", files: ["public/temp-model.json"] };
  const rerun = J({ sha: "a", ...promo }, () => false);
  assert.equal(rerun.violation, true);
  for (const results of [pass, fail]) {
    const plan = decide([rerun], results);
    assert.deepEqual(plan.revert, []);
    assert.match(plan.alerts.join(" "), /not reverted automatically/);
  }
});

test("an accepted promotion beside one code commit makes two suspects: nothing is undone for the tests", () => {
  const promo = J({ sha: "b", email: BOT, subject: "models: promote judged temperature / SLR", files: ["public/temp-model.json"] }, () => true);
  assert.equal(promo.violation, false);
  assert.deepEqual(decide([promo, J({ sha: "c", files: ["src/App.jsx"] })], fail).revert, []);
  assert.deepEqual(decide([promo], fail).revert, []);
});

test("code landing while the tests run: the single commit is no longer the only one, so nothing is undone", () => {
  const r = repo();
  const head = r.commit(r.work, { "src/a.js": "bad\n" }, "break it");
  const judged = r.judged(head);
  r.commit(r.work, { "src/b.js": "more\n" }, "more code");
  assert.deepEqual(prepare({ cwd: r.work, judged, ...fail, cfg, runTests: () => 1, log: quiet }), { headTests: "superseded", tested: null });
  assert.deepEqual(decide(judged, { headTests: "superseded", baseTests: "pass" }).revert, []);
});

/* Verifier, 2026-12-27: an unapproved protected change inside a merge must not take the rest of the merge with it. */
function mergeOf(r, commits) {
  r.g(r.work, "checkout", "-q", "-b", "side");
  const shas = commits.map(([f, v, msg]) => { mkdirSync(dirname(join(r.work, f)), { recursive: true }); writeFileSync(join(r.work, f), v); r.g(r.work, "add", "-A"); r.g(r.work, "commit", "-qm", msg); return r.g(r.work, "rev-parse", "HEAD"); });
  r.g(r.work, "checkout", "-q", "main");
  r.g(r.work, "merge", "-q", "--no-ff", "side", "-m", "merge side");
  r.g(r.work, "push", "-q", "origin", "HEAD:main");
  return { shas, head: r.g(r.work, "rev-parse", "HEAD") };
}
const onlyReported = (r, head, named, notNamed) => {
  for (const results of [pass, fail]) {
    const plan = decide(r.judged(head), results);
    assert.deepEqual(plan.revert, []);
    const about = plan.alerts[0].split("Without the trailer:")[1];
    assert.match(plan.alerts[0], /not reverted automatically/);
    for (const sha of named) assert.ok(about.includes(sha.slice(0, 8)), plan.alerts[0]);
    for (const sha of notNamed) assert.ok(!about.includes(sha.slice(0, 8)), plan.alerts[0]);
  }
};
const OK = "\n\nForecast-Change: approved-by-brian";

test("approved, innocent and unapproved work in one merge: nothing is undone, only the unapproved commit is named", () => {
  const r = repo();
  const { shas: [a, b, c], head } = mergeOf(r, [["public/blend.json", "1\n", "approved weights" + OK], ["src/b.js", "innocent\n", "innocent work"], ["scripts/blend/x.js", "quiet\n", "quiet change"]]);
  onlyReported(r, head, [c], [a, b]);
});

test("an approved change and its lint fix without the trailer, merged together: the approved change stays", () => {
  const r = repo();
  const { shas: [a, b], head } = mergeOf(r, [["scripts/blend/x.js", "const w = 1\n", "approved weights" + OK], ["scripts/blend/x.js", "const w = 1;\n", "lint fix"]]);
  onlyReported(r, head, [b], [a]);
});

test("a single unapproved protected commit is still undone, merged or not", () => {
  const r = repo();
  const { head } = mergeOf(r, [["scripts/blend/x.js", "quiet\n", "quiet change"]]);
  assert.deepEqual(decide(r.judged(head), pass).revert, [head]);
  assert.deepEqual(decide([J({ sha: "d", files: ["public/blend.json"] })], pass).revert, ["d"]);
});
