/* Verifier D2: how a workflow consumes gated-commit.sh. A small model of a GitHub Actions job runs real steps (bash, the real
 * script, a local bare origin) and decides each step's `if:` the way GitHub documents it:
 *   - an `if:` with no status function (success(), failure(), always(), cancelled()) is `success() && (<if>)`, so after ANY failed
 *     step it is false, even `steps.commit.outputs.pushed == 'true'`;
 *   - a failed step with continue-on-error: true has outcome failure but conclusion success (the job carries on);
 *   - a missing output is the empty string.
 * Two wirings are proven:
 *   1. forecast.yml-shaped job with the gated commit (--defer-exit) and one added "Publish gate verdict" step: a HELD forecast or a
 *      gate ERROR never skips the steps that run today (weather, read-out, late commit, upload), the redeploy follows `pushed`,
 *      and a gate error still ends the run red (and opens the failure issue). Without --defer-exit (negative control) the same
 *      gate error SKIPS them: that is the defect.
 *   2. temps.yml SHADOW wiring (claude/plan-gate-rollout-2026-12-21.md): a --gate-only step before the UNCHANGED old commit step.
 *      Whatever the gate says or does (would-hold, crash), what is pushed is exactly what the old step pushes.
 * What this cannot show (real Actions only): GitHub's own expression engine, GITHUB_TOKEN pushes not starting pages.yml, the
 * shallow checkout of actions/checkout (covered with a real depth-1 clone in gate3.test.js), concurrency groups. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.env.GATE_ROOT ? process.env.GATE_ROOT.replace(/\/?$/, "/") : new URL("../../", import.meta.url).pathname;
const SCRIPT = ROOT + "scripts/ops/gated-commit.sh";
const GATE_JS = ROOT + "scripts/ops/publish-gate.mjs";
const CONFIG = JSON.parse(readFileSync(ROOT + "scripts/ops/publish-gate.json", "utf8"));

/* ---------------------------------------------------------------- the `if:` model */
export function evalIf(raw, ctx) {
  let src = (raw ?? "success()").trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").trim();
  if (!/\b(success|failure|always|cancelled)\(\)/.test(src)) src = `success() && (${src})`;
  const toks = src.match(/'[^']*'|==|!=|&&|\|\||[!()]|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*/g);
  let i = 0;
  const peek = () => toks[i], next = () => toks[i++];
  const val = (t) => {
    if (t.startsWith("'")) return t.slice(1, -1);
    if (t === "true") return true; if (t === "false") return false;
    if (t === "success()") return !ctx.failed && !ctx.cancelled;
    if (t === "failure()") return ctx.failed;
    if (t === "always()") return true;
    if (t === "cancelled()") return ctx.cancelled;
    const [root, id, kind, key] = t.split(".");
    if (root !== "steps") throw new Error(`unsupported ${t}`);
    const s = ctx.steps[id];
    if (!s) return "";
    if (kind === "outputs") return s.outputs[key] ?? "";
    return s[kind] ?? "";
  };
  const eq = (a, b) => (typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const primary = () => { const t = next(); if (t === "(") { const v = or(); next(); return v; } return val(t); };
  const cmp = () => { let a = primary(); while (peek() === "==" || peek() === "!=") { const op = next(), b = primary(); a = op === "==" ? eq(a, b) : !eq(a, b); } return a; };
  const unary = () => (peek() === "!" ? (next(), !truthy(unary())) : cmp());
  const truthy = (v) => v !== false && v !== "" && v !== 0 && v !== null;
  const and = () => { let a = unary(); while (peek() === "&&") { next(); const b = unary(); a = truthy(a) ? b : a; } return a; };
  const or = () => { let a = and(); while (peek() === "||") { next(); const b = and(); a = truthy(a) ? a : b; } return a; };
  return truthy(or());
}

function runJob(steps, cwd, env) {
  const ctx = { steps: {}, failed: false, cancelled: false }, trace = [];
  for (const [n, st] of steps.entries()) {
    const id = st.id ?? `s${n}`;
    if (!evalIf(st.if, ctx)) { ctx.steps[id] = { outcome: "skipped", conclusion: "skipped", outputs: {} }; continue; }
    const out = join(cwd, "..", `out-${id}`); writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", st.run], { cwd, encoding: "utf8", env: { ...env, GITHUB_OUTPUT: out } });
    const outputs = Object.fromEntries(readFileSync(out, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const outcome = r.status === 0 ? "success" : "failure", conclusion = outcome === "failure" && st.continueOnError ? "success" : outcome;
    ctx.steps[id] = { outcome, conclusion, outputs, log: r.stdout + r.stderr };
    if (conclusion === "failure") ctx.failed = true;
    trace.push(st.name);
  }
  return { ran: trace, steps: ctx.steps, result: ctx.failed ? "failure" : "success" };
}

test("the model follows GitHub's documented rules", () => {
  const ctx = (failed, steps = {}) => ({ failed, cancelled: false, steps });
  const done = { commit: { outcome: "success", conclusion: "success", outputs: { pushed: "true", red: "true" } } };
  assert.equal(evalIf("steps.commit.outputs.pushed == 'true'", ctx(false, done)), true);
  assert.equal(evalIf("steps.commit.outputs.pushed == 'true'", ctx(true, done)), false, "implicit success(): skipped after a failure");
  assert.equal(evalIf("${{ !cancelled() && steps.commit.outputs.red == 'true' }}", ctx(true, done)), true);
  assert.equal(evalIf("steps.nope.outputs.x == ''", ctx(false)), true, "a missing output is the empty string");
  assert.equal(evalIf("failure() || cancelled()", ctx(false)), false);
  assert.equal(evalIf("always() && steps.readout.outcome != 'skipped'", ctx(true, { readout: { outcome: "skipped" } })), false);
});

/* ---------------------------------------------------------------- a forecast.yml-shaped job */
const GENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const baseEnv = () => { const e = { ...process.env, ...GENV }; for (const k of Object.keys(e)) if ((k.startsWith("GIT_") && !(k in GENV)) || k.startsWith("GITHUB_")) delete e[k]; return e; };
const git = (cwd, ...a) => { const r = spawnSync("git", a, { cwd, encoding: "utf8", env: baseEnv() }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
const ids = (n) => Array.from({ length: n }, (_, i) => `r${i}`);
const fc = (gen, n = 10) => JSON.stringify({ generatedAt: gen, resorts: ids(n).map((id) => ({ id, days: [1, 2, 3, 4, 5, 6].map((d) => ({ d })) })) }, null, 2);
const temps = (gen, n = 10) => JSON.stringify({ generatedAt: gen, resorts: Object.fromEntries(ids(n).map((i) => [i, {}])) });
const ED = (gen, f) => JSON.stringify({ generatedAt: gen, forecastGeneratedAt: f });

function repo(flags, mode, seed) {
  const root = mkdtempSync(join(tmpdir(), "wfsteps-"));
  const cfg = join(root, "cfg.json");
  writeFileSync(cfg, JSON.stringify({ ...CONFIG, artifacts: Object.fromEntries(Object.entries(CONFIG.artifacts).map(([k, v]) => [k, { ...v, mode }])) }));
  writeFileSync(join(root, "resorts.json"), JSON.stringify({ resorts: ids(10).map((id) => ({ id })) }));
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", join(root, "origin.git"), "work");
  const work = join(root, "work");
  mkdirSync(join(work, "public"));
  writeFileSync(join(work, "public/flags.json"), JSON.stringify(flags));
  for (const [p, t] of Object.entries(seed)) writeFileSync(join(work, p), t);
  git(work, "add", "-A"); git(work, "commit", "-q", "-m", "seed"); git(work, "push", "-q", "origin", "HEAD:main");
  const env = { ...baseEnv(), GATE_CONFIG: cfg, GATE_RESORTS: join(root, "resorts.json"), GATE_REPORT_DIR: join(root, "reports"), GATE_PUSH_SLEEP: "0", SCRIPT, GATE_JS, TRACE: join(root, "trace") };
  const show = (p) => git(root, "--git-dir", join(root, "origin.git"), "show", `main:${p}`);
  return { root, work, env, show };
}

/* The steps of forecast.yml's fetch job after its scrape, with their `if:` exactly as on main today, and the two commit steps
   replaced by gated-commit.sh --defer-exit. The only ADDED step is "Publish gate verdict". */
const forecastJob = ({ defer = true, name = "forecast" } = {}) => [
  { id: "commit", name: "Commit the forecast", run: `bash "$SCRIPT" ${defer ? "--defer-exit " : ""}-m "forecast" ${name}=public/forecast.json` },
  { name: "Redeploy the site", if: "steps.commit.outputs.pushed == 'true'", run: "true" },
  { id: "weather", name: "Fetch NWS weather", continueOnError: true, run: "true" },
  { id: "readout", name: "Write the radar read-out", continueOnError: true, run: `printf '%s' "$EDITORIAL" > public/editorial.json` },
  { name: "Keep what the read-out was given and wrote", if: "always() && steps.readout.outcome != 'skipped'", run: "true" },
  { id: "commit_late", name: "Commit the weather row and read-out", run: `bash "$SCRIPT" ${defer ? "--defer-exit " : ""}-m "late" editorial=public/editorial.json` },
  { name: "Redeploy the site (weather row and read-out)", if: "steps.commit_late.outputs.pushed == 'true'", run: "true" },
  { name: "Fail the run if the reports, weather or read-out failed", if: "steps.weather.outcome == 'failure' || steps.readout.outcome == 'failure'", run: "exit 1" },
  { name: "Publish gate verdict", if: "${{ !cancelled() && (steps.commit.outputs.red == 'true' || steps.commit_late.outputs.red == 'true') }}", run: "echo '::error::publish gate could not do its job'; exit 1" },
  { name: "Open an issue on failure", if: "failure() || cancelled()", run: "true" },
];
const TODAY = ["Fetch NWS weather", "Write the radar read-out", "Keep what the read-out was given and wrote", "Commit the weather row and read-out"];

function forecastWorld(newFc) {
  const T0 = ago(15), T2 = ago(0.5);
  const w = repo({ "ops.publishGate": "on" }, "enforce", { "public/forecast.json": fc(T0), "public/editorial.json": ED(T0, T0) });
  writeFileSync(join(w.work, "public/forecast.json"), newFc(T2));
  w.env.EDITORIAL = ED(T2, T2);
  return { ...w, T0, T2 };
}

test("D2 wiring: a clean run pushes both commits and redeploys twice; the verdict and issue steps are skipped", () => {
  const w = forecastWorld((t) => fc(t));
  const j = runJob(forecastJob(), w.work, w.env);
  assert.equal(j.result, "success", JSON.stringify(j.steps.commit.log));
  assert.deepEqual(j.ran, ["Commit the forecast", "Redeploy the site", ...TODAY, "Redeploy the site (weather row and read-out)"]);
  assert.equal(JSON.parse(w.show("public/forecast.json")).generatedAt, w.T2);
});

test("D2 wiring: a HELD forecast skips only the redeploy; every step that runs today still runs; the run is green (holds raise issues, not red runs)", () => {
  const w = forecastWorld((t) => fc(t, 4));
  const j = runJob(forecastJob(), w.work, w.env);
  assert.equal(j.steps.commit.outputs.status, "held");
  assert.equal(j.steps.commit.outputs.held, "forecast");
  for (const s of TODAY) assert.ok(j.ran.includes(s), `${s} ran`);
  assert.ok(!j.ran.includes("Redeploy the site"), "nothing new to redeploy");
  assert.equal(j.steps.commit_late.outputs.held, "editorial", "the editorial written for the held forecast is held too (D4: checked against origin's forecast)");
  assert.equal(j.result, "success");
  assert.equal(JSON.parse(w.show("public/forecast.json")).generatedAt, w.T0);
});

test("D2 wiring: a gate ERROR (misspelled name) publishes the fail-open forecast, runs every later step, and ends the run RED at the end", () => {
  const w = forecastWorld((t) => fc(t));
  const j = runJob(forecastJob({ name: "forcast" }), w.work, w.env);
  assert.deepEqual([j.steps.commit.outcome, j.steps.commit.outputs.red, j.steps.commit.outputs.pushed], ["success", "true", "true"]);
  for (const s of [...TODAY, "Redeploy the site", "Publish gate verdict", "Open an issue on failure"]) assert.ok(j.ran.includes(s), `${s} ran`);
  assert.equal(j.result, "failure");
});

test("D2 negative control: the same gate error WITHOUT --defer-exit fails the commit step and SKIPS every step that runs today", () => {
  const w = forecastWorld((t) => fc(t));
  const j = runJob(forecastJob({ defer: false, name: "forcast" }), w.work, w.env);
  assert.equal(j.steps.commit.outcome, "failure");
  for (const s of ["Fetch NWS weather", "Write the radar read-out", "Commit the weather row and read-out", "Redeploy the site"]) assert.ok(!j.ran.includes(s), `${s} was skipped`);
});

test("D2 wiring: a push that fails 3 times still fails the step (exit 1), exactly like today's commit loop", () => {
  const w = forecastWorld((t) => fc(t));
  writeFileSync(join(w.work, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const j = runJob(forecastJob(), w.work, w.env);
  assert.equal(j.steps.commit.outcome, "failure");
  assert.equal(j.steps.commit.outputs.status, "failed");
  assert.ok(!j.ran.includes("Fetch NWS weather"), "as today: a failed push skips the later steps");
  assert.ok(j.ran.includes("Open an issue on failure"));
});

/* ---------------------------------------------------------------- temps.yml shadow wiring (rollout step 1) */
const OLD_TEMPS_COMMIT = `git config user.name "tabulator-bot"
git config user.email "actions@github.com"
git add public/temps.json
if git diff --staged --quiet; then echo "no change"; exit 0; fi
git commit -m "temps: now"
for i in 1 2 3; do
  git pull --rebase -q origin main && git push && { echo "pushed=true" >> "$GITHUB_OUTPUT"; break; }
  sleep 0
done`;
const shadowJob = () => [
  { id: "gate_switch", name: "Read the publish gate switch", run: `echo "mode=$(node "$GATE_JS" flag --flags public/flags.json)" >> "$GITHUB_OUTPUT"` },
  { id: "shadow", name: "Publish gate (shadow, changes nothing)", if: "steps.gate_switch.outputs.mode == 'preview'", continueOnError: true, run: `bash "$SCRIPT" --gate-only temps=public/temps.json` },
  { id: "commit", name: "Commit temps.json", if: "steps.gate_switch.outputs.mode != 'on'", run: OLD_TEMPS_COMMIT },
  { id: "commit_gated", name: "Commit temps.json (gated)", if: "steps.gate_switch.outputs.mode == 'on'", run: `bash "$SCRIPT" --defer-exit -m "temps: now" temps=public/temps.json` },
  { name: "Redeploy the site", if: "steps.commit.outputs.pushed == 'true' || steps.commit_gated.outputs.pushed == 'true'", run: "true" },
  /* gate-4 (verifier item 6): the verdict steps sit BEFORE the issue step, so a red gate is seen by failure() and opens the
     issue. In shadow, a gate that could not do its job (red, or the step itself failed) turns the RUN red at the end: what was
     pushed is unchanged, but a broken gate is never silent. */
  { name: "Publish gate verdict", if: "${{ !cancelled() && (steps.commit_gated.outputs.red == 'true' || steps.shadow.outputs.red == 'true' || steps.shadow.outcome == 'failure') }}", run: "exit 1" },
  { name: "Open an issue on failure", if: "failure()", run: "true" },
];

for (const [label, extra, n] of [["a would-hold partial file", {}, 4], ["the gate crashing (node missing for the gate)", { GATE_NODE: "/nonexistent/node" }, 10]]) {
  test(`shadow (switch preview): ${label}: the old step pushes exactly what it pushes today; the gate only writes reports`, () => {
    const w = repo({ "ops.publishGate": "preview" }, "dry", { "public/temps.json": temps(ago(6)) });
    const cand = temps(ago(0.2), n);
    writeFileSync(join(w.work, "public/temps.json"), cand);
    const j = runJob(shadowJob(), w.work, { ...w.env, ...extra });
    assert.equal(j.steps.gate_switch.outputs.mode, "preview");
    assert.ok(j.ran.includes("Publish gate (shadow, changes nothing)"));
    assert.equal(j.steps.commit.outputs.pushed, "true", j.steps.commit.log);
    assert.equal(w.show("public/temps.json"), cand, "the candidate went out as it does today");
    assert.ok(j.ran.includes("Redeploy the site"));
    if (n === 4) {
      assert.equal(j.result, "success", "a would-hold is a report, not a red run");
      assert.equal(j.steps.shadow.outputs.would_hold, "temps");
      assert.equal(JSON.parse(readFileSync(join(w.root, "reports/temps.json"), "utf8")).wouldHold, true);
    } else {
      assert.equal(j.steps.shadow.outputs.red, "true");
      assert.equal(j.result, "failure", "a broken gate turns the run red AFTER the old commit pushed");
      assert.ok(j.ran.includes("Open an issue on failure"), "and the failure issue opens (the verdict step sits before it)");
    }
  });
}

test("shadow: switch OFF really is the old path: no gate step runs at all, no report is written", () => {
  const w = repo({}, "dry", { "public/temps.json": temps(ago(6)) });
  writeFileSync(join(w.work, "public/temps.json"), temps(ago(0.2), 4));
  const j = runJob(shadowJob(), w.work, w.env);
  assert.deepEqual(j.ran, ["Read the publish gate switch", "Commit temps.json", "Redeploy the site"]);
  assert.equal(existsSync(join(w.root, "reports")), false);
});
