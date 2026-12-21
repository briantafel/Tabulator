import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parse } from "yaml";
import {
  createBudget, SOURCE_CAPS_S, SLOWEST_HEALTHY_S, COLLECT_DEADLINE_S, JOB_LIMIT_S, RESERVE_S, STEP_TIMEOUT_MIN,
  PRIORITY_SOURCE, SOURCE_FLOOR_S, CAP_FACTOR, GRACE_MS,
} from "../scripts/archive/deadline.js";
import { createRunner } from "../scripts/archive/run-sources.js";
import { fetchText, sleep, sourceContext, rowSink } from "../scripts/archive/common.js";
import * as sf from "../scripts/archive/snow-forecast.js";
import { fetchDaily, ECCC_REQUEST_TIMEOUT_MS } from "../scripts/archive/eccc-daily.js";

/* Collect's time limits (scripts/archive/deadline.js, run-sources.js) and the workflow steps that depend on them.
 * REAL durations: test/fixtures/archive-collect-durations.json (every archive run 2026-12-06..20). Nothing here touches the
 * network or any real source. */

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const FIX = JSON.parse(read("./fixtures/archive-collect-durations.json")).runs;
const wf = parse(read("../.github/workflows/archive.yml"));
const steps = wf.jobs.archive.steps;
const step = (re) => steps.find((s) => re.test(s.name ?? ""));
const ORDER = ["snow-forecast", "snotel", "bc-asws", "eccc-daily", "slf", "amedas", "cocorahs", "snodas", "nws", "onthesnow"];
const INCIDENT = "50684163912";

/* ---------------- the numbers: derived from the fixture, not typed in ---------------- */

const healthyMax = {};
for (const r of FIX) for (const [n, s] of Object.entries(r.sources)) if (s.ok && s.seconds != null) healthyMax[n] = Math.max(healthyMax[n] ?? 0, s.seconds);

test("fixture: 48 real runs; the table in deadline.js is the slowest healthy run per source; caps are 1.5x (floor 180 s)", () => {
  assert.equal(FIX.length, 48);
  assert.deepEqual(SLOWEST_HEALTHY_S, healthyMax, "SLOWEST_HEALTHY_S must equal the fixture (refresh both together)");
  for (const n of ORDER.slice(1)) assert.equal(SOURCE_CAPS_S[n], Math.max(SOURCE_FLOOR_S, Math.ceil(CAP_FACTOR * healthyMax[n])), n);
  assert.ok(!(PRIORITY_SOURCE in SOURCE_CAPS_S));
  assert.equal(PRIORITY_SOURCE, ORDER[0]);
  console.log("  [caps] " + ORDER.slice(1).map((n) => `${n} ${healthyMax[n]}->${SOURCE_CAPS_S[n]} s`).join(", ") + `; snow-forecast ${healthyMax["snow-forecast"]} s (slowest healthy) is capped only by the deadline`);
});

test("arithmetic: the deadline, the step backstop and the job limit leave room for Package/upload/alert", () => {
  assert.equal(JOB_LIMIT_S, wf.jobs.archive["timeout-minutes"] * 60);
  const collect = step(/^Collect$/);
  assert.equal(collect["timeout-minutes"], STEP_TIMEOUT_MIN);
  assert.ok(COLLECT_DEADLINE_S + GRACE_MS / 1000 < STEP_TIMEOUT_MIN * 60, "the process ends itself before the step backstop");
  // measured over the 48 real runs: set-up before Collect <= 28 s, everything after Collect <= 19 s (log timestamps)
  const setup = 28, post = 19, setupAllowed = 120, postAllowed = 5 * 60;
  const normalEnd = setupAllowed + COLLECT_DEADLINE_S + GRACE_MS / 1000 + 2;           // the deadline fires, one aborted source gets its grace
  const backstopEnd = setupAllowed + STEP_TIMEOUT_MIN * 60;                             // the process itself is stuck, the step is killed
  console.log(`  [job] limit ${JOB_LIMIT_S / 60} min; Collect deadline ${COLLECT_DEADLINE_S / 60} min (reserve ${RESERVE_S / 60} min); worst: set-up ${setupAllowed} s (seen ${setup}) + ${COLLECT_DEADLINE_S} + ${GRACE_MS / 1000} grace = ${normalEnd} s, then ${postAllowed} s allowed for the steps after Collect (seen ${post}) = ${normalEnd + postAllowed} s of ${JOB_LIMIT_S}; backstop path ${backstopEnd} + ${postAllowed} = ${backstopEnd + postAllowed} s`);
  assert.ok(normalEnd + postAllowed < JOB_LIMIT_S);
  assert.ok(backstopEnd + postAllowed <= JOB_LIMIT_S);
  assert.equal(RESERVE_S, 600);
});

/* ---------------- REPLAY: real durations through the real budget code on a fake clock ---------------- */

const mulberry = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/* One run on a fake clock. A healthy source (ok, duration known) takes its real time, split into `splits` random pieces with the
   budget asked at every piece boundary. A failed or unknown source takes min(its real time, its cap) - exactly what the new
   code does to it (aborts it); an unknown time is the run's leftover shared among the unknown sources. */
function replay(run, { scale = 1, splits = 1, rnd = Math.random } = {}) {
  let t = 0;
  const b = createBudget({ now: () => t });
  const known = ORDER.reduce((s, n) => s + (run.sources[n]?.seconds ?? 0), 0);
  const unknown = ORDER.filter((n) => run.sources[n] && run.sources[n].seconds == null);
  const leftover = Math.max(0, run.collectSeconds - known) / Math.max(1, unknown.length);
  const out = { cut: [], margins: [], endS: 0, aborted: [] };
  for (const n of ORDER) {
    const s = run.sources[n];
    if (!s) continue;
    const healthy = s.ok && s.seconds != null;
    const want = (s.seconds ?? leftover) * (n === PRIORITY_SOURCE ? 1 : scale) * 1000;
    const cap = b.capMsFor(n);
    if (cap < 1000) { out.aborted.push(`${n}: not run (deadline spent)`); if (healthy) out.cut.push(`${n} not run`); continue; }
    const use = Math.min(want, cap);
    if (healthy) {
      if (want >= cap) out.cut.push(`${n}: needed ${want / 1000} s, cap ${cap / 1000} s`);
      out.margins.push({ n, marginS: (cap - want) / 1000 });
    } else if (want >= cap) out.aborted.push(`${n}: ${Math.round(want / 1000)} s -> stopped at ${Math.round(cap / 1000)} s`);
    // advance in `splits` random pieces, asking the budget at each boundary (the source is never cut while it is under its cap)
    const cuts = Array.from({ length: splits - 1 }, rnd).sort();
    let last = 0;
    for (const c of [...cuts, 1]) {
      t += (c - last) * use; last = c;
      if (healthy && want < cap) assert.ok(!b.expired(), `${run.id} ${n}: deadline hit mid-source`);
    }
  }
  out.endS = t / 1000;
  return out;
}

test("REPLAY: every healthy source of all 48 real runs fits its cap and the deadline; tightest margins printed", () => {
  const rnd = mulberry(7);
  let tight = { marginS: Infinity }, tightEnd = { gapS: Infinity }, healthyRuns = 0;
  for (const run of FIX) {
    const r = replay(run, { rnd, splits: 1 + Math.floor(rnd() * 40) });
    assert.deepEqual(r.cut, [], `${run.id} (${run.conclusion}): healthy source cut: ${r.cut.join("; ")}`);
    for (const m of r.margins) if (m.marginS < tight.marginS) tight = { ...m, run: run.id };
    if (run.conclusion === "success") { healthyRuns++; const gapS = COLLECT_DEADLINE_S - r.endS; if (gapS < tightEnd.gapS) tightEnd = { gapS, run: run.id, endS: r.endS }; }
  }
  assert.ok(healthyRuns >= 30);
  console.log(`  [replay] ${FIX.length} runs (${healthyRuns} green); no healthy source cut. Tightest cap margin: ${tight.n} in run ${tight.run}, ${tight.marginS} s to spare. Slowest green run ends at ${tightEnd.endS} s of ${COLLECT_DEADLINE_S} s (run ${tightEnd.run}): ${tightEnd.gapS} s (${(tightEnd.gapS / 60).toFixed(1)} min) to spare.`);
  assert.ok(tight.marginS >= 25, `cap margin ${tight.marginS} s`);
  assert.ok(tightEnd.gapS >= 300);
});

test("REPLAY: 2000 random splits of every run's clock ticks never change the verdict", () => {
  const rnd = mulberry(11);
  for (let i = 0; i < 2000; i++) {
    const run = FIX[i % FIX.length];
    const r = replay(run, { rnd, splits: 1 + Math.floor(rnd() * 200) });
    assert.deepEqual(r.cut, [], `${run.id}`);
  }
});

test("REPLAY: how much slower than ever seen could the public sources be before a healthy run is cut (sensitivity)", () => {
  const first = new Map();
  for (const scale of [1, 1.25, 1.4, 1.5, 2]) {
    const cutRuns = FIX.filter((r) => replay(r, { scale }).cut.length).map((r) => r.id);
    first.set(scale, cutRuns.length);
    if (scale <= 1.4) assert.equal(cutRuns.length, 0, `scale ${scale}: ${cutRuns}`);
  }
  console.log(`  [sensitivity] every public source x1 / 1.25 / 1.4 / 1.5 / 2 of its real time: runs with a healthy source cut = ${[...first.values()].join(" / ")} (x1.5 = exactly the cap for the slowest ones)`);
});

test("REPLAY the 2026-12-20 incident (run 50684163912): ECCC stopped at its cap, Collect ends ~29 min, not 54", () => {
  const run = FIX.find((r) => r.id === INCIDENT);
  assert.ok(run && run.sources["eccc-daily"].seconds === 1641 && run.collectSeconds === 3248);
  const r = replay(run);
  assert.deepEqual(r.cut, []);
  assert.ok(r.aborted.some((a) => /^eccc-daily: 1641 s -> stopped at 180 s/.test(a)), r.aborted.join(";"));
  console.log(`  [incident] ${INCIDENT}: was ${run.collectSeconds} s of the 3600 s job; with the caps: ${r.endS} s (${r.aborted.join("; ")})`);
  assert.ok(r.endS < 1900);
});

test("the paid source keeps priority: first in the order, capped only by what is left on the deadline", () => {
  let t = 0; const b = createBudget({ now: () => t });
  assert.equal(b.capMsFor("snow-forecast"), COLLECT_DEADLINE_S * 1000);
  assert.equal(b.capMsFor("snotel"), SOURCE_CAPS_S.snotel * 1000);
  t = 2160 * 1000;   // the slowest healthy Snow-Forecast run ever seen
  assert.equal(b.capMsFor("snow-forecast"), (COLLECT_DEADLINE_S - 2160) * 1000);
  t = (COLLECT_DEADLINE_S - 100) * 1000;
  assert.equal(b.capMsFor("snotel"), 100_000, "a public source never gets more than what is left");
  t = COLLECT_DEADLINE_S * 1000 + 1;
  assert.ok(b.expired()); assert.equal(b.capMsFor("nws"), 0);
  const collectSrc = read("../scripts/archive/collect.js");
  const calls = [...collectSrc.matchAll(/await run\("([a-z-]+)"/g)].map((m) => m[1]);
  assert.equal(calls[0], "snow-forecast", "collect.js still runs Snow-Forecast first");
  for (const n of ORDER) assert.ok(calls.includes(n), n);
});

/* ---------------- the runner: caps, atomic manifest after every source, loud records ---------------- */

const tmp = () => mkdtempSync(join(tmpdir(), "arch-run-"));
const newManifest = () => ({ runId: "R", fetchedAt: "x", resorts: 1, sources: {}, collect: { deadlineSeconds: COLLECT_DEADLINE_S, complete: false, running: null } });
const readManifest = (dir) => JSON.parse(readFileSync(`${dir}/manifest.json`, "utf8"));
const row = (i) => ({ source: "x", kind: "observation", variable: "v", value: i });
const never = () => new Promise(() => {});

test("a source past its cap is aborted and recorded as failed with the reason (rows kept, flagged partial); the next source still runs", async () => {
  const dir = tmp(), manifest = newManifest();
  const seen = [];
  const budget = createBudget({ deadlineMs: 5000, capsMs: { hung: 80, ok2: 500 } });
  const { run, writeManifest } = createRunner({ outDir: dir, manifest, budget, graceMs: 20, minRunMs: 1 });
  await writeManifest();
  assert.equal(readManifest(dir).collect.complete, false, "valid manifest from the start");
  await run("hung", async (sink) => { sink.write(row(1)); sink.write(row(2)); await never(); });
  await run("ok2", async (sink) => { seen.push(readManifest(dir)); sink.write(row(3)); return { ok: true }; });
  const m = readManifest(dir);
  assert.equal(m.sources.hung.ok, false);
  assert.equal(m.sources.hung.aborted, true);
  assert.equal(m.sources.hung.partial, true);
  assert.equal(m.sources.hung.rows, 2);
  assert.match(m.sources.hung.error, /aborted: ran past its time cap of \d+ s/);
  assert.equal(m.sources.ok2.ok, true); assert.equal(m.sources.ok2.rows, 1);
  // the manifest on disk while ok2 was running already held hung's record, and said what was running
  assert.equal(seen[0].sources.hung.aborted, true);
  assert.equal(seen[0].collect.running, "ok2");
  assert.equal(readManifest(dir).collect.running, null);
});

test("a cooperating source stops by itself: fetches throw, no retries, pauses end, nothing is left running", async () => {
  const dir = tmp(), manifest = newManifest();
  const budget = createBudget({ deadlineMs: 5000, capsMs: { coop: 80 } });
  const { run } = createRunner({ outDir: dir, manifest, budget, graceMs: 2000, minRunMs: 1 });
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => { calls++; return new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("The operation was aborted")))); };
  try {
    const t0 = Date.now();
    await run("coop", async (sink) => { await fetchText("https://example.invalid/x", { retries: 3, delayMs: 1 }); sink.write(row(1)); return { ok: true }; });
    assert.ok(Date.now() - t0 < 1000, "returned right after the cap, not after the grace period");
  } finally { globalThis.fetch = realFetch; }
  assert.equal(calls, 1, "an aborted fetch is not retried");
  assert.equal(manifest.sources.coop.aborted, true);
  assert.equal(manifest.sources.coop.rows, 0);
  assert.equal(manifest.sources.coop.partial, false, "zero rows is a failure, never data");
});

test("sleep() ends at the cap; outside a source there is no context and nothing changes", async () => {
  const ac = new AbortController();
  const t0 = Date.now();
  const p = sourceContext.run({ signal: ac.signal }, () => sleep(60_000));
  setTimeout(() => ac.abort(new Error("cap")), 20);
  await p;
  assert.ok(Date.now() - t0 < 1000);
  const t1 = Date.now(); await sleep(30); assert.ok(Date.now() - t1 >= 25);
  const realFetch = globalThis.fetch; let init;
  globalThis.fetch = async (u, i) => { init = i; return { status: 200, ok: true, text: async () => "ok" }; };
  try { await fetchText("https://example.invalid/"); } finally { globalThis.fetch = realFetch; }
  assert.equal(init.signal, undefined, "no context, no timeout: no signal (as before)");
});

test("the deadline spent before a source starts: it is recorded as NOT RUN (failed, 0 rows), never skipped silently; Snow-Forecast's own stop is clean", async () => {
  const dir = tmp(), manifest = newManifest();
  const budget = createBudget({ deadlineMs: 150 });
  const { run } = createRunner({ outDir: dir, manifest, budget, graceMs: 50, minRunMs: 1 });
  const res = await run("snow-forecast", (sink, rawDir, { signal }) => sf.collect({
    resorts: [{ id: "r", slugs: ["a", "b"] }], sink, rawDir, fetchedAt: "2026-12-21T00:00:00Z", runId: "R", log: () => {}, signal,
    io: { fetchText: async () => ({ status: 404, text: "" }), sleep: (ms) => sleep(ms + 100) },
  }));
  assert.ok(res, "a stopped Snow-Forecast still hands back its result");
  await new Promise((r) => setTimeout(r, 200));
  await run("nws", async () => { throw new Error("must not run"); });
  const m = readManifest(dir);
  assert.equal(m.sources["snow-forecast"].ok, false);
  assert.equal(m.sources["snow-forecast"].aborted, true);
  assert.match(m.sources["snow-forecast"].attempt.stopped ?? "", /stopped at the collect deadline after \d+ of 6 pages/);
  assert.equal(m.sources.nws.ok, false);
  assert.equal(m.sources.nws.notRun, true);
  assert.match(m.sources.nws.error, /^not run: the collect deadline/);
  assert.equal(m.sources.nws.rows, 0);
  assert.ok(!existsSync(`${dir}/rows/nws.ndjson.gz`), "no empty rows file for a source that never ran");
});

test("Snow-Forecast collect(): an aborted signal stops cleanly, keeps rows, ok=false (so the existing retry rule applies), pages not attempted are said", async () => {
  const ac = new AbortController();
  let n = 0;
  const logs = [];
  const sink = { write() {}, count: 0 };
  const out = await sf.collect({
    resorts: [{ id: "r", slugs: ["a", "b", "c"] }], sink, rawDir: tmp(), fetchedAt: "2026-12-21T00:00:00Z", runId: "R", log: (s) => logs.push(s), signal: ac.signal,
    io: { fetchText: async () => { if (++n === 3) ac.abort(new Error("cap")); return { status: 404, text: "" }; }, sleep: async () => {} },
  });
  assert.equal(out.ok, false);
  assert.equal(out.tried, 3);
  assert.equal(out.attempt.status, "failed");
  assert.match(out.attempt.stopped, /after 3 of 9 pages; 6 not attempted/);
  assert.ok(logs.some((l) => /stopped at the collect deadline/.test(l)));
});

test("a source that throws synchronously is a recorded failure, not a crash of the run", async () => {
  const dir = tmp(), manifest = newManifest();
  const { run } = createRunner({ outDir: dir, manifest, budget: createBudget({ deadlineMs: 5000 }) });
  await run("boom", () => { throw new Error("sync fail"); });
  assert.equal(manifest.sources.boom.ok, false); assert.equal(manifest.sources.boom.error, "sync fail");
});

test("a late write by an aborted source is ignored (no crash, count frozen)", async () => {
  const dir = tmp();
  const sink = await rowSink(`${dir}/x.ndjson.gz`);
  sink.write(row(1)); await sink.close();
  assert.doesNotThrow(() => sink.write(row(2)));
  assert.equal(sink.count, 1);
});

test("KILLED Collect: a SIGKILL in the middle of a source leaves a valid manifest of what completed, marked incomplete", async () => {
  const dir = tmp();
  const script = join(dir, "child.mjs");
  const base = new URL("../scripts/archive/", import.meta.url).href;
  writeFileSync(script, `
    import { createRunner } from "${base}run-sources.js";
    import { createBudget } from "${base}deadline.js";
    const manifest = { runId: "R", sources: {}, collect: { complete: false, running: null } };
    const { run, writeManifest } = createRunner({ outDir: process.argv[2], manifest, budget: createBudget() });
    await writeManifest();
    await run("snow-forecast", async (sink) => { sink.write({ source: "snow-forecast", kind: "forecast", variable: "snow", value: 1 }); return { ok: true, attempt: { status: "ok" } }; });
    await run("eccc-daily", async (sink) => { sink.write({ source: "eccc-daily", kind: "observation", variable: "v", value: 1 }); console.log("MID"); await new Promise(() => {}); });
  `);
  const child = spawn(process.execPath, [script, dir], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => child.stdout.on("data", (d) => { if (String(d).includes("MID")) resolve(); }));
  child.kill("SIGKILL");
  await new Promise((r) => child.on("exit", r));
  const m = readManifest(dir);   // parses: the write is atomic
  assert.equal(m.sources["snow-forecast"].ok, true);
  assert.equal(m.sources["snow-forecast"].rows, 1);
  assert.equal(m.sources["eccc-daily"], undefined, "the source that was running has no entry");
  assert.equal(m.collect.complete, false);
  assert.equal(m.collect.running, "eccc-daily");
});

test("ECCC: every request has a 30 s per-attempt limit (it had none); a stalled source is bounded by its cap too", async () => {
  assert.equal(ECCC_REQUEST_TIMEOUT_MS, 30_000);
  assert.ok(ECCC_REQUEST_TIMEOUT_MS > healthyMax["eccc-daily"], "above the slowest healthy WHOLE source (21 s), so no healthy request can be cut");
  const realTimeout = AbortSignal.timeout, realFetch = globalThis.fetch; const asked = [];
  AbortSignal.timeout = (ms) => { asked.push(ms); return realTimeout.call(AbortSignal, 60_000); };
  globalThis.fetch = async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ features: [] }) });
  try { await fetchDaily("123", "2026-11-01", "2026-12-01"); } finally { AbortSignal.timeout = realTimeout; globalThis.fetch = realFetch; }
  assert.deepEqual(asked, [30_000]);
});

/* ---------------- workflow steps: shell run for real, with fakes ---------------- */

function sandbox(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arch-wf-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  writeFileSync(join(dir, "gh_out"), ""); writeFileSync(join(dir, "gh_sum"), "");
  const fake = (name, body) => { writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, "bin", name), 0o755); };
  fake("sleep", "exit 0");
  return { dir, fake };
}
function runStep(s, sb, env = {}) {
  const e = { ...process.env, GITHUB_ENV: join(sb.dir, "gh_env"), GITHUB_OUTPUT: join(sb.dir, "gh_out"), GITHUB_STEP_SUMMARY: join(sb.dir, "gh_sum"), PATH: `${sb.dir}/bin:${process.env.PATH}`, ...Object.fromEntries(Object.entries(s.env ?? {}).filter(([, v]) => !String(v).includes("${{"))), ...env };
  const r = spawnSync("bash", ["-e", "-c", s.run], { cwd: sb.dir, env: e, encoding: "utf8" });
  return { ...r, out: readFileSync(join(sb.dir, "gh_out"), "utf8"), calls: existsSync(join(sb.dir, "calls.log")) ? readFileSync(join(sb.dir, "calls.log"), "utf8") : "" };
}

test("item 1f: Package and Upload run when Collect was cut (always() + a manifest exists), Upload only after a successful Package; the manifest upload is not duplicated", () => {
  const pkg = step(/^Package raw files/), up = step(/^Upload to R2/), man = step(/^Upload the run manifest/);
  assert.match(pkg.if, /^always\(\)/); assert.match(pkg.if, /hashFiles\('out\/manifest\.json'\) != ''/); assert.match(pkg.if, /steps\.collect\.outcome != 'skipped'/);
  assert.equal(pkg.id, "package");
  assert.match(up.if, /^always\(\) && steps\.package\.outcome == 'success'/);
  assert.equal(steps.filter((s) => /aws s3 cp out\/manifest\.json/.test(s.run ?? "")).length, 1, "the early manifest upload exists once");
  assert.ok(steps.indexOf(man) < steps.indexOf(pkg) && steps.indexOf(pkg) < steps.indexOf(up));
  // a step timeout is a step FAILURE (not a job cancel), and Collect is continue-on-error, so the steps after it run
  const collect = step(/^Collect$/);
  assert.equal(collect["continue-on-error"], true); assert.equal(collect["timeout-minutes"], STEP_TIMEOUT_MIN);
  assert.match(step(/^Start a later Snow-Forecast retry/).if, /steps\.collect\.outcome == 'failure'/);
});

test("item 1f: a Collect that was killed uploads only the sources its manifest lists; the half-written one is dropped, loudly; a finished Collect drops nothing", () => {
  const pkg = step(/^Package raw files/);
  const files = {
    "archive/dictionary.yaml": "x: 1\n",
    "out/rows/snow-forecast.ndjson.gz": "a", "out/rows/eccc-daily.ndjson.gz": "TRUNCATED",
    "out/raw/snow-forecast/p.html.gz": "a", "out/raw/eccc-daily/s.json.gz": "b",
  };
  const mk = (collect) => { const sb = sandbox({ ...files, "out/manifest.json": JSON.stringify({ runId: "2026-12-21T0000Z-1", sources: { "snow-forecast": { ok: true } }, collect }) });
    sb.fake("python3", `echo "python3 $*" >> ${sb.dir}/calls.log; ls ${sb.dir}/out/rows >> ${sb.dir}/calls.log`); return sb; };
  const cut = mk({ complete: false, running: "eccc-daily" });
  const r = runStep(pkg, cut);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /::warning::Collect did not finish/);
  assert.match(r.stdout, /::warning::dropping the unfinished source eccc-daily/);
  assert.ok(!existsSync(join(cut.dir, "out/rows/eccc-daily.ndjson.gz")) && !existsSync(join(cut.dir, "out/raw/eccc-daily")));
  assert.ok(existsSync(join(cut.dir, "out/rows/snow-forecast.ndjson.gz")));
  assert.ok(existsSync(join(cut.dir, "up/raw/source=snow-forecast/date=2026-12-21/2026-12-21T0000Z-1.tar")));
  assert.match(r.calls, /to_parquet\.py out\/rows up\/archive 2026-12-21T0000Z-1 2026-12/);
  for (const complete of [{ complete: true }, undefined]) {
    const done = mk(complete); const d = runStep(pkg, done);
    assert.equal(d.status, 0, d.stderr);
    assert.doesNotMatch(d.stdout, /dropping/);
    assert.ok(existsSync(join(done.dir, "out/rows/eccc-daily.ndjson.gz")), "finished Collect: nothing dropped (old manifests without .collect too)");
  }
});

test("workflow YAML parses and no ${{ }} contains arithmetic", () => {
  const raw = read("../.github/workflows/archive.yml");
  for (const m of raw.matchAll(/\$\{\{([^}]*)\}\}/g)) assert.doesNotMatch(m[1], /[^=!<>]\s[-+*/]\s|\s%\s/, `arithmetic in \${{ ${m[1]} }}`);
});
