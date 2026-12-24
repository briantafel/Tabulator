import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { latestWithRetry, allUnreadable } from "../scripts/blend/model-runs.js";

/* 2026-12-21. The blend's "is there a new model run?" check must be loud when Open-Meteo's run metadata is down.
 * Everything here uses a fake fetch: no request leaves this process. */

const wf = parse(readFileSync(new URL("../.github/workflows/blend.yml", import.meta.url), "utf8"));
// Yesterday, not a fixed date: the CLI warns about any run over 3 days old, so a written-down date fails once it ages.
const DAY = new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
const iso = (h) => `${DAY}T${String(h).padStart(2, "0")}:00:00.000Z`;
const ok = (h) => ({ ok: true, status: 200, json: async () => ({ last_run_initialisation_time: Date.parse(iso(h)) / 1000 }) });

test("one blip is retried: second try succeeds, one short pause between", async () => {
  const sleeps = []; let n = 0;
  const fetchImpl = async () => (++n === 1 ? { ok: false, status: 503 } : ok(6));
  const r = await latestWithRetry("x", { fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(r.run, iso(6)); assert.equal(n, 2); assert.deepEqual(sleeps, [3000]);
});
test("two failures give null and the last error; never more than 2 tries", async () => {
  let n = 0;
  const r = await latestWithRetry("x", { fetchImpl: async () => { n++; throw new Error("boom"); }, sleep: async () => {} });
  assert.equal(r.run, null); assert.equal(r.error, "boom"); assert.equal(n, 2);
  const bad = await latestWithRetry("x", { fetchImpl: async () => ({ ok: true, json: async () => ({}) }), sleep: async () => {} });
  assert.equal(bad.run, null); assert.match(bad.error, /no last_run_initialisation_time/);
});
test("allUnreadable: only when every model is null", () => {
  assert.equal(allUnreadable({ a: null, b: null }), true);
  assert.equal(allUnreadable({ a: null, b: iso(0) }), false);
  assert.equal(allUnreadable({}), false);
  assert.equal(allUnreadable(undefined), false);
});

// ---- the real CLI and the real workflow step, with a fake fetch preloaded ----
function sandbox(stubBody, prev = { ecmwf_ifs025: iso(0), gfs: iso(0), gem: iso(0), hrrr: iso(0) }) {
  const dir = mkdtempSync(join(tmpdir(), "mr-"));
  mkdirSync(join(dir, "scripts/blend"), { recursive: true }); mkdirSync(join(dir, "public"));
  copyFileSync(new URL("../scripts/blend/model-runs.js", import.meta.url), join(dir, "scripts/blend/model-runs.js"));
  writeFileSync(join(dir, "public/blend-forecast.json"), JSON.stringify({ modelRuns: prev }));
  writeFileSync(join(dir, "stub.mjs"), `const real = globalThis.setTimeout; globalThis.setTimeout = (f) => real(f, 0);\nglobalThis.__calls = 0;\n${stubBody}\nprocess.on("exit", () => console.error("FETCH_CALLS=" + globalThis.__calls));\n`);
  writeFileSync(join(dir, "gh_out"), "");
  return dir;
}
const env = (dir) => ({ ...process.env, NODE_OPTIONS: `--import=${join(dir, "stub.mjs")}`, GITHUB_OUTPUT: join(dir, "gh_out") });
const cli = (dir) => spawnSync("node", ["scripts/blend/model-runs.js", "public/blend-forecast.json", "out/model-runs.json"], { cwd: dir, env: env(dir), encoding: "utf8" });
const calls = (r) => Number(/FETCH_CALLS=(\d+)/.exec(r.stderr)[1]);
const same = `globalThis.fetch = async (u) => { globalThis.__calls++; return { ok: true, status: 200, json: async () => ({ last_run_initialisation_time: ${Date.parse(iso(0)) / 1000} }) }; };`;

test("CLI: every model unreadable -> 2 tries each (8 requests), ::error, exit 1, but new=true is still written and the runs file exists", () => {
  const dir = sandbox(`globalThis.fetch = async () => { globalThis.__calls++; throw new Error("simulated outage"); };`);
  mkdirSync(join(dir, "out"));
  const r = cli(dir);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(calls(r), 8);
  assert.match(r.stderr, /::error title=blend: Open-Meteo run metadata unreadable::/);
  assert.equal((r.stderr.match(/::warning::(ecmwf_ifs025|gfs|gem|hrrr) .*after 2 tries/g) ?? []).length, 4);
  assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=true/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "out/model-runs.json"), "utf8")), { ecmwf_ifs025: null, gfs: null, gem: null, hrrr: null });
});
test("CLI: only some models unreadable -> warning only, exit 0, those count as new", () => {
  const dir = sandbox(`globalThis.fetch = async (u) => { globalThis.__calls++; if (/ncep_gfs025|cmc_gem/.test(u)) throw new Error("down"); return { ok: true, status: 200, json: async () => ({ last_run_initialisation_time: ${Date.parse(iso(0)) / 1000} }) }; };`);
  mkdirSync(join(dir, "out"));
  const r = cli(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /::error/);
  assert.match(r.stderr, /::warning::gfs .*after 2 tries/);
  assert.match(r.stderr, /gfs: could not read its latest run, counted as new/);
  assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=true/);
});
test("CLI: a blip on every model is absorbed by the retry: no warning, and with unchanged runs new=false (the gate still saves a build)", () => {
  const dir = sandbox(`const seen = new Set(); globalThis.fetch = async (u) => { globalThis.__calls++; if (!seen.has(u)) { seen.add(u); return { ok: false, status: 502 }; } return { ok: true, status: 200, json: async () => ({ last_run_initialisation_time: ${Date.parse(iso(0)) / 1000} }) }; };`);
  mkdirSync(join(dir, "out"));
  const r = cli(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls(r), 8);
  assert.doesNotMatch(r.stderr, /::warning|::error/);
  assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=false/);
});
test("CLI: healthy and unchanged -> new=false, 4 requests, exit 0 (behaviour unchanged)", () => {
  const dir = sandbox(same); mkdirSync(join(dir, "out"));
  const r = cli(dir);
  assert.equal(r.status, 0); assert.equal(calls(r), 4);
  assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=false/);
});

// ---- the workflow's own check step, run as written ----
const checkStep = wf.jobs.check.steps.find((s) => s.id === "c");
function runCheck(dir, force) {
  mkdirSync(join(dir, "out"), { recursive: true });
  return spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", checkStep.run], { cwd: dir, env: { ...env(dir), FORCE: String(force) }, encoding: "utf8" });
}
test("workflow check step, outage: exits 1 (job red), new=true in the output, model-runs.json written for the artifact", () => {
  const dir = sandbox(`globalThis.fetch = async () => { throw new Error("down"); };`);
  const r = runCheck(dir, false);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=true/);
  assert.ok(existsSync(join(dir, "out/model-runs.json")));
});
test("workflow check step, outage with force=true: still red, still new=true, force line printed", () => {
  const dir = sandbox(`globalThis.fetch = async () => { throw new Error("down"); };`);
  const r = runCheck(dir, true);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /force=true: building regardless/);
});
test("workflow check step, healthy: green; force=true builds regardless, force=false does not", () => {
  let dir = sandbox(same);
  let r = runCheck(dir, false);
  assert.equal(r.status, 0, r.stderr); assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=false/);
  dir = sandbox(same);
  r = runCheck(dir, true);
  assert.equal(r.status, 0, r.stderr); assert.match(readFileSync(join(dir, "gh_out"), "utf8"), /new=false\nnew=true\n/);
});
test("the artifact upload still runs after a failed check step", () => {
  const up = wf.jobs.check.steps.find((s) => /upload-artifact/.test(s.uses ?? ""));
  assert.match(up.if, /!cancelled\(\)/);
});

// ---- job conditions (the expressions evaluated with the values GitHub would give them) ----
function evalIf(expr, { cancelled = false, result, news }) {
  const js = String(expr).replace(/^\$\{\{|\}\}$/g, "").trim()
    .replace(/!cancelled\(\)/g, String(!cancelled)).replace(/\balways\(\)/g, "true")
    .replace(/needs\.check\.outputs\.new/g, JSON.stringify(news ?? "")).replace(/needs\.check\.result/g, JSON.stringify(result));
  assert.ok(!/[^\w\s'"&|()=!.]/.test(js), `unexpected characters in ${js}`);
  return Function(`return (${js});`)();
}
test("blend job still runs when the check job failed (outage) or was cut by its limit, and not when new=false or the run is cancelled", () => {
  const b = wf.jobs.blend.if;
  assert.equal(evalIf(b, { result: "success", news: "true" }), true);
  assert.equal(evalIf(b, { result: "success", news: "false" }), false);
  assert.equal(evalIf(b, { result: "failure", news: "true" }), true);
  assert.equal(evalIf(b, { result: "failure", news: "" }), true);
  assert.equal(evalIf(b, { result: "cancelled", news: "" }), true);
  assert.equal(evalIf(b, { result: "success", news: "true", cancelled: true }), false);
  assert.equal(evalIf(b, { result: "skipped", news: "" }), false);
});
test("alert-check fires for a failed or cancelled check job and for nothing else; it can write issues and shares the issue title", () => {
  const a = wf.jobs["alert-check"];
  assert.equal(a.needs, "check"); assert.equal(a.permissions.issues, "write");
  for (const [result, want] of [["failure", true], ["cancelled", true], ["success", false], ["skipped", false]]) assert.equal(evalIf(a.if, { result }), want, result);
  assert.match(a.steps[0].with.script, /Our forecast \(live blend\) fell short/);
  const blendIssue = wf.jobs.blend.steps.find((s) => /Open an issue/.test(s.name));
  assert.match(blendIssue.with.script, /Our forecast \(live blend\) fell short/);
  assert.equal(blendIssue.if.startsWith("failure() || cancelled()"), true);
  assert.equal(wf.jobs.check["timeout-minutes"], 10);
});
