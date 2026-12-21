/* gate-4: the third verifier round on gate-3 (2026-12-21). Each defect test FAILS on gate-3 and passes here:
 *
 *   GATE_ROOT=/path/to/a/gate-3/checkout node --test test/ops/gate4.test.js
 *
 * Tests marked "mutation" pin a boundary gate-3 already had right (they pass on gate-3 too). Local bare repos only, no network. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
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
const cfgOf = (name) => G.artifactConfig(CONFIG, name);
const X = (cfg, doc) => G.extract(cfg.kind, doc, { inner: cfg.inner, dataOnly: cfg.dataOnly === true, bytes: 100_000, now: NOW });
const fcDoc = ({ list = ids(65), gen = at(0) } = {}) => ({ generatedAt: gen, resorts: list.map((id) => ({ id, days: Array.from({ length: 6 }, () => ({})) })) });
const wxDoc = ({ n = 65, empty = 0, gen = at(0) } = {}) => ({ generatedAt: gen, resorts: Object.fromEntries(ids(n).map((id, i) => [id, i < n - empty ? { periods: [1] } : {}])) });
const cmp = (name, live, cand, o = {}) => { const cfg = cfgOf(name); return G.compare(cfg, live === null ? null : X(cfg, live), X(cfg, cand), { now: NOW, expectedIds: ids(65), ...o }); };
const holds = (r) => r.reasons.filter((x) => x.verdict === "hold").map((x) => `${x.check} (${x.detail})`);

/* ---------------------------------------------------------------- item 1: duplicated ids, empty entries */

test("1: a LIVE forecast listing every resort twice does not freeze the next correct file (gate-3: fatal, never lifted)", () => {
  const dup = fcDoc({ list: [...ids(65), ...ids(65)], gen: at(9) });
  for (const h of [9, 300]) {
    const r = cmp("forecast", { ...dup, generatedAt: at(h) }, fcDoc(), { liveCommittedAt: NOW - h * H });
    assert.notEqual(r.decision, "hold", `live ${h} h old: ${JSON.stringify(holds(r))}`);
  }
});

test("1: a CANDIDATE padded with duplicates (65 entries, 40 resorts) is held like the 40-resort file it is (gate-3 passed it)", () => {
  const padded = fcDoc({ list: [...ids(40), ...ids(25)] });
  const r = cmp("forecast", fcDoc({ gen: at(9) }), padded);
  assert.equal(r.decision, "hold", JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.check === "duplicated resorts" && x.candidate === 25));
});

test("1 (mutation M22a): metrics that still carry repeated ids (built by an older extract, like the replay fixtures) are counted once", () => {
  const cfg = cfgOf("forecast");
  const live = { ...X(cfg, fcDoc({ gen: at(9) })), ids: [...ids(65), ...ids(65)], resorts: 130 };
  assert.notEqual(G.compare(cfg, live, X(cfg, fcDoc()), { now: NOW, expectedIds: ids(65) }).decision, "hold");
});

test("1: weather counts only resorts that carry data: 65 keys with 25 empty is 40 resorts, held; a live file with empties does not inflate", () => {
  const r = cmp("weather", wxDoc({ gen: at(9) }), wxDoc({ empty: 25 }));
  assert.equal(r.decision, "hold", JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => x.check === "resorts without data" && x.candidate === 25));
  const back = cmp("weather", wxDoc({ empty: 25, gen: at(9) }), wxDoc({ n: 60 }));
  assert.notEqual(back.decision, "hold", "60 with data after a live 40 with data is an improvement");
});

test("1 (control): reports keep an empty list as a resort (only weather is data-only)", () => {
  assert.equal(cfgOf("weather").dataOnly, true);
  assert.equal(Object.values(CONFIG.artifacts).filter((a) => a.dataOnly).length, 1);
});

/* ---------------------------------------------------------------- item 2: the baseline is a TIME window */

/* An hourly file (blend-forecast: ~44 commits per 48 h) losing resorts in steps of ~10 % every 10 h. */
const hourly = () => {
  const steps = [65, 59, 54, 49, 45], lines = [];
  let t = Date.parse("2026-12-10T00:00:00Z");
  for (const [k, n] of steps.entries()) for (let i = 0; i < (k ? 10 : 12); i++, t += H) {
    const gen = new Date(t).toISOString();
    lines.push({ sha: `${k}${i}`.padEnd(40, "0"), at: gen, metrics: X(cfgOf("blend-forecast"), { generatedAt: gen, modelRuns: { ecmwf_ifs025: gen, gfs: gen, gem: gen }, resorts: Object.fromEntries(ids(n).map((x) => [x, { days: [1] }])) }) });
  }
  return lines;
};

test("2: chained replay of an hourly ratchet 65 > 59 > 54 > 49 > 45 (blend-forecast's pace): the 48 h window holds the drops; gate-3's 8-version cap held none", () => {
  const cfg = cfgOf("blend-forecast"), lines = hourly();
  const c = G.replayChained(cfg, lines);
  assert.deepEqual([c.held, c.lifted], [21, 1], "every 54 and every 45 held; one loud stale-override lift (live 59 was 12 h old)");
  const counts = c.rows.filter((r) => r.decision !== "hold").map((r) => lines.find((l) => l.sha === r.sha).metrics.resorts);
  assert.ok(!counts.includes(54) && !counts.includes(45), `published: ${counts.join(",")}`);
  assert.ok(c.rows.filter((r) => r.staleOverride).every((r) => r.liveAgeH >= cfg.staleAfterH));
});

test("2 (script): the baseline reads EVERY version committed in 48 h: 54 after twelve 59s and a 65 is held", () => {
  const w = world({ seed: { "public/forecast.json": fcText(ago(30), 65) } });
  for (let i = 0; i < 12; i++) w.pushOther({ "public/forecast.json": fcText(ago(20 - i), 59) }, `59 #${i}`);
  w.checkout();
  w.write({ "public/forecast.json": fcText(ago(0.2), 54) });
  const r = w.run(["-m", "54", "forecast=public/forecast.json"]);
  assert.equal(r.status, 4, r.log);
  const rep = report(w, "forecast");
  assert.equal(rep.history.versions, 13, "all 13 versions in the window were read");
  assert.match(rep.reasons.find((x) => x.check === "resort coverage").detail, /most in the last 48 h 65/);
});

test("2: the window has no version-count cap; maxVersions (400) is only a hard guard (gate-5: above it the run goes red, see gate5)", () => {
  const xs = Array.from({ length: 200 }, (_, i) => i);
  const s = G.sampleEven(xs, 96);
  assert.equal(s.length, 96); assert.equal(s[0], 0); assert.equal(s.at(-1), 199);
  assert.equal(CONFIG.history.maxVersions, 400);
  assert.equal(CONFIG.history.versions, undefined, "no version-count cap any more");
});

/* ---------------------------------------------------------------- the git world */
const GENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const cleanEnv = () => { const e = { ...process.env, ...GENV }; for (const k of Object.keys(e)) if ((k.startsWith("GIT_") && !(k in GENV)) || k.startsWith("GITHUB_") || k === "RUNNER_TEMP") delete e[k]; return e; };
const sh = (cmd, args, cwd, env = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...cleanEnv(), ...env } });
const git = (cwd, ...a) => { const r = sh("git", a, cwd); assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`); return r.stdout; };
function fcText(gen, n = 10, list = null) { return JSON.stringify({ generatedAt: gen, resorts: (list ?? ids(n)).map((id) => ({ id, days: [1, 2, 3, 4, 5, 6].map((d) => ({ d })) })) }, null, 2) + "\n"; }
const mapText = (gen, n = 10) => JSON.stringify({ generatedAt: gen, resorts: Object.fromEntries(ids(n).map((i) => [i, { v: 1 }])) }, null, 2) + "\n";

function world({ flags = { "ops.publishGate": "on" }, mode = "enforce", seed = {}, n = 65 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gate4-"));
  const cfg = join(root, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ ...CONFIG, artifacts: Object.fromEntries(Object.entries(CONFIG.artifacts).map(([k, v]) => [k, { ...v, mode }])) }));
  const resorts = join(root, "resorts.json"); writeFileSync(resorts, JSON.stringify({ resorts: ids(n).map((id) => ({ id })) }));
  const origin = join(root, "origin.git"), url = `file://${origin}`;
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const clone = (name, ...opt) => { git(root, "clone", "-q", ...opt, url, name); git(join(root, name), "config", "user.name", "t"); git(join(root, name), "config", "user.email", "t@t"); return join(root, name); };
  const put = (dir, files) => { for (const [p, t] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), t); } };
  const s = clone("seed");
  put(s, { "public/flags.json": JSON.stringify(flags), ...seed });
  git(s, "add", "-A"); git(s, "commit", "-q", "-m", "seed"); git(s, "push", "-q", "origin", "HEAD:main");
  const other = clone("other");
  const reports = join(root, "reports"), summary = join(root, "summary.md"), out = join(root, "gh_output");
  const env = { GATE_CONFIG: cfg, GATE_RESORTS: resorts, GATE_REPORT_DIR: reports, GATE_PUSH_SLEEP: "0", GATE_FETCH_SLEEP: "0", GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: out };
  const w = {
    root, other, reports, work: null,
    checkout: (...opt) => { w.work = clone("work", ...opt); return w.work; },
    write: (files) => put(w.work, files),
    run: (args, extra = {}) => { writeFileSync(summary, ""); writeFileSync(out, ""); const r = sh("bash", [SCRIPT, ...args], w.work, { ...env, ...extra }); r.log = r.stdout + r.stderr; return r; },
    outputs: () => Object.fromEntries(readFileSync(out, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])),
    file: (p) => git(root, "--git-dir", origin, "show", `main:${p}`),
    head: () => git(root, "--git-dir", origin, "rev-parse", "main").trim(),
    pushOther: (files, msg = "other run") => { git(other, "pull", "-q", "origin", "main"); put(other, files); git(other, "add", "-A"); git(other, "commit", "-q", "-m", msg); git(other, "push", "-q", "origin", "HEAD:main"); },
    /* a git on PATH that runs `body` (sh) before handing over to the real git */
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

test("1 (script): origin's forecast lists every resort twice; this run's correct file is published", () => {
  const w = world({ seed: { "public/forecast.json": fcText(ago(9), 0, [...ids(65), ...ids(65)]) } }); w.checkout();
  const cand = fcText(ago(0.2), 65);
  w.write({ "public/forecast.json": cand });
  const r = w.run(["-m", "fixed", "forecast=public/forecast.json"]);
  assert.equal(w.file("public/forecast.json"), cand, r.log);
  assert.equal(r.status, 0, r.log);
});

/* ---------------------------------------------------------------- item 4: the first fetch is retried */

test("4: the first fetch fails twice (a network blip): the third try works and the file is pushed (gate-3 gave up at once)", () => {
  const w = world({ seed: { "public/temps.json": mapText(ago(6)) } }); w.checkout();
  const cand = mapText(ago(0.2));
  w.write({ "public/temps.json": cand });
  const env = w.fakeGit(`if [ "$1" = fetch ]; then n=$(cat "$STATE/fetches" 2>/dev/null || echo 0); echo $((n+1)) > "$STATE/fetches"; [ "$n" -lt 2 ] && { echo "fatal: unable to access (simulated)" >&2; exit 128; }; fi`);
  const r = w.run(["-m", "t", "temps=public/temps.json"], env);
  assert.equal(r.status, 0, r.log);
  assert.equal(w.file("public/temps.json"), cand);
  assert.equal((r.stdout.match(/could not fetch .* \(try \d of 3\)/g) ?? []).length, 2);
});

test("4: a fetch that never works: exit 1 after 3 tries, loudly, nothing published, outputs say failed", () => {
  const w = world({ seed: { "public/temps.json": mapText(ago(6)) } }); w.checkout();
  w.write({ "public/temps.json": mapText(ago(0.2)) });
  const before = w.head();
  const r = w.run(["--defer-exit", "-m", "t", "temps=public/temps.json"], w.fakeGit(`[ "$1" = fetch ] && { echo "fatal: simulated outage" >&2; exit 128; }`));
  assert.equal(r.status, 1, r.log);
  assert.match(r.stdout, /::error::could not fetch origin\/main after 3 tries \(.*simulated outage/);
  assert.equal(w.head(), before);
  assert.equal(w.outputs().status, "failed");
});

/* ---------------------------------------------------------------- item 5: a name for another file */

test("5 (gate-5 decision): weather=public/temps.json is gated with TEMPS' own rules, never weather's; ::error names it, run red", () => {
  const live = mapText(ago(6));
  const w = world({ seed: { "public/temps.json": live } }); w.checkout();
  w.write({ "public/temps.json": mapText(ago(0.2), 4) });
  const r = w.run(["-m", "t", "weather=public/temps.json"]);
  assert.match(r.stdout, /::error::'weather=public\/temps\.json' names the wrong artifact: public\/temps\.json is artifact 'temps'/);
  assert.equal(r.status, 2, r.log);
  assert.equal(existsSync(join(w.reports, "weather.json")), false, "no report judged by weather's rules");
  assert.equal(report(w, "temps").decision, "hold", "temps' rules: 4 of 10 is held");
  assert.equal(w.file("public/temps.json"), live);
});

test("5: a path no artifact owns, with a known name, is refused (safest default, red); with the switch OFF it is only a warning", () => {
  const w = world({ seed: { "public/other.json": "{}" } }); w.checkout();
  w.write({ "public/other.json": '{"n":2}' });
  const r = w.run(["-m", "t", "weather=public/other.json"]);
  assert.match(r.stdout, /::error::artifact 'weather' is configured for a different file than public\/other\.json in publish-gate\.json, and no artifact owns/);
  assert.equal(r.status, 2, r.log);
  const off = world({ flags: {}, seed: { "public/other.json": "{}" } }); off.checkout();
  off.write({ "public/other.json": '{"n":2}' });
  const r2 = off.run(["-m", "t", "weather=public/other.json"]);
  assert.equal(r2.status, 0, r2.log);
  assert.match(r2.stdout, /::warning::artifact 'weather' is configured for a different file/);
  assert.equal(off.outputs().red, "false");
});

test("5: with the switch OFF, a known path under the wrong name is a warning, not a red run", () => {
  const w = world({ flags: {}, seed: { "public/temps.json": mapText(ago(6)) } }); w.checkout();
  w.write({ "public/temps.json": mapText(ago(0.2)) });
  const r = w.run(["-m", "t", "weather=public/temps.json"]);
  assert.equal(r.status, 0, r.log);
  assert.match(r.stdout, /::warning::'weather=public\/temps\.json' names the wrong artifact/);
  assert.equal(w.outputs().red, "false");
});

test("5: a mismatched name on a FAIL-CLOSED file (temps=public/blend-refit.json) is gated as the parameter file it is: NaN weights held", () => {
  const good = JSON.stringify({ version: "v1", weights: { 1: { a: 0.5, b: 0.5 } }, factors: { x: 1 }, cutoff: "2026-12-01" });
  const w = world({ seed: { "public/blend-refit.json": good } }); w.checkout();
  w.write({ "public/blend-refit.json": JSON.stringify({ version: "v2", weights: { 1: { a: null, b: 0.9 } }, factors: {}, cutoff: "2026-11-01" }) });
  const r = w.run(["-m", "p", "temps=public/blend-refit.json"]);
  assert.equal(w.file("public/blend-refit.json"), good);
  assert.equal(r.status, 2, r.log);
});

/* ---------------------------------------------------------------- item 7 */

test("7 (mutation M4 `<=`): a candidate EQUAL to live is never a coverage hold, even with a bigger version in the window", () => {
  const cfg = cfgOf("forecast");
  const recent = [X(cfg, fcDoc({ list: ids(40), gen: at(6) })), X(cfg, fcDoc({ gen: at(20) }))];
  const r = cmp("forecast", fcDoc({ list: ids(40), gen: at(6) }), fcDoc({ list: ids(40) }), { recent, liveCommittedAt: NOW - 6 * H });
  assert.notEqual(r.decision, "hold", JSON.stringify(holds(r)));
});

test("7: --gate-only with a broken gate never says a file was 'published': nothing is published in a gate-only run", () => {
  const w = world({ seed: { "public/temps.json": mapText(ago(6)) } }); w.checkout();
  w.write({ "public/temps.json": mapText(ago(0.2)) });
  const r = w.run(["--gate-only", "temps=public/temps.json"], { GATE_NODE: "/nonexistent/node" });
  assert.doesNotMatch(r.log, /: published WITHOUT a gate/);
  assert.match(r.log, /this --gate-only run publishes nothing/);
  const r2 = w.run(["--gate-only", "temps=public/temps.json"], { GATE_CONFIG: join(w.root, "absent-config.json") });
  assert.doesNotMatch(r2.log, /publishing anyway|: published WITHOUT a gate/, r2.log);
});

/* ---------------------------------------------------------------- item 8: a push that landed although git said it failed */

test("8: the push reaches origin but git reports an error: pushed=true (the redeploy runs), exit 0, one commit", () => {
  const w = world({ seed: { "public/temps.json": mapText(ago(6)) } }); w.checkout();
  w.write({ "public/temps.json": mapText(ago(0.2)) });
  const env = w.fakeGit(`if [ "$1" = push ] && [ ! -f "$STATE/pushed-once" ]; then touch "$STATE/pushed-once"; "$REAL" "$@"; echo "error: RPC failed; connection reset (simulated, after the ref moved)" >&2; exit 1; fi`);
  const r = w.run(["--defer-exit", "-m", "landed", "temps=public/temps.json"], env);
  assert.equal(r.status, 0, r.log);
  assert.deepEqual([w.outputs().pushed, w.outputs().status, w.outputs().commit], ["true", "pushed", w.head()]);
  assert.match(r.stdout, /reported an error but the commit is on origin\/main: it was published/);
  assert.equal(git(w.root, "--git-dir", join(w.root, "origin.git"), "log", "--format=%s", "main").trim().split("\n").filter((s) => s === "landed").length, 1);
});
