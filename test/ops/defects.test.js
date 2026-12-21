/* Adversarial tests for the defects an independent verifier found in gate-1 (2026-12-21), plus the verifier's own scenarios
 * S1, S2, S3a, S3b, S4a, S4b, S4c. Each test names its defect. Every one of them FAILS on gate-1 and passes on gate-2:
 *
 *   GATE_ROOT=/path/to/a/gate-1/checkout node --test test/ops/defects.test.js     (run against the old code: they fail)
 *   node --test test/ops/defects.test.js                                          (this checkout: they pass)
 *
 * Only interfaces both versions have are used (compare(), extract(), the config file, gated-commit.sh's command line), so a
 * failure on gate-1 is the defect, not a renamed function. A few non-regression checks (marked "control") pass on both.
 * Everything runs against local bare git repos: no network, no GitHub. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.env.GATE_ROOT ? process.env.GATE_ROOT.replace(/\/?$/, "/") : new URL("../../", import.meta.url).pathname;
const G = await import(ROOT + "scripts/ops/publish-gate.mjs");
const SCRIPT = ROOT + "scripts/ops/gated-commit.sh";
const CONFIG = JSON.parse(readFileSync(ROOT + "scripts/ops/publish-gate.json", "utf8"));
const H = 3600_000;
const NOW = Date.parse("2026-12-21T06:00:00Z");
const at = (h) => new Date(NOW - h * H).toISOString();      // h hours before NOW (negative = future)
const ago = (h) => new Date(Date.now() - h * H).toISOString(); // for the git tests, which run at the real time

/* ---------------------------------------------------------------- compare-level helpers */
const ids = (n) => Array.from({ length: n }, (_, i) => `r${i}`);
const cfgOf = (name, patch = {}) => ({ ...G.artifactConfig(CONFIG, name), ...patch });
const X = (cfg, doc, bytes = 100_000) => G.extract(cfg.kind, doc, { inner: cfg.inner, bytes, now: NOW });
const fcDoc = ({ n = 65, gen = at(0), d = 6 } = {}) => ({ generatedAt: gen, resorts: ids(n).map((id) => ({ id, days: Array.from({ length: d }, () => ({})) })) });
const mapDoc = ({ n = 65, gen = at(0), extra = {} } = {}) => ({ generatedAt: gen, ...extra, resorts: Object.fromEntries(ids(n).map((i) => [i, {}])) });
const RUNS = { ecmwf_ifs025: at(12), gfs: at(12), gem: at(18), hrrr: at(1) };
const blendDoc = ({ gen = at(0), runs = RUNS } = {}) => ({ ...mapDoc({ gen }), modelRuns: runs, nbmSnowLine: { on: true, resorts: 14 } });
const cmp = (name, live, cand, o = {}) => { const cfg = cfgOf(name, o.patch); return G.compare(cfg, live === null ? null : X(cfg, live), X(cfg, cand), { now: NOW, expectedIds: ids(65), ...o }); };
const holds = (r) => r.reasons.filter((x) => x.verdict === "hold").map((x) => x.check);

/* ---------------------------------------------------------------- git-level helpers */
const GENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const cleanEnv = () => { const e = { ...process.env, ...GENV }; for (const k of Object.keys(e)) if ((k.startsWith("GIT_") && !(k in GENV)) || k.startsWith("GITHUB_")) delete e[k]; return e; };
const sh = (cmd, args, cwd, env = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), ...env } });
const git = (cwd, ...a) => { const r = sh("git", a, cwd); assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`); return r.stdout; };
/* forecast.json-shaped, pretty-printed like the real 17k-line file, so a line-merge has hunks to mix */
const fcText = (gen, { n = 10, set = {}, drop = [] } = {}) => JSON.stringify({ generatedAt: gen, resorts: ids(n).filter((i) => !drop.includes(i)).map((id) => ({ id, days: [1, 2, 3, 4, 5, 6].map((d) => ({ d, snow: d === 1 && id in set ? set[id] : d })) })) }, null, 2) + "\n";

function world({ flags = { "ops.publishGate": "on" }, mode = "enforce", seed = {}, n = 10 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gate-defect-"));
  const cfg = join(root, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ ...CONFIG, artifacts: Object.fromEntries(Object.entries(CONFIG.artifacts).map(([k, v]) => [k, { ...v, mode }])) }));
  const resorts = join(root, "resorts.json"); writeFileSync(resorts, JSON.stringify({ resorts: ids(n).map((id) => ({ id })) }));
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const clone = (name) => { git(root, "clone", "-q", origin, name); git(join(root, name), "config", "user.name", "t"); git(join(root, name), "config", "user.email", "t@t"); return join(root, name); };
  const s = clone("seed");
  const put = (dir, files) => { for (const [p, t] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), t); } };
  put(s, { "public/flags.json": JSON.stringify(flags), ...seed });
  git(s, "add", "-A"); git(s, "commit", "-q", "-m", "seed"); git(s, "push", "-q", "origin", "HEAD:main");
  const work = clone("work"), other = clone("other");
  const reports = join(root, "reports"), summary = join(root, "summary.md"); writeFileSync(summary, "");
  const env = { GATE_CONFIG: cfg, GATE_RESORTS: resorts, GATE_REPORT_DIR: reports, GATE_PUSH_SLEEP: "0", GITHUB_STEP_SUMMARY: summary };
  const w = {
    root, origin, work, other, reports, summary, cfg, env,
    write: (files) => put(work, files),
    run: (args, extra = {}) => { const r = sh("bash", [SCRIPT, ...args], work, { ...env, ...extra }); r.log = r.stdout + r.stderr; return r; },
    has: (p) => sh("git", ["--git-dir", origin, "cat-file", "-e", `main:${p}`], root).status === 0,
    file: (p) => git(root, "--git-dir", origin, "show", `main:${p}`),
    log: () => git(root, "--git-dir", origin, "log", "--format=%s", "main").trim().split("\n"),
    /* another run pushes these files to origin right now */
    pushOther: (files, msg = "other run") => { git(other, "pull", "-q", "origin", "main"); put(other, files); git(other, "add", "-A"); git(other, "commit", "-q", "-m", msg); git(other, "push", "-q", "origin", "HEAD:main"); },
    /* ... or while our push is in flight (a pre-push hook in work, first push only) */
    raceOther: (files, msg = "other run (race)") => {
      const dir = join(root, "race"); mkdirSync(dir, { recursive: true });
      let script = `#!/bin/sh\nset -e\ncd "${other}"\ngit pull -q origin main\n`;
      Object.entries(files).forEach(([p, t], i) => { writeFileSync(join(dir, `f${i}`), t); script += `mkdir -p "$(dirname '${p}')"\ncp "${join(dir, `f${i}`)}" '${p}'\n`; });
      script += `git add -A\ngit commit -q -m "${msg}"\ngit push -q origin HEAD:main\n`;
      writeFileSync(join(root, "race.sh"), script);
      const hook = join(work, ".git/hooks/pre-push"), mark = join(root, "raced");
      writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${mark}" ]; then touch "${mark}"; env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE sh "${join(root, "race.sh")}" || exit 1; fi\nexit 0\n`);
      chmodSync(hook, 0o755);
    },
  };
  return w;
}
const report = (w, name) => JSON.parse(readFileSync(join(w.reports, `${name}.json`), "utf8"));
const T0 = ago(15), T1 = ago(6), T2 = ago(0.5);

/* ================================================================ HIGH1: never a line-merge of a data file */

test("HIGH1 / verifier S1: origin moved (9 resorts, r3 changed) before the run; ours (newer) is pushed as ONE whole build, not a mix", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.pushOther({ "public/forecast.json": fcText(T1, { set: { r3: 777 }, drop: ["r5"] }) }, "upstream: 9 resorts, r3=777");
  const ours = fcText(T2, { set: { r8: 888 } }); // built from the seed: r3 and r5 as in the seed
  w.write({ "public/forecast.json": ours });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.file("public/forecast.json"), ours, "byte for byte this run's build (gate-1 pushed r3=777 from upstream mixed into our file)");
});

test("HIGH1: an older build lands on origin DURING our push; the pushed file is still exactly ours, no upstream hunk mixed in", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  const ours = fcText(T2, { set: { r8: 888 } });
  w.write({ "public/forecast.json": ours });
  w.raceOther({ "public/forecast.json": fcText(T1, { set: { r3: 777 } }) });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.file("public/forecast.json"), ours);
});

test("HIGH1 (control): a NEWER build lands on origin during our push; origin keeps exactly that build", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.write({ "public/forecast.json": fcText(T1, { set: { r8: 888 } }) });
  const theirs = fcText(T2, { set: { r3: 777 } });
  w.raceOther({ "public/forecast.json": theirs });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 3, r.log); // gate-3 contract: nothing pushed (origin had newer)
  assert.equal(w.file("public/forecast.json"), theirs);
});

test("HIGH1: the script never rebases or line-merges (no `-X theirs`, no `git rebase`, no `git merge`)", () => {
  const code = readFileSync(SCRIPT, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /-X theirs|git rebase|git merge(?!-base)|git pull/); // merge-base only reads (the mis-wiring check)
});

test("HIGH1: origin moved during our push with an older but much bigger file: ours is re-gated against it (size) and HELD", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.write({ "public/forecast.json": fcText(T2) });
  const big = fcText(T1, { n: 10 }).replace(/"d": (\d)/g, (m, d) => `"d": ${d}, "pad": "${"x".repeat(400)}"`);
  w.raceOther({ "public/forecast.json": big });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 4, r.log); // gate-3 contract: held, nothing pushed
  assert.equal(w.file("public/forecast.json"), big, "origin's copy stays");
  assert.match(r.log, /HELD forecast on re-check/);
  const rep = report(w, "forecast");
  assert.equal(rep.events.at(-1).kind, "regate");
  assert.equal(rep.firstDecision, "publish");
  assert.equal(rep.decision, "hold");
});

/* ================================================================ HIGH2: a missing candidate is a hold, never a deletion */

for (const [label, flags] of [["on (enforce)", { "ops.publishGate": "on" }], ["preview (dry)", { "ops.publishGate": "preview" }], ["off", {}]]) {
  test(`HIGH2 / verifier S3a: the producer deleted the tracked forecast.json, switch ${label}: origin keeps it, nothing is deleted`, () => {
    const w = world({ flags, seed: { "public/forecast.json": fcText(T0), "public/other.json": "{}" } });
    rmSync(join(w.work, "public/forecast.json"));
    w.write({ "public/other.json": '{"n":2}' });
    const r = w.run(["-m", "ours", "forecast=public/forecast.json", "public/other.json"]);
    assert.equal(r.status, 0, r.log);
    assert.ok(w.has("public/forecast.json"), "gate-1 pushed the deletion");
    assert.equal(w.file("public/forecast.json"), fcText(T0));
    assert.equal(w.file("public/other.json"), '{"n":2}', "the other file still went");
    assert.match(r.log, /::error::.*public\/forecast\.json.*(missing|unreadable)/);
  });
}

/* ================================================================ HIGH3: settings that cannot be read */

const NAN_PARAMS = JSON.stringify({ version: "v2", weights: { 1: { a: null, b: 0.9 } }, factors: {}, cutoff: "2026-11-01" });
const GOOD_PARAMS = JSON.stringify({ version: "v1", weights: { 1: { a: 0.5, b: 0.5 } }, factors: { x: 1 }, cutoff: "2026-12-01" });

test("HIGH3 / verifier S3b: a misspelled name on a fail-closed parameter file with NaN weights: HELD, run red (exit 2)", () => {
  const w = world({ seed: { "public/blend-refit.json": GOOD_PARAMS } });
  w.write({ "public/blend-refit.json": NAN_PARAMS });
  const r = w.run(["-m", "params", "params-blend-refitt=public/blend-refit.json"]);
  assert.equal(w.file("public/blend-refit.json"), GOOD_PARAMS, "gate-1 published the NaN weights");
  assert.equal(r.status, 2, r.log);
  assert.match(r.log, /::error::/);
});

test("HIGH3: a misspelled name on a fail-open file publishes it (fresh data is not held) but the run is red", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.write({ "public/forecast.json": fcText(T2) });
  const r = w.run(["-m", "fc", "forcast=public/forecast.json"]);
  assert.equal(w.file("public/forecast.json"), fcText(T2));
  assert.equal(r.status, 2, r.log);
});

test("HIGH3: broken publish-gate.json: parameter file held, forecast published, run red", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0), "public/blend-refit.json": GOOD_PARAMS } });
  w.write({ "public/forecast.json": fcText(T2), "public/blend-refit.json": NAN_PARAMS });
  writeFileSync(join(w.root, "broken.json"), "{ not json");
  const r = w.run(["-m", "both", "forecast=public/forecast.json", "params-blend-refit=public/blend-refit.json"], { GATE_CONFIG: join(w.root, "broken.json") });
  assert.equal(w.file("public/blend-refit.json"), GOOD_PARAMS);
  assert.equal(w.file("public/forecast.json"), fcText(T2));
  assert.equal(r.status, 2, r.log);
});

test("HIGH3: node missing: parameter file held, forecast published, run red", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0), "public/blend-refit.json": GOOD_PARAMS } });
  w.write({ "public/forecast.json": fcText(T2), "public/blend-refit.json": NAN_PARAMS });
  const r = w.run(["-m", "both", "forecast=public/forecast.json", "params-blend-refit=public/blend-refit.json"], { GATE_NODE: "/nonexistent/node" });
  assert.equal(w.file("public/blend-refit.json"), GOOD_PARAMS);
  assert.equal(w.file("public/forecast.json"), fcText(T2));
  assert.equal(r.status, 2, r.log);
});

test("HIGH3: the script's built-in fail-closed list is exactly the fail-closed files of publish-gate.json", () => {
  const code = readFileSync(SCRIPT, "utf8");
  const m = code.match(/FALLBACK_CLOSED=\(([^)]*)\)/);
  assert.ok(m, "gated-commit.sh has a FALLBACK_CLOSED list");
  const list = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
  const closed = Object.values(CONFIG.artifacts).filter((a) => a.failMode === "closed").map((a) => a.file);
  assert.deepEqual(list, closed.filter((f) => !f.startsWith("verify/")).sort());
  assert.ok(closed.filter((f) => f.startsWith("verify/")).length > 0 && /verify\/\*\) return 0/.test(code), "anything under verify/ is fail-closed");
});

/* ================================================================ HIGH4: holds with no time limit */

test("HIGH4a: a live stamp 5 days in the FUTURE does not hold a correct, fresh candidate (gate-1 held every later file)", () => {
  const r = cmp("forecast", fcDoc({ gen: at(-120) }), fcDoc({ gen: at(0) }));
  assert.notEqual(r.decision, "hold", JSON.stringify(holds(r)));
});

test("HIGH4a: a candidate stamped more than 1 h in the future is held", () => {
  assert.equal(cmp("forecast", fcDoc({ gen: at(15) }), fcDoc({ gen: at(-120) })).decision, "hold");
  assert.equal(cmp("forecast", fcDoc({ gen: at(15) }), fcDoc({ gen: at(-0.5) })).decision, "publish", "30 min of clock skew is fine");
});

test("HIGH4b: one blend model's meta stepping back a cycle while the blend itself is newer is a warning, not a hold", () => {
  const r = cmp("blend-forecast", blendDoc({ gen: at(1) }), blendDoc({ gen: at(0), runs: { ...RUNS, gem: at(30) } }));
  assert.equal(r.decision, "warn", JSON.stringify(holds(r)));
});

test("HIGH4b: a removed/renamed blend model key: an unexpired allow-list entry (model-removed) lets it through; an expired one does not", () => {
  const noGem = Object.fromEntries(Object.entries(RUNS).filter(([k]) => k !== "gem"));
  const live = blendDoc({ gen: at(1) }), cand = blendDoc({ gen: at(0), runs: noGem });
  const entry = { artifact: "blend-forecast", entity: "gem", change: "model-removed", reason: "Open-Meteo renamed the GEM domain", by: "Brian", expires: at(-72) };
  assert.notEqual(cmp("blend-forecast", live, cand, { allow: [entry] }).decision, "hold");
  assert.equal(cmp("blend-forecast", live, cand, { allow: [{ ...entry, expires: at(1) }] }).decision, "hold");
});

test("HIGH4c: a schema hold (removed model, no allow-list) on a freshness-critical file lifts once live is staleAfterH old", () => {
  const noGem = Object.fromEntries(Object.entries(RUNS).filter(([k]) => k !== "gem"));
  const cand = blendDoc({ gen: at(0), runs: noGem });
  assert.equal(cmp("blend-forecast", blendDoc({ gen: at(3) }), cand).decision, "hold", "a fresh live file: held");
  const late = cmp("blend-forecast", blendDoc({ gen: at(13) }), cand, { liveCommittedAt: NOW - 13 * H });
  assert.equal(late.decision, "warn");
  assert.equal(late.staleOverride, true);
});

test("HIGH4c: an order hold on a source time (longrange init stepped back) lifts for a fresh candidate once live is stale", () => {
  const live = mapDoc({ gen: at(40), extra: { init: at(30) } }), cand = mapDoc({ gen: at(0), extra: { init: at(54) } });
  const r = cmp("longrange", live, cand, { liveCommittedAt: NOW - 40 * H });
  assert.equal(r.decision, "warn", JSON.stringify(holds(r)));
  assert.equal(cmp("longrange", mapDoc({ gen: at(5), extra: { init: at(30) } }), cand, { liveCommittedAt: NOW - 5 * H }).decision, "hold", "fresh live: held");
});

test("HIGH4c: the live age is the older of its stamp and its last commit, so a bogus future live stamp cannot block the override", () => {
  const r = cmp("forecast", fcDoc({ gen: at(-120) }), fcDoc({ n: 57 }), { liveCommittedAt: NOW - 24 * H });
  assert.equal(r.decision, "warn", JSON.stringify(holds(r)));
  assert.equal(r.staleOverride, true);
});

test("HIGH4c (control): model parameters and unusable files are never lifted, however old the live file", () => {
  const p = (w) => ({ version: "v", weights: { 1: w }, factors: { x: 1 }, cutoff: "2026-12-01" });
  const r = cmp("params-blend-refit", p({ a: 0.5, b: 0.5 }), p({ a: null, b: 0.5 }), { liveCommittedAt: NOW - 1000 * H, provenance: { event: "schedule", conclusion: "success" } });
  assert.equal(r.decision, "hold");
  const cfg = cfgOf("forecast");
  const bad = G.compare(cfg, X(cfg, fcDoc({ gen: at(1000) })), { ...G.extract("resortsArray", null), unparsed: true }, { now: NOW, liveCommittedAt: NOW - 1000 * H });
  assert.equal(bad.decision, "hold");
});

/* ================================================================ MEDIUM5: the coverage baseline cannot ratchet down */

test("MEDIUM5 (gate-3: D1): a run of slightly smaller forecasts 65 -> 59 -> 54 -> 49 cannot publish: the baseline is max(live, the most published recently)", () => {
  const seq = [65, 59, 54, 49].map((n, i) => fcDoc({ n, gen: at(30 - i * 9) }));
  const cfg = cfgOf("forecast");
  const out = [];
  for (let i = 1; i < seq.length; i++) out.push(cmp("forecast", seq[i - 1], seq[i], { now: Date.parse(seq[i].generatedAt), recent: seq.slice(0, i).map((d) => X(cfg, d)) }).decision);
  assert.deepEqual(out, ["publish", "hold", "hold"], "59 of 65 is within 0.9 of live and publishes; then the recent 65 stops the ratchet");
});

test("MEDIUM5 (control): without an expected list the baseline is the live file, as before", () => {
  assert.equal(cmp("forecast", fcDoc({ n: 65, gen: at(9) }), fcDoc({ n: 59 }), { expectedIds: null }).decision, "publish");
});

/* ================================================================ MEDIUM6: dependants are gated after what they describe */

const ED = (gen, fcGen) => JSON.stringify({ generatedAt: gen, forecastGeneratedAt: fcGen, overview: "x" });

test("MEDIUM6 / verifier S2: editorial named FIRST, its forecast is partial and held: the editorial is held too", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0), "public/editorial.json": ED(T0, T0) } });
  w.write({ "public/forecast.json": fcText(T1, { n: 5 }), "public/editorial.json": ED(T1, T1) });
  const r = w.run(["-m", "ours", "editorial=public/editorial.json", "forecast=public/forecast.json"]);
  assert.equal(r.status, 4, r.log); // gate-3 contract: held
  assert.equal(w.file("public/forecast.json"), fcText(T0));
  assert.equal(w.file("public/editorial.json"), ED(T0, T0), "gate-1 published an editorial describing the held forecast");
});

test("MEDIUM6: at push time origin has a newer forecast: our forecast AND the editorial written for it are dropped", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0), "public/editorial.json": ED(T0, T0) } });
  w.write({ "public/forecast.json": fcText(T1), "public/editorial.json": ED(T1, T1) });
  w.raceOther({ "public/forecast.json": fcText(T2) });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json", "editorial=public/editorial.json"]);
  assert.equal(r.status, 3, r.log); // gate-3 contract: nothing pushed (both kept origin's)
  assert.equal(w.file("public/forecast.json"), fcText(T2));
  assert.equal(w.file("public/editorial.json"), ED(T0, T0), "our editorial describes a forecast that is not live");
});

/* ================================================================ MEDIUM7: the staleness override can lift, and soon enough */

test("MEDIUM7: producerMinRatio is below holdBelowRatio for every artifact that has both (else the override can never lift)", () => {
  for (const [n, a] of Object.entries(CONFIG.artifacts)) if (a.producerMinRatio !== undefined && a.holdBelowRatio !== undefined) assert.ok(a.producerMinRatio < a.holdBelowRatio, n);
});

test("MEDIUM7: every fail-open artifact has a stale bound; forecast.yml's files allow at most one held cycle (16-18 h)", () => {
  for (const [n, a] of Object.entries(CONFIG.artifacts)) if (a.failMode === "open") assert.ok(a.staleAfterH > 0, n);
  for (const n of ["forecast", "weather", "reports", "editorial"]) assert.ok(CONFIG.artifacts[n].staleAfterH >= 16 && CONFIG.artifacts[n].staleAfterH <= 18, n);
});

test("MEDIUM7: temps 58 of 65 with live 40 h old, and forecast 58 of 65 with live 24 h old, are published (loudly)", () => {
  assert.equal(cmp("temps", mapDoc({ gen: at(40) }), mapDoc({ n: 58 })).decision, "warn");
  const f = cmp("forecast", fcDoc({ gen: at(24) }), fcDoc({ n: 58 }));
  assert.equal(f.decision, "warn");
  assert.equal(f.staleOverride, true);
  assert.equal(cmp("forecast", fcDoc({ gen: at(15) }), fcDoc({ n: 58 })).decision, "hold", "one cycle (15 h) is still held");
});

/* ================================================================ MEDIUM8: keep-newer in every mode */

for (const [label, flags, mode] of [["dry artifact under on", { "ops.publishGate": "on" }, "dry"], ["preview", { "ops.publishGate": "preview" }, "enforce"]]) {
  test(`MEDIUM8 / verifier S4b: ${label}: origin already has a NEWER forecast; ours (older) is not pushed over it, and the report says so`, () => {
    const w = world({ flags, mode, seed: { "public/forecast.json": fcText(T0) } });
    w.pushOther({ "public/forecast.json": fcText(T2) }, "newer");
    w.write({ "public/forecast.json": fcText(T1) });
    const r = w.run(["-m", "ours older", "forecast=public/forecast.json"]);
    assert.equal(r.status, 3, r.log); // gate-3 contract: nothing pushed
    assert.equal(w.file("public/forecast.json"), fcText(T2), "gate-1 pushed the older file in a dry run");
    assert.ok((report(w, "forecast").events ?? []).some((e) => e.kind === "keep-newer"));
  });
}

test("verifier S4c: enforce, origin gets a newer forecast after our gate ran and before our push: origin keeps it", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.write({ "public/forecast.json": fcText(T1) });
  w.raceOther({ "public/forecast.json": fcText(T2) }, "newer");
  const r = w.run(["-m", "ours older", "forecast=public/forecast.json"]);
  assert.equal(r.status, 3, r.log); // gate-3 contract: nothing pushed
  assert.equal(w.file("public/forecast.json"), fcText(T2));
  assert.ok(!w.log().includes("ours older"));
});

/* ================================================================ MEDIUM9: verify-latest cannot be wired by mistake */

test("MEDIUM9: verify-latest is config-disabled; the CLI refuses it loudly (exit 3, no report) and says what it needs", () => {
  assert.ok(typeof CONFIG.artifacts["verify-latest"].disabled === "string" && /stats\.json/.test(CONFIG.artifacts["verify-latest"].disabled));
  const dir = mkdtempSync(join(tmpdir(), "gate-v-")), f = join(dir, "s.json"), rep = join(dir, "r.json");
  writeFileSync(f, JSON.stringify({ pairs_with_truth: 1, resorts_with_strict_pair: 1 }));
  const r = sh(process.execPath, [ROOT + "scripts/ops/publish-gate.mjs", "compare", "--artifact", "verify-latest", "--candidate", f, "--live", f, "--mode", "enforce", "--report", rep], dir);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /disabled/);
  assert.equal(existsSync(rep), false);
});

test("MEDIUM9: naming verify-latest in gated-commit.sh is a configuration error: held (fails closed), run red", () => {
  const w = world({ seed: { "verify/latest/stats.json": "{}" } });
  w.write({ "verify/latest/stats.json": JSON.stringify({ pairs_with_truth: 5, resorts_with_strict_pair: 1 }) });
  const r = w.run(["-m", "v", "verify-latest=verify/latest/stats.json"]);
  assert.equal(w.file("verify/latest/stats.json"), "{}");
  assert.equal(r.status, 2, r.log);
});

/* ================================================================ MEDIUM10: provenance has an input path */

test("MEDIUM10: a parameter file with --provenance from a scheduled run that passed is published", () => {
  const w = world({ seed: { "public/blend-refit.json": GOOD_PARAMS } });
  const next = JSON.stringify({ version: "v2", weights: { 1: { a: 0.4, b: 0.6 } }, factors: { x: 1.1 }, cutoff: "2026-12-15" });
  w.write({ "public/blend-refit.json": next });
  writeFileSync(join(w.root, "prov.json"), JSON.stringify({ event: "schedule", conclusion: "success" }));
  const r = w.run(["-m", "refit", "--provenance", join(w.root, "prov.json"), "params-blend-refit=public/blend-refit.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.file("public/blend-refit.json"), next);
});

test("MEDIUM10: without --provenance it is held AND the run is red (it cannot sit there quietly held for ever); bad provenance is a plain hold", () => {
  const w = world({ seed: { "public/blend-refit.json": GOOD_PARAMS } });
  const next = JSON.stringify({ version: "v2", weights: { 1: { a: 0.4, b: 0.6 } }, factors: { x: 1.1 }, cutoff: "2026-12-15" });
  w.write({ "public/blend-refit.json": next });
  const r = w.run(["-m", "refit", "params-blend-refit=public/blend-refit.json"]);
  assert.equal(w.file("public/blend-refit.json"), GOOD_PARAMS);
  assert.equal(r.status, 2, r.log);
  assert.equal(report(w, "params-blend-refit").alert, "hold", "and an issue is raised");
  writeFileSync(join(w.root, "prov.json"), JSON.stringify({ event: "push", conclusion: "success" }));
  const r2 = w.run(["-m", "refit", "--provenance", join(w.root, "prov.json"), "params-blend-refit=public/blend-refit.json"]);
  assert.equal(r2.status, 3, r2.log); // the first run put the live copy back, so this run changed nothing: gate-3 "nothing"
  assert.equal(w.file("public/blend-refit.json"), GOOD_PARAMS);
});

/* ================================================================ MEDIUM11: dirty tree, real errors */

test("MEDIUM11 / verifier S4a: an unlisted tracked file is modified and origin moved: our file is still pushed; the stray change is not", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0), "public/other.txt": "a\n", "public/note.txt": "x\n" } });
  w.pushOther({ "public/note.txt": "y\n" }, "unrelated");
  w.write({ "public/forecast.json": fcText(T2), "public/other.txt": "b\n" });
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.file("public/forecast.json"), fcText(T2), "gate-1: 'push failed 3 times'");
  assert.equal(w.file("public/other.txt"), "a\n");
  assert.equal(w.file("public/note.txt"), "y\n");
  assert.equal(readFileSync(join(w.work, "public/other.txt"), "utf8"), "b\n", "the stray local change is left alone");
});

test("MEDIUM11: a push that keeps failing prints git's own error, not just 'failed'", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.write({ "public/forecast.json": fcText(T2) });
  writeFileSync(join(w.work, ".git/hooks/pre-push"), "#!/bin/sh\necho 'simulated: remote is read-only today' >&2\nexit 1\n");
  chmodSync(join(w.work, ".git/hooks/pre-push"), 0o755);
  const r = w.run(["-m", "ours", "forecast=public/forecast.json"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error::push failed 3 times[^\n]*simulated: remote is read-only today/, "the ::error line itself carries the reason");
});

/* ================================================================ LOW */

test("LOW: forecast inner depth has headroom: 5 days per resort (live 6) is a warning, 3 is a hold", () => {
  assert.equal(cmp("forecast", fcDoc({ gen: at(9) }), fcDoc({ d: 5 })).decision, "warn");
  assert.equal(cmp("forecast", fcDoc({ gen: at(9) }), fcDoc({ d: 3 })).decision, "hold");
});

test("LOW: the switch is read as the app reads it: `true` means on (gate-1 read it as off)", () => {
  const w = world({ flags: { "ops.publishGate": true }, seed: { "public/temps.json": JSON.stringify(mapDoc({ n: 10, gen: ago(6) })) } });
  w.write({ "public/temps.json": JSON.stringify(mapDoc({ n: 4, gen: ago(1) })) });
  const r = w.run(["-m", "partial", "temps=public/temps.json"]);
  assert.equal(r.status, 4, r.log); // gate-3 contract: held
  assert.equal(Object.keys(JSON.parse(w.file("public/temps.json")).resorts).length, 10, "held");
});

test("LOW: two calls in one job: the second step-summary table lists only the second call's files", () => {
  const w = world({ seed: { "public/temps.json": JSON.stringify(mapDoc({ n: 10, gen: ago(6) })), "public/weather.json": JSON.stringify(mapDoc({ n: 10, gen: ago(6) })) } });
  w.write({ "public/temps.json": JSON.stringify(mapDoc({ n: 10, gen: ago(1) })) });
  assert.equal(w.run(["-m", "a", "temps=public/temps.json"]).status, 0);
  w.write({ "public/weather.json": JSON.stringify(mapDoc({ n: 10, gen: ago(0.5) })) });
  assert.equal(w.run(["-m", "b", "weather=public/weather.json"]).status, 0);
  const tables = readFileSync(w.summary, "utf8").split("### Publish gate").slice(1);
  assert.equal(tables.length, 2);
  assert.match(tables[1], /\| weather \|/);
  assert.doesNotMatch(tables[1], /\| temps \|/);
});

test("LOW: if putting the live copy back over a held file fails, NOTHING is committed (no fall-through to a publish)", () => {
  const w = world({ seed: { "public/temps.json": JSON.stringify(mapDoc({ n: 10, gen: ago(6) })), "public/history.json": "{}" } });
  w.write({ "public/temps.json": JSON.stringify(mapDoc({ n: 4, gen: ago(1) })), "public/history.json": '{"n":2}' });
  const bin = join(w.root, "bin"); mkdirSync(bin);
  const real = sh("sh", ["-c", "command -v git"], w.root).stdout.trim();
  // a git that can read origin's temps.json once (the gate's own look at the live file) but then fails to restore it
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *checkout*public/temps.json*) exit 1 ;; *show*:public/temps.json*) if [ -f "${join(w.root, "shown")}" ]; then exit 1; fi; touch "${join(w.root, "shown")}" ;; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const r = w.run(["-m", "partial", "temps=public/temps.json", "public/history.json"], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(Object.keys(JSON.parse(w.file("public/temps.json")).resorts).length, 10, "the held file did not publish");
  assert.notEqual(r.status, 0, r.log);
  assert.deepEqual(w.log(), ["seed"], "nothing was committed at all");
});

test("LOW: history.json is in the gate's settings", () => {
  assert.equal(CONFIG.artifacts.history?.file, "public/history.json");
  assert.equal(CONFIG.artifacts.history.failMode, "open");
});

test("LOW: editorial stamps are compared as exact strings, like the app (same instant, different text = no match)", () => {
  const cfg = cfgOf("editorial");
  const doc = { generatedAt: at(0), forecastGeneratedAt: "2026-12-20T21:00:00Z" };
  const r = G.compare(cfg, null, G.extract("editorial", doc), { now: NOW, beside: { forecastGeneratedAt: "2026-12-20T21:00:00.000Z" } });
  assert.equal(r.decision, "hold");
  assert.equal(G.compare(cfg, null, G.extract("editorial", doc), { now: NOW, beside: { forecastGeneratedAt: "2026-12-20T21:00:00Z" } }).decision, "publish");
});

test("reports folder (control): only counts and times, no resort ids, on every path including re-gates", () => {
  const w = world({ seed: { "public/forecast.json": fcText(T0) } });
  w.write({ "public/forecast.json": fcText(T2) });
  w.raceOther({ "public/forecast.json": fcText(T1, { set: { r3: 5 } }) });
  w.run(["-m", "ours", "forecast=public/forecast.json"]);
  for (const f of readdirSync(w.reports).filter((x) => x.endsWith(".json"))) assert.ok(!readFileSync(join(w.reports, f), "utf8").includes('"r3"'), f);
});
