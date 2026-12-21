/* gate-5: the fourth verifier round on gate-4 (2026-12-21). Each defect test FAILS on gate-4 and passes here:
 *
 *   GATE_ROOT=/path/to/a/gate-4/checkout node --test test/ops/gate5.test.js
 *
 * "mutation" tests pin code gate-4 already had right, so they pass on gate-4 too; they fail when that code is broken
 * (M11 dataOnly not passed from the config, M12 the landed-push check after the retry loop, M16 the fatal floor vs live).
 * Local bare repos only, no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.env.GATE_ROOT ? process.env.GATE_ROOT.replace(/\/?$/, "/") : new URL("../../", import.meta.url).pathname;
const G = await import(ROOT + "scripts/ops/publish-gate.mjs");
const SCRIPT = ROOT + "scripts/ops/gated-commit.sh";
const GATE_JS = ROOT + "scripts/ops/publish-gate.mjs";
const CONFIG = JSON.parse(readFileSync(ROOT + "scripts/ops/publish-gate.json", "utf8"));
const H = 3600_000;
const NOW = Date.parse("2026-12-21T06:00:00Z");
const at = (h) => new Date(NOW - h * H).toISOString();
const NOW_ISO = new Date(NOW).toISOString();
const ago = (h) => new Date(Date.now() - h * H).toISOString();
const ids = (n) => Array.from({ length: n }, (_, i) => `r${i}`);
const cfgOf = (name) => G.artifactConfig(CONFIG, name);
const X = (cfg, doc, bytes = 100_000) => G.extract(cfg.kind, doc, { inner: cfg.inner, dataOnly: cfg.dataOnly === true, bytes, now: NOW });
const fcDoc = ({ list = ids(65), gen = at(0) } = {}) => ({ generatedAt: gen, resorts: list.map((id) => ({ id, days: Array.from({ length: 6 }, () => ({})) })) });
const holds = (r) => r.reasons.filter((x) => x.verdict === "hold").map((x) => `${x.check} (${x.detail})`);

/* ---------------------------------------------------------------- git world */
const GENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const cleanEnv = () => { const e = { ...process.env, ...GENV }; for (const k of Object.keys(e)) if ((k.startsWith("GIT_") && !(k in GENV)) || k.startsWith("GITHUB_") || k === "RUNNER_TEMP") delete e[k]; return e; };
const sh = (cmd, args, cwd, env = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), ...env } });
const git = (cwd, ...a) => { const r = sh("git", a, cwd); assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`); return r.stdout; };
const fcText = (gen, list = ids(65), pretty = 2) => JSON.stringify({ generatedAt: gen, resorts: list.map((id) => ({ id, days: [1, 2, 3, 4, 5, 6].map((d) => ({ d, snow: d })) })) }, null, pretty) + "\n";
const mapText = (gen, n = 10, empty = 0) => JSON.stringify({ generatedAt: gen, resorts: Object.fromEntries(ids(n).map((i, k) => [i, k < n - empty ? { v: 1 } : {}])) }, null, 2) + "\n";
const GOOD = JSON.stringify({ version: "v1", weights: { 1: { a: 0.5, b: 0.5 } }, factors: { x: 1 }, cutoff: "2026-12-01" });
const NAN = JSON.stringify({ version: "v2", weights: { 1: { a: null, b: 0.9 } }, factors: {}, cutoff: "2026-11-01" });

function world({ flags = { "ops.publishGate": "on" }, mode = "enforce", seed = {}, n = 65, history = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gate5-"));
  const cfg = join(root, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ ...CONFIG, ...(history ? { history: { ...CONFIG.history, ...history } } : {}), artifacts: Object.fromEntries(Object.entries(CONFIG.artifacts).map(([k, v]) => [k, { ...v, mode }])) }));
  const resorts = join(root, "resorts.json"); writeFileSync(resorts, JSON.stringify({ resorts: ids(n).map((id) => ({ id })) }));
  const origin = join(root, "origin.git"), url = `file://${origin}`;
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const clone = (name) => { git(root, "clone", "-q", url, name); git(join(root, name), "config", "user.name", "t"); git(join(root, name), "config", "user.email", "t@t"); return join(root, name); };
  const put = (dir, files) => { for (const [p, t] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), t); } };
  const s = clone("seed");
  put(s, { "public/flags.json": JSON.stringify(flags), ...seed });
  git(s, "add", "-A"); git(s, "commit", "-q", "-m", "seed"); git(s, "push", "-q", "origin", "HEAD:main");
  const other = clone("other");
  const reports = join(root, "reports"), summary = join(root, "summary.md"), out = join(root, "gh_output");
  const env = { GATE_CONFIG: cfg, GATE_RESORTS: resorts, GATE_REPORT_DIR: reports, GATE_PUSH_SLEEP: "0", GATE_FETCH_SLEEP: "0", GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: out };
  const w = {
    root, other, reports, summary, cfg, resorts, work: clone("work"),
    write: (files) => put(w.work, files),
    read: (p) => readFileSync(join(w.work, p), "utf8"),
    run: (args, extra = {}) => { writeFileSync(summary, ""); writeFileSync(out, ""); const r = sh("bash", [SCRIPT, ...args], w.work, { ...env, ...extra }); r.log = r.stdout + r.stderr; return r; },
    outputs: () => Object.fromEntries(readFileSync(out, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])),
    file: (p) => git(root, "--git-dir", origin, "show", `main:${p}`),
    head: () => git(root, "--git-dir", origin, "rev-parse", "main").trim(),
    log: () => git(root, "--git-dir", origin, "log", "--format=%s", "main").trim().split("\n"),
    pushOther: (files, msg = "other run") => { git(other, "pull", "-q", "origin", "main"); put(other, files); git(other, "add", "-A"); git(other, "commit", "-q", "-m", msg); git(other, "push", "-q", "origin", "HEAD:main"); },
    fakeGit: (body) => {
      const bin = join(root, "bin"); mkdirSync(bin, { recursive: true });
      const real = sh("sh", ["-c", "command -v git"], root).stdout.trim();
      writeFileSync(join(bin, "git"), `#!/bin/sh\nREAL="${real}"\nSTATE="${root}"\n${body}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
      return { PATH: `${bin}:${process.env.PATH}` };
    },
  };
  return w;
}
const report = (w, name) => JSON.parse(readFileSync(join(w.reports, `${name}.json`), "utf8"));

/* ================================================================ 1: size against a doubled live file */

test("1: a live forecast listing every resort twice (441,848 B) does not hold a correct 65-resort file (219,679 B) on SIZE", () => {
  const cfg = cfgOf("forecast");
  const live = X(cfg, fcDoc({ list: [...ids(65), ...ids(65)], gen: at(3) }), 441_848);
  const r = G.compare(cfg, live, X(cfg, fcDoc(), 219_679), { now: NOW, expectedIds: ids(65), liveCommittedAt: NOW - 3 * H });
  assert.ok(!r.reasons.some((x) => x.check === "file size" && x.verdict === "hold"), JSON.stringify(holds(r)));
  assert.notEqual(r.decision, "hold");
});

test("1: the size baseline is the median of live and the versions of the last 48 h: one odd live file does not decide alone", () => {
  const cfg = cfgOf("forecast");
  const live = X(cfg, fcDoc({ gen: at(3) }), 500_000), normal = X(cfg, fcDoc({ gen: at(9) }), 220_000);
  const r = G.compare(cfg, live, X(cfg, fcDoc(), 219_000), { now: NOW, expectedIds: ids(65), recent: [live, normal, normal] });
  assert.ok(!r.reasons.some((x) => x.check === "file size" && x.verdict === "hold"), JSON.stringify(holds(r)));
  assert.equal(G.compare(cfg, live, X(cfg, fcDoc(), 90_000), { now: NOW, expectedIds: ids(65), recent: [live, normal, normal] }).decision, "hold", "control: under half the typical size is still held");
});

test("1 (script): origin's doubled forecast; the correct file (just under half its size) is published (gate-4 held it ~18 h on size)", () => {
  // the duplicates carry a little more text, so the doubled file is just over 2x (the verifier's 441,848 vs 219,679 B)
  const doubled = JSON.stringify({ generatedAt: ago(3), resorts: [...ids(65), ...ids(65)].map((id, k) => ({ id, days: [1, 2, 3, 4, 5, 6].map((d) => ({ d, snow: d })), ...(k >= 65 ? { src: "dup" } : {}) })) }, null, 2) + "\n";
  const w = world({ seed: { "public/forecast.json": doubled } });
  const cand = fcText(ago(0.2), ids(65), 2); // same formatting: just under half the doubled file, like the verifier's 219,679 vs 441,848
  w.write({ "public/forecast.json": cand });
  const r = w.run(["-m", "fixed", "forecast=public/forecast.json"]);
  assert.equal(w.file("public/forecast.json"), cand, r.log);
  assert.equal(r.status, 0, r.log);
});

/* ================================================================ 2: every hold puts the live file back */

test("2: settings unreadable, switch on: the fail-closed parameter file is HELD and the working tree has the LIVE copy for later steps", () => {
  // the held file is the only one: nothing is pushed, so gate-4's after-push checkout sync never ran and the NaN file stayed
  const w = world({ seed: { "public/blend-refit.json": GOOD } });
  w.write({ "public/blend-refit.json": NAN });
  writeFileSync(join(w.root, "broken.json"), "{ not json");
  const r = w.run(["-m", "p", "params-blend-refit=public/blend-refit.json"], { GATE_CONFIG: join(w.root, "broken.json") });
  assert.equal(w.file("public/blend-refit.json"), GOOD);
  assert.equal(w.read("public/blend-refit.json"), GOOD, "a later step of the job reads the live parameters, not the held NaN file");
  assert.equal(r.status, 2, r.log);
  assert.equal(w.outputs().held, "params-blend-refit");
});

for (const [label, item] of [["an unknown name", "params-blend-refitt=public/blend-refit.json"], ["a disabled artifact", "verify-latest=public/blend-refit.json"]]) {
  test(`2: ${label} on a fail-closed file: held, and the working tree has the live copy`, () => {
    const w = world({ seed: { "public/blend-refit.json": GOOD } });
    w.write({ "public/blend-refit.json": NAN });
    const r = w.run(["-m", "p", item]);
    assert.equal(w.file("public/blend-refit.json"), GOOD, r.log);
    assert.equal(w.read("public/blend-refit.json"), GOOD, r.log);
  });
}

/* ================================================================ 3: mutation gaps */

test("3 (mutation M16): the FATAL floor is measured against LIVE, not the baseline: 44 after a live 50 (65 in the window) lifts when stale", () => {
  const cfg = cfgOf("forecast");
  const recent = [X(cfg, fcDoc({ list: ids(50), gen: at(20) })), X(cfg, fcDoc({ gen: at(30) }))];
  const r = G.compare(cfg, X(cfg, fcDoc({ list: ids(50), gen: at(20) })), X(cfg, fcDoc({ list: ids(44) })), { now: NOW, expectedIds: ids(65), recent, liveCommittedAt: NOW - 20 * H });
  assert.ok(!r.reasons.some((x) => x.class === "fatal"), "44 >= 0.8 x 50 live (40); against the 65 baseline (52) it would be fatal");
  assert.equal(r.staleOverride, true);
});

test("3 (mutation M11): through the CLI, weather's dataOnly setting reaches extraction (25 empty of 65 is 40, held)", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate5-cli-"));
  const put = (n, t) => { writeFileSync(join(dir, n), t); return join(dir, n); };
  const resorts = put("resorts.json", JSON.stringify({ resorts: ids(65).map((id) => ({ id })) }));
  const live = put("live.json", mapText(at(9), 65)), cand = put("cand.json", mapText(at(0), 65, 25)), rep = join(dir, "r.json");
  const r = spawnSync(process.execPath, [GATE_JS, "compare", "--artifact", "weather", "--candidate", cand, "--live", live, "--mode", "enforce", "--report", rep, "--resorts", resorts, "--now", NOW_ISO], { encoding: "utf8" });
  assert.equal(r.status, 10, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(rep, "utf8")).metrics.candidate.emptyEntries, 25);
});

test("3 (mutation M12): every push try errors, the LAST one after reaching origin: the check after the retry loop reports pushed=true", () => {
  const w = world({ seed: { "public/temps.json": mapText(ago(6)) } });
  w.write({ "public/temps.json": mapText(ago(0.2)) });
  const env = w.fakeGit(`if [ "$1" = push ]; then n=$(cat "$STATE/pushes" 2>/dev/null || echo 0); echo $((n+1)) > "$STATE/pushes"; if [ "$n" -ge 2 ]; then "$REAL" "$@"; fi; echo "error: simulated connection reset" >&2; exit 1; fi`);
  const r = w.run(["--defer-exit", "-m", "late landing", "temps=public/temps.json"], env);
  assert.equal(r.status, 0, r.log);
  assert.deepEqual([w.outputs().pushed, w.outputs().commit], ["true", w.head()]);
  assert.equal(w.log()[0], "late landing");
});

/* ================================================================ 4 */

test("4: ./public/temps.json is the same file as public/temps.json: gated as temps, no mismatch, no red", () => {
  const w = world({ n: 10, seed: { "public/temps.json": mapText(ago(6)) } });
  const cand = mapText(ago(0.2));
  w.write({ "public/temps.json": cand });
  const r = w.run(["-m", "t", "temps=./public/temps.json", ".//public/flags.json"]);
  assert.equal(r.status, 0, r.log);
  assert.doesNotMatch(r.log, /::error::/);
  assert.equal(report(w, "temps").decision, "publish");
  assert.equal(w.file("public/temps.json"), cand);
});

test("4: replay sampling above maxVersions ALWAYS keeps the version with the most resorts", () => {
  const xs = Array.from({ length: 50 }, (_, i) => ({ n: i === 17 ? 99 : 10 }));
  const s = G.sampleEven(xs, 5, (x) => x.n);
  assert.equal(s.length, 5);
  assert.ok(s.some((x) => x.n === 99));
  assert.equal(s[0], xs[0]); assert.equal(s.at(-1), xs.at(-1));
});

test("4: more versions in the window than history.maxVersions: the newest are read and the run goes RED (never a silent sample)", () => {
  const w = world({ n: 10, history: { maxVersions: 3 }, seed: { "public/temps.json": mapText(ago(10)) } });
  for (let i = 0; i < 5; i++) w.pushOther({ "public/temps.json": mapText(ago(9 - i)) }, `t${i}`);
  git(w.work, "pull", "-q", "origin", "main");
  w.write({ "public/temps.json": mapText(ago(0.2)) });
  const r = w.run(["--defer-exit", "-m", "t", "temps=public/temps.json"]);
  assert.equal(w.outputs().red, "true", r.log);
  assert.match(report(w, "temps").historyProblem, /more than the gate's limit of 3/);
  assert.equal(report(w, "temps").history.versions, 3);
});

test("4: a hold that never lifts says how a person releases it, in the log and the step summary (deliberate, not a bug)", () => {
  const w = world({ n: 10, seed: { "public/temps.json": mapText(ago(40)) } });
  w.write({ "public/temps.json": mapText(ago(0.2), 2) }); // 2 of 10: below the 0.8 x live floor, fatal
  const r = w.run(["-m", "t", "temps=public/temps.json"]);
  assert.equal(r.status, 4, r.log);
  assert.match(r.stdout, /::error::publish gate \[temps\]: This hold does not lift by itself \(deliberate/);
  assert.match(r.stdout, /set "mode": "dry" for "temps" in scripts\/ops\/publish-gate\.json/);
  assert.match(readFileSync(w.summary, "utf8"), /how to release/);
});

/* ================================================================ 5: every network git call has a time limit */

test("5: every git fetch and git push in gated-commit.sh runs under `timeout 120`; the gate's own fetch has a 120 s limit", () => {
  const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#"));
  const net = code.filter((l) => /\bgit (fetch|push)\b/.test(l));
  assert.ok(net.length >= 4, `${net.length} network calls found`);
  for (const l of net) assert.match(l, /timeout 120 git (fetch|push)/, l.trim());
  assert.match(readFileSync(GATE_JS, "utf8"), /args\[0\] === "fetch" \? 120_000/);
});

test("5 (docs): the config states that temps/build.js writes the file and then exits 1 (it does not refuse to write)", () => {
  assert.match(CONFIG._note, /temps\/build\.js 0\.9, which writes the file and then exits 1/);
  assert.ok(!/refuse to write below their own ratio/.test(CONFIG._note));
  const readme = readFileSync(ROOT + "test/ops/fixtures/README.md", "utf8");
  assert.ok(!/are now held too/.test(readme), "the 2026-10-29 weather files are warnings, not holds");
  assert.ok(existsSync(ROOT + "claude/plan-gate-rollout-2026-12-21.md"));
});
