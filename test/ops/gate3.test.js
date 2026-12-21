/* gate-3: the defects a second independent verifier found in gate-2 (2026-12-21), D1-D6, the mis-wiring check, and the mutation
 * gaps it named. Each defect test FAILS on gate-2 and passes here:
 *
 *   GATE_ROOT=/path/to/a/gate-2/checkout node --test test/ops/gate3.test.js     (run against the old code: the defect tests fail)
 *   node --test test/ops/gate3.test.js                                          (this checkout: they pass)
 *
 * Tests marked "mutation" guard code that gate-2 already had right but that no test pinned (the verifier's surviving mutations:
 * live age Math.max for Math.min, sync_local disabled, the live commit time never passed, the dependency drop disabled). They pass
 * on gate-2 too; they exist to fail when that code is broken (shown in the gate-3 report with scripts in the verifier's style).
 * Everything runs against local bare git repos: no network, no GitHub. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.env.GATE_ROOT ? process.env.GATE_ROOT.replace(/\/?$/, "/") : new URL("../../", import.meta.url).pathname;
const G = await import(ROOT + "scripts/ops/publish-gate.mjs");
const SCRIPT = ROOT + "scripts/ops/gated-commit.sh";
const CONFIG = JSON.parse(readFileSync(ROOT + "scripts/ops/publish-gate.json", "utf8"));
const H = 3600_000;
const NOW = Date.parse("2026-12-21T06:00:00Z");
const at = (h) => new Date(NOW - h * H).toISOString();
const ago = (h) => new Date(Date.now() - h * H).toISOString();

const ids = (n) => Array.from({ length: n }, (_, i) => `r${i}`);
const cfgOf = (name, patch = {}) => ({ ...G.artifactConfig(CONFIG, name), ...patch });
const X = (cfg, doc, bytes = 100_000) => G.extract(cfg.kind, doc, { inner: cfg.inner, bytes, now: NOW });
const fcDoc = ({ n = 65, gen = at(0), d = 6, list = null } = {}) => ({ generatedAt: gen, resorts: (list ?? ids(n)).map((id) => ({ id, days: Array.from({ length: d }, () => ({})) })) });
const mapDoc = ({ n = 65, gen = at(0) } = {}) => ({ generatedAt: gen, resorts: Object.fromEntries(ids(n).map((i) => [i, {}])) });
const cmp = (name, live, cand, o = {}) => { const cfg = cfgOf(name, o.patch); return G.compare(cfg, live === null ? null : X(cfg, live), X(cfg, cand), { now: NOW, expectedIds: ids(65), ...o }); };
const holds = (r) => r.reasons.filter((x) => x.verdict === "hold").map((x) => `${x.check} (${x.detail})`);

/* ---------------------------------------------------------------- git world (local bare origin, file:// so --depth works) */
const GENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const cleanEnv = () => { const e = { ...process.env, ...GENV }; for (const k of Object.keys(e)) if ((k.startsWith("GIT_") && !(k in GENV)) || k.startsWith("GITHUB_") || k === "RUNNER_TEMP") delete e[k]; return e; };
const sh = (cmd, args, cwd, env = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), ...env } });
const git = (cwd, ...a) => { const r = sh("git", a, cwd); assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`); return r.stdout; };
const gitAt = (cwd, date, ...a) => { const r = sh("git", a, cwd, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const fcText = (gen, { n = 10 } = {}) => JSON.stringify({ generatedAt: gen, resorts: ids(n).map((id) => ({ id, days: [1, 2, 3, 4, 5, 6].map((d) => ({ d, snow: d })) })) }, null, 2) + "\n";
const mapText = (gen, n = 10) => JSON.stringify(mapDoc({ n, gen }), null, 2) + "\n";
const ED = (gen, fcGen) => JSON.stringify({ generatedAt: gen, forecastGeneratedAt: fcGen, overview: "x" });
const T0 = ago(15), T1 = ago(6), T2 = ago(0.5);

function world({ flags = { "ops.publishGate": "on" }, mode = "enforce", seed = {}, n = 10, seedDate = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gate3-"));
  const cfg = join(root, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ ...CONFIG, artifacts: Object.fromEntries(Object.entries(CONFIG.artifacts).map(([k, v]) => [k, { ...v, mode }])) }));
  const resorts = join(root, "resorts.json"); writeFileSync(resorts, JSON.stringify({ resorts: ids(n).map((id) => ({ id })) }));
  const origin = join(root, "origin.git"), url = `file://${origin}`;
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const clone = (name, ...opt) => { git(root, "clone", "-q", ...opt, url, name); git(join(root, name), "config", "user.name", "t"); git(join(root, name), "config", "user.email", "t@t"); return join(root, name); };
  const put = (dir, files) => { for (const [p, t] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), t); } };
  const s = clone("seed");
  put(s, { "public/flags.json": JSON.stringify(flags), ...seed });
  git(s, "add", "-A");
  if (seedDate) gitAt(s, seedDate, "commit", "-q", "-m", "seed"); else git(s, "commit", "-q", "-m", "seed");
  git(s, "push", "-q", "origin", "HEAD:main");
  const other = clone("other");
  const reports = join(root, "reports"), summary = join(root, "summary.md"), out = join(root, "gh_output");
  const env = { GATE_CONFIG: cfg, GATE_RESORTS: resorts, GATE_REPORT_DIR: reports, GATE_PUSH_SLEEP: "0", GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: out };
  const w = {
    root, origin, other, reports, summary, cfg, env, url, work: null,
    checkout: (...opt) => { w.work = clone("work", ...opt); return w.work; },
    write: (files) => put(w.work, files),
    run: (args, extra = {}) => { writeFileSync(summary, ""); writeFileSync(out, ""); const r = sh("bash", [SCRIPT, ...args], w.work, { ...env, ...extra }); r.log = r.stdout + r.stderr; return r; },
    outputs: () => Object.fromEntries(readFileSync(out, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])),
    file: (p) => git(root, "--git-dir", origin, "show", `main:${p}`),
    head: () => git(root, "--git-dir", origin, "rev-parse", "main").trim(),
    log: () => git(root, "--git-dir", origin, "log", "--format=%s", "main").trim().split("\n"),
    pushOther: (files, msg = "other run", date = null) => {
      git(other, "pull", "-q", "origin", "main"); put(other, files); git(other, "add", "-A");
      if (date) gitAt(other, date, "commit", "-q", "-m", msg); else git(other, "commit", "-q", "-m", msg);
      git(other, "push", "-q", "origin", "HEAD:main");
    },
  };
  return w;
}
const report = (w, name) => JSON.parse(readFileSync(join(w.reports, `${name}.json`), "utf8"));

/* ================================================================ D1: coverage holds are bounded */

test("D1: a candidate with the SAME coverage as live and fresher is published (gate-2 held 58 of 65 after a live 58 of 65)", () => {
  const r = cmp("forecast", fcDoc({ n: 58, gen: at(3) }), fcDoc({ n: 58 }));
  assert.notEqual(r.decision, "hold", JSON.stringify(holds(r)));
  assert.ok(r.reasons.some((x) => x.check === "expected resorts" && x.verdict === "warn"), "short of the app's list: a warning");
});

test("D1: live 40 of 65 and 30 h old, fresh candidate 45 of 65: published (gate-2: a FATAL hold, below 0.8 x the app's list)", () => {
  const r = cmp("forecast", fcDoc({ n: 40, gen: at(30) }), fcDoc({ n: 45 }), { liveCommittedAt: NOW - 30 * H });
  assert.notEqual(r.decision, "hold", JSON.stringify(holds(r)));
});

test("D1: never held at or above live EVEN when a bigger file was published recently (live 40 after a 65 in the window; fresh 45)", () => {
  const cfg = cfgOf("forecast");
  const recent = [X(cfg, fcDoc({ n: 40, gen: at(6) })), X(cfg, fcDoc({ n: 65, gen: at(20) }))];
  const r = cmp("forecast", fcDoc({ n: 40, gen: at(6) }), fcDoc({ n: 45 }), { recent, liveCommittedAt: NOW - 6 * H });
  assert.notEqual(r.decision, "hold", JSON.stringify(holds(r)));
  assert.ok(r.reasons.some((x) => x.check === "recently published resorts" && x.verdict === "warn"), "still short of the recent 65: a warning");
  assert.equal(cmp("forecast", fcDoc({ n: 40, gen: at(6) }), fcDoc({ n: 38 }), { recent, liveCommittedAt: NOW - 6 * H }).decision, "hold", "control: below live, the recent 65 is the baseline");
});

test("D1: 20 resorts added to resorts.json that Snow-Forecast does not cover do not freeze forecast.json (65 of 85 is a warning)", () => {
  const r = cmp("forecast", fcDoc({ n: 65, gen: at(9) }), fcDoc({ n: 65 }), { expectedIds: ids(85) });
  assert.equal(r.decision, "warn", JSON.stringify(holds(r)));
  for (const h of [30, 300]) assert.notEqual(cmp("forecast", fcDoc({ n: 65, gen: at(h) }), fcDoc({ n: 65 }), { expectedIds: ids(85), liveCommittedAt: NOW - h * H }).decision, "hold");
});

test("D1: below live, the producer minimum is measured against LIVE (not the app's list): 44 after a live 50 of 85 is a normal coverage case", () => {
  const r = cmp("forecast", fcDoc({ n: 50, gen: at(9) }), fcDoc({ n: 44 }), { expectedIds: ids(85) });
  assert.ok(!r.reasons.some((x) => x.class === "fatal"), JSON.stringify(holds(r)));
  assert.equal(r.decision, "hold", "44 < 0.9 x 50: an ordinary (liftable) coverage hold");
  const late = cmp("forecast", fcDoc({ n: 50, gen: at(20) }), fcDoc({ n: 44 }), { expectedIds: ids(85), liveCommittedAt: NOW - 20 * H });
  assert.equal(late.staleOverride, true, "and it lifts once live is stale");
});

test("D1: the ratchet guard is the most resorts published in the history window, not the app's list", () => {
  const cfg = cfgOf("forecast");
  const recent = [X(cfg, fcDoc({ n: 59, gen: at(9) })), X(cfg, fcDoc({ n: 65, gen: at(18) }))];
  assert.equal(cmp("forecast", fcDoc({ n: 59, gen: at(9) }), fcDoc({ n: 54 }), { recent, expectedIds: null }).decision, "hold");
  assert.notEqual(cmp("forecast", fcDoc({ n: 59, gen: at(9) }), fcDoc({ n: 54 }), { recent: [recent[0]], expectedIds: null }).decision, "hold", "65 left the window: live is the baseline");
});

test("D1 (script): the coverage baseline comes from origin's history; 54 after published 65 and 59 is held and the report says why", () => {
  const w = world({ n: 65, seed: { "public/forecast.json": fcText(ago(20), { n: 65 }) } });
  w.pushOther({ "public/forecast.json": fcText(ago(9), { n: 59 }) }, "59");
  w.checkout();
  w.write({ "public/forecast.json": fcText(ago(0.5), { n: 54 }) });
  const r = w.run(["-m", "54", "forecast=public/forecast.json"]);
  assert.equal(r.status, 4, r.log);
  const rep = report(w, "forecast");
  assert.equal(rep.history.versions, 2, "both published versions were read from git");
  assert.match(rep.reasons.find((x) => x.check === "resort coverage").detail, /most in the last 48 h 65/);
});

/* ================================================================ D2: outputs and exit codes */

test("D2: a push writes pushed=true, commit, status=pushed, exit_code=0, red=false and empty lists to $GITHUB_OUTPUT", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } }); w.checkout();
  w.write({ "public/forecast.json": fcText(T2) });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 0, r.log);
  const o = w.outputs();
  assert.deepEqual({ ...o, commit: o.commit.length }, { status: "pushed", exit_code: "0", pushed: "true", commit: 40, red: "false", held: "", would_hold: "", kept_newer: "", overwrote: "" });
  assert.equal(o.commit, w.head());
});

test("D2: held-all exits 4 with held=<artifact>, pushed=false; nothing-to-push exits 3; --defer-exit makes both 0 with the same outputs", () => {
  const w = world({ seed: { "public/temps.json": mapText(T0) } }); w.checkout();
  w.write({ "public/temps.json": mapText(T2, 4) });
  const held = w.run(["-m", "partial", "temps=public/temps.json"]);
  assert.equal(held.status, 4, held.log);
  assert.equal(w.outputs().held, "temps"); assert.equal(w.outputs().pushed, "false"); assert.equal(w.outputs().status, "held");
  w.write({ "public/temps.json": mapText(T2, 4) });
  const deferred = w.run(["--defer-exit", "-m", "partial", "temps=public/temps.json"]);
  assert.equal(deferred.status, 0, deferred.log);
  assert.equal(w.outputs().exit_code, "4");
  const nothing = w.run(["-m", "same", "temps=public/temps.json"]); // the held run put the live copy back: nothing changed
  assert.equal(nothing.status, 3, nothing.log);
  assert.equal(w.outputs().status, "nothing");
});

test("D2: a gate error exits 2 with red=true AND pushed=true when the fail-open file went out; --defer-exit exits 0, red still true", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } }); w.checkout();
  w.write({ "public/forecast.json": fcText(T2) });
  const r = w.run(["-m", "fc", "forcast=public/forecast.json"]);
  assert.equal(r.status, 2, r.log);
  assert.deepEqual([w.outputs().status, w.outputs().red, w.outputs().pushed], ["gate-error", "true", "true"]);
  const w2 = world({ seed: { "public/forecast.json": fcText(T0) } }); w2.checkout();
  w2.write({ "public/forecast.json": fcText(T2) });
  const d = w2.run(["--defer-exit", "-m", "fc", "forcast=public/forecast.json"]);
  assert.equal(d.status, 0, d.log);
  assert.deepEqual([w2.outputs().status, w2.outputs().red, w2.outputs().exit_code], ["gate-error", "true", "2"]);
});

test("D2: a push that fails 3 times exits 1 even with --defer-exit, and still writes status=failed, pushed=false", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } }); w.checkout();
  w.write({ "public/forecast.json": fcText(T2) });
  writeFileSync(join(w.work, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = w.run(["--defer-exit", "-m", "x", "forecast=public/forecast.json"]);
  assert.equal(r.status, 1, r.log);
  assert.deepEqual([w.outputs().status, w.outputs().pushed, w.outputs().red], ["failed", "false", "false"]);
});

test("D2: kept_newer names the artifact when origin already had a newer copy, and would_hold names a dry-run hold", () => {
  const w = world({ mode: "dry", seed: { "public/forecast.json": fcText(T0), "public/temps.json": mapText(T0) } }); w.checkout();
  w.pushOther({ "public/forecast.json": fcText(T2) }, "newer");
  w.write({ "public/forecast.json": fcText(T1), "public/temps.json": mapText(T2, 4) });
  const r = w.run(["-m", "x", "forecast=public/forecast.json", "temps=public/temps.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.outputs().kept_newer, "forecast");
  assert.equal(w.outputs().would_hold.split(",").sort().join(), "forecast,temps");
});

/* ================================================================ D3: live age in a shallow checkout */

for (const depth of ["full", "depth-1"]) {
  test(`D3 (${depth} clone, verifier N8b): live stamped 5 days AHEAD, last committed 30 h ago, 20 commits since: a fresh 8 of 10 lifts`, () => {
    const fut = new Date(Date.now() + 5 * 86400e3).toISOString();
    const w = world({ seed: { "public/forecast.json": fcText(fut) }, seedDate: new Date(Date.now() - 30 * H).toISOString() });
    for (let i = 0; i < 20; i++) w.pushOther({ "public/noise.txt": `${i}\n` }, `noise ${i}`);
    w.checkout(...(depth === "full" ? [] : ["--depth", "1"]));
    if (depth !== "full") assert.equal(git(w.work, "rev-parse", "--is-shallow-repository").trim(), "true");
    w.write({ "public/forecast.json": fcText(T2, { n: 8 }) });
    const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
    assert.equal(r.status, 0, r.log);
    const rep = report(w, "forecast");
    assert.ok(Math.abs(Date.parse(rep.liveCommittedAt) - (Date.now() - 30 * H)) < 5 * 60e3, `liveCommittedAt ${rep.liveCommittedAt} is the real commit, not the shallow boundary`);
    assert.equal(rep.staleOverride, true);
    assert.equal(w.file("public/forecast.json"), fcText(T2, { n: 8 }));
    if (depth !== "full") assert.equal(rep.history.exact, true, "the history was deepened to the real commit");
  });
}

test("D3: depth-1, live committed 3 h ago behind 20 newer commits: NOT mistaken for stale or for 'just now' (a held file stays held)", () => {
  const w = world({ seed: { "public/forecast.json": fcText(ago(3)) } });
  w.pushOther({ "public/forecast.json": fcText(ago(3)) + " " }, "same stamp, recommitted", new Date(Date.now() - 3 * H).toISOString());
  for (let i = 0; i < 20; i++) w.pushOther({ "public/noise.txt": `${i}\n` }, `noise ${i}`);
  w.checkout("--depth", "1");
  w.write({ "public/forecast.json": fcText(T2, { n: 8 }) });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 4, r.log);
  const rep = report(w, "forecast");
  assert.ok(Math.abs(Date.parse(rep.liveCommittedAt) - (Date.now() - 3 * H)) < 5 * 60e3, rep.liveCommittedAt);
});

test("D3: a shallow history that cannot be deepened is LOUD: the report names the problem and the run is red (exit 2)", () => {
  const boundary = "b".repeat(40);
  const fake = (args) => {
    if (args[0] === "rev-parse" && args[1] === "--is-shallow-repository") return { status: 0, stdout: "true\n" };
    if (args[0] === "rev-parse" && args[1] === "--git-path") { const f = join(mkdtempSync(join(tmpdir(), "sh-")), "shallow"); writeFileSync(f, boundary + "\n"); return { status: 0, stdout: f + "\n" }; }
    if (args[0] === "log") return { status: 0, stdout: `${boundary} ${new Date(Date.now() - 600e3).toISOString()}\n` };
    if (args[0] === "fetch") return { status: 128, stdout: "" };
    return { status: 0, stdout: "{}" };
  };
  const h = G.gitHistory({ ref: "origin/main", path: "public/forecast.json", remote: "origin", branch: "main", git: fake });
  assert.equal(h.lastCommitAt, null, "the boundary is not passed off as the commit time");
  assert.match(h.problem, /shallow checkout/);
  assert.equal(h.deepened.length, 3);
  const v = G.verdict({ report: { artifact: "forecast", decision: "publish", historyProblem: h.problem }, exitCode: 0, failMode: "open", mode: "enforce" });
  assert.deepEqual([v.action, v.red], ["publish", true]);
});

/* ================================================================ D4: editorial always checked against the published forecast */

test("D4: editorial named ALONE (forecast.yml's late commit), origin's forecast is a different run: HELD (gate-2 skipped the check)", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T1), "public/editorial.json": ED(T1, T1) } }); w.checkout();
  w.write({ "public/editorial.json": ED(T2, T0) });
  const r = w.run(["-m", "late", "editorial=public/editorial.json"]);
  assert.equal(w.file("public/editorial.json"), ED(T1, T1), "gate-2 published an editorial for a forecast that is not live");
  assert.equal(r.status, 4, r.log);
  assert.ok(report(w, "editorial").reasons.some((x) => x.check === "forecastGeneratedAt matches published" && x.verdict === "hold"));
});

test("D4 (control): editorial named alone and matching origin's forecast is published", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T1), "public/editorial.json": ED(T0, T0) } }); w.checkout();
  w.write({ "public/editorial.json": ED(T2, T1) });
  assert.equal(w.run(["-m", "late", "editorial=public/editorial.json"]).status, 0);
  assert.equal(w.file("public/editorial.json"), ED(T2, T1));
});

test("D4: editorial named alone; a newer forecast lands on origin before our push: the editorial is re-gated and HELD", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T1), "public/editorial.json": ED(T0, T0) } }); w.checkout();
  w.write({ "public/editorial.json": ED(T2, T1) });
  const hook = join(w.work, ".git/hooks/pre-push"), mark = join(w.root, "raced");
  writeFileSync(join(w.other, "fc.json"), fcText(T2));
  writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${mark}" ]; then touch "${mark}"; cd "${w.other}" && env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE sh -c 'git pull -q origin main && cp fc.json public/forecast.json && git add public/forecast.json && git commit -q -m newer && git push -q origin HEAD:main' || exit 1; fi\nexit 0\n`, { mode: 0o755 });
  const r = w.run(["-m", "late", "editorial=public/editorial.json"]);
  assert.equal(r.status, 4, r.log);
  assert.equal(w.file("public/editorial.json"), ED(T0, T0));
  assert.match(r.log, /HELD editorial on re-check/);
});

/* ================================================================ D5: a future candidate is not fresh */

test("D5: a candidate stamped 30 h in the FUTURE never counts as fresh, however stale live is", () => {
  const r = cmp("forecast", fcDoc({ gen: at(40) }), fcDoc({ gen: at(-30) }), { liveCommittedAt: NOW - 40 * H });
  assert.equal(r.decision, "hold", "gate-2 lifted it: (now - future) is negative, which was < staleAfterH");
  assert.equal(r.staleOverride, false);
  // the same with a schema hold (a removed blend model): only a candidate that is really fresh (age >= 0) lifts it
  const runs = { ecmwf_ifs025: at(12), gfs: at(12) }, blend = (gen, mr) => ({ ...mapDoc({ gen }), modelRuns: mr });
  const live = blend(at(13), { ...runs, gem: at(18) });
  assert.equal(cmp("blend-forecast", live, blend(at(-30), runs), { liveCommittedAt: NOW - 13 * H }).decision, "hold");
  assert.equal(cmp("blend-forecast", live, blend(at(0), runs), { liveCommittedAt: NOW - 13 * H }).staleOverride, true, "control: stamped now, it lifts");
});

/* ================================================================ D6: keep-newer in every mode, loud overwrites */

test("D6 (verifier N2c): switch OFF, projections named, another producer pushed a NEWER file: origin keeps it", () => {
  const w = world({ flags: {}, seed: { "public/projections.json": mapText(ago(15)) } }); w.checkout();
  w.pushOther({ "public/projections.json": mapText(T2) }, "ensembles-om");
  w.write({ "public/projections.json": mapText(T1) });
  const r = w.run(["-m", "archive", "projections=public/projections.json"]);
  assert.equal(w.file("public/projections.json"), mapText(T2), "gate-2: the older build replaced the newer one");
  assert.equal(r.status, 3, r.log);
  assert.equal(w.outputs().kept_newer, "projections");
});

test("D6: switch OFF, an unnamed file that changed on origin since our checkout is overwritten LOUDLY (warning + overwrote output)", () => {
  const w = world({ flags: {}, seed: { "public/calibration.json": "{\"a\":1}" } }); w.checkout();
  w.pushOther({ "public/calibration.json": "{\"a\":2}" }, "other writer");
  w.write({ "public/calibration.json": "{\"a\":3}" });
  const r = w.run(["-m", "x", "public/calibration.json"]);
  assert.equal(r.status, 0, r.log);
  assert.match(r.log, /::warning::OVERWRITING public\/calibration\.json on main: it changed there since this run's checkout/);
  assert.equal(w.outputs().overwrote, "public/calibration.json");
  assert.match(readFileSync(w.summary, "utf8"), /Replaced on origin.*public\/calibration\.json/);
});

test("D6: a named file that is NEWER than origin's changed copy is published, and the overwrite is still reported", () => {
  const w = world({ flags: {}, seed: { "public/projections.json": mapText(ago(15)) } }); w.checkout();
  w.pushOther({ "public/projections.json": mapText(T1) }, "ensembles-om");
  w.write({ "public/projections.json": mapText(T2) });
  const r = w.run(["-m", "ours newer", "projections=public/projections.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.file("public/projections.json"), mapText(T2));
  assert.match(r.log, /OVERWRITING public\/projections\.json.*ours is ours-newer by its own stamp/);
});

test("D6 + dependency (mutation M8): switch OFF, origin has a newer forecast: our forecast AND its editorial are dropped", () => {
  const w = world({ flags: {}, seed: { "public/forecast.json": fcText(T0), "public/editorial.json": ED(T0, T0) } }); w.checkout();
  w.pushOther({ "public/forecast.json": fcText(T2) }, "newer");
  w.write({ "public/forecast.json": fcText(T1), "public/editorial.json": ED(T1, T1) });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json", "editorial=public/editorial.json"]);
  assert.equal(w.file("public/forecast.json"), fcText(T2));
  assert.equal(r.status, 3, r.log);
  assert.equal(w.file("public/editorial.json"), ED(T0, T0), "an editorial describing a forecast that is not live must not publish");
  assert.equal(w.outputs().kept_newer.split(",").sort().join(), "editorial,forecast");
});

/* ================================================================ mis-wiring */

test("mis-wiring: the workflow committed before calling the script: exit 1, ::error MIS-WIRED, nothing published (gate-2: exit 0, a notice)", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } }); w.checkout();
  w.write({ "public/forecast.json": fcText(T2) });
  git(w.work, "add", "-A"); git(w.work, "commit", "-q", "-m", "workflow's own commit");
  const before = w.head();
  const r = w.run(["--defer-exit", "-m", "x", "forecast=public/forecast.json"]);
  assert.equal(r.status, 1, r.log);
  assert.match(r.stdout, /::error::MIS-WIRED/);
  assert.equal(w.head(), before);
  assert.equal(w.outputs().status, "failed");
});

/* ================================================================ mutation gaps */

test("mutation (live age Math.max): the live age is the OLDER of its stamp (30 h) and its last commit (2 h): the hold lifts", () => {
  const r = cmp("forecast", fcDoc({ gen: at(30) }), fcDoc({ n: 57 }), { liveCommittedAt: NOW - 2 * H });
  assert.equal(r.liveAgeH, 30);
  assert.equal(r.staleOverride, true);
  const r2 = cmp("forecast", fcDoc({ gen: at(2) }), fcDoc({ n: 57 }), { liveCommittedAt: NOW - 30 * H });
  assert.equal(r2.liveAgeH, 30, "either way round");
});

test("mutation (sync_local): after a push the checkout IS the pushed commit, clean, with held files back at live; a second call works", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0), "public/temps.json": mapText(T0) } }); w.checkout();
  w.write({ "public/forecast.json": fcText(T2), "public/temps.json": mapText(T2, 4) });
  assert.equal(w.run(["-m", "first", "forecast=public/forecast.json", "temps=public/temps.json"]).status, 0);
  assert.equal(git(w.work, "rev-parse", "HEAD").trim(), w.head(), "later steps of the job see what is live");
  assert.equal(git(w.work, "status", "--porcelain", "--untracked-files=no").trim(), "");
  assert.equal(readFileSync(join(w.work, "public/temps.json"), "utf8"), mapText(T0));
  w.write({ "public/temps.json": mapText(ago(0.1)) });
  const second = w.run(["-m", "second", "temps=public/temps.json"]);
  assert.equal(second.status, 0, second.log);
  assert.deepEqual(w.log().slice(0, 2), ["second", "first"]);
});

test("mutation (live commit time never passed to the gate): the script-level age-from-git path decides the override", () => {
  // the live stamp is unusable (5 days ahead): ONLY the commit time from git can show that live is 30 h old
  const fut = new Date(Date.now() + 5 * 86400e3).toISOString();
  const w = world({ seed: { "public/temps.json": mapText(fut) }, seedDate: new Date(Date.now() - 30 * H).toISOString() }); w.checkout();
  w.write({ "public/temps.json": mapText(T2, 8) });
  const r = w.run(["-m", "x", "temps=public/temps.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(report(w, "temps").staleOverride, true);
  assert.equal(w.file("public/temps.json"), mapText(T2, 8));
});

test("the report is still public-safe with the history block (counts and times only, no resort ids)", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } }); w.checkout();
  w.write({ "public/forecast.json": fcText(T2, { n: 4 }) });
  w.run(["-m", "x", "forecast=public/forecast.json"]);
  const text = readFileSync(join(w.reports, "forecast.json"), "utf8");
  assert.doesNotMatch(text, /"r\d+"/);
  assert.ok(existsSync(join(w.reports, "forecast.json")));
});
