import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parse } from "yaml";
import * as require_zlib from "node:zlib";
import {
  createBudget, jobStart, JOB_START_ENV, SOURCE_CAPS_S, SLOWEST_HEALTHY_S, COLLECT_DEADLINE_S, JOB_LIMIT_S, RESERVE_S, STEP_TIMEOUT_MIN,
  PRIORITY_SOURCE, SOURCE_FLOOR_S, CAP_FACTOR, GRACE_MS, CAP_OVERRIDE_S, requireDeadline,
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
/* The order collect.js runs them (2026-12-21): the paid snapshot, the forecasts that can never be refilled, then the observations a
   later run reads again. A test below reads collect.js and compares. */
const ORDER = ["snow-forecast", "nws", "onthesnow", "snotel", "bc-asws", "eccc-daily", "slf", "amedas", "cocorahs", "snodas"];
const INCIDENT = "50684163912";

/* ---------------- the numbers: derived from the fixture, not typed in ---------------- */

const healthyMax = {};
for (const r of FIX) for (const [n, s] of Object.entries(r.sources)) if (s.ok && s.seconds != null) healthyMax[n] = Math.max(healthyMax[n] ?? 0, s.seconds);

test("fixture: 48 real runs; the table in deadline.js is the slowest healthy run per source; caps are 1.5x (floor 180 s)", () => {
  assert.equal(FIX.length, 48);
  assert.deepEqual(SLOWEST_HEALTHY_S, healthyMax, "SLOWEST_HEALTHY_S must equal the fixture (refresh both together)");
  for (const n of ORDER.slice(1)) assert.equal(SOURCE_CAPS_S[n], CAP_OVERRIDE_S[n] ?? Math.max(SOURCE_FLOOR_S, Math.ceil(CAP_FACTOR * healthyMax[n])), n);
  assert.ok(!(PRIORITY_SOURCE in SOURCE_CAPS_S));
  assert.equal(PRIORITY_SOURCE, ORDER[0]);
  console.log("  [caps] " + ORDER.slice(1).map((n) => `${n} ${healthyMax[n]}->${SOURCE_CAPS_S[n]} s`).join(", ") + `; snow-forecast ${healthyMax["snow-forecast"]} s (slowest healthy) is capped only by the deadline`);
});

test("arithmetic: the deadline (from the JOB start), the step backstop and the job limit leave room for Package/upload/alert on every path", () => {
  assert.equal(JOB_LIMIT_S, wf.jobs.archive["timeout-minutes"] * 60);
  const collect = step(/^Collect$/);
  assert.equal(collect["timeout-minutes"], STEP_TIMEOUT_MIN);
  // measured over the 48 real runs: set-up before Collect <= 28 s, everything after Collect <= 19 s (log timestamps)
  const setup = 28, post = 19, setupAllowed = 120, postAllowed = 5 * 60;
  // path A: the process ends itself. The clock started at the job start, so set-up time does not add to it.
  const processEnd = COLLECT_DEADLINE_S + GRACE_MS / 1000 + 2;                           // the deadline fires, one aborted source gets its grace
  // path B: the process is itself stuck and the step backstop kills it (the clock of the step starts after set-up)
  const backstopEnd = setupAllowed + STEP_TIMEOUT_MIN * 60;
  console.log(`  [job] limit ${JOB_LIMIT_S} s; deadline ${COLLECT_DEADLINE_S} s from the job start (reserve ${RESERVE_S} s); A (process ends itself): ${COLLECT_DEADLINE_S} + ${GRACE_MS / 1000} grace + 2 = ${processEnd} s, then ${postAllowed} s allowed for the steps after Collect (seen ${post}) = ${processEnd + postAllowed} s; B (backstop): set-up ${setupAllowed} s allowed (seen ${setup}) + ${STEP_TIMEOUT_MIN * 60} = ${backstopEnd} s, + ${postAllowed} = ${backstopEnd + postAllowed} s; B stays under ${JOB_LIMIT_S} s while set-up < ${JOB_LIMIT_S - postAllowed - STEP_TIMEOUT_MIN * 60} s`);
  assert.ok(processEnd + postAllowed < JOB_LIMIT_S);
  assert.ok(backstopEnd + postAllowed < JOB_LIMIT_S);
  assert.ok(processEnd < STEP_TIMEOUT_MIN * 60, "the process ends itself before the step backstop even with no set-up time");
  assert.equal(RESERVE_S, 600);
});

test("jobStart(): unset = no deadline at all (other workflows); valid = the job's clock; unusable = loud problem, still limited, from now", () => {
  const now = 1_800_000_000_000;
  assert.deepEqual(jobStart({}, now), { limited: false, startMs: now, anchor: "none", problem: null });
  const ok = jobStart({ [JOB_START_ENV]: String(now / 1000 - 28) }, now);
  assert.equal(ok.limited, true); assert.equal(ok.anchor, "job"); assert.equal(ok.startMs, now - 28_000); assert.equal(ok.problem, null);
  for (const bad of ["abc", "-5", String(now / 1000 + 600), String(now / 1000 - 4000), "1.5e9"]) {
    const r = jobStart({ [JOB_START_ENV]: bad }, now);
    assert.equal(r.limited, true, bad); assert.equal(r.anchor, "collect", bad); assert.equal(r.startMs, now); assert.match(r.problem, /not a usable job start time/, bad);
  }
  // a budget on that clock: set-up time is already spent
  let t = now; const b = createBudget({ now: () => t, startMs: ok.startMs });
  assert.equal(b.remainingMs(), (COLLECT_DEADLINE_S - 28) * 1000);
  const none = createBudget({ now: () => t, limited: false });
  assert.equal(none.capMsFor("snow-forecast"), Infinity); assert.equal(none.capMsFor("open-meteo-ensemble"), Infinity); assert.equal(none.expired(), false);
});

test("archive.yml: the FIRST step of the archive job records the job start in GITHUB_ENV (shell: bash), before checkout and npm ci", () => {
  const first = steps[0];
  assert.match(first.name, /job start/i); assert.equal(first.shell, "bash");
  assert.match(first.run, /ARCHIVE_JOB_START_EPOCH=\$\(date -u \+%s\)" >> "\$GITHUB_ENV"/);
  assert.ok(steps.indexOf(first) < steps.findIndex((x) => /checkout/.test(x.uses ?? "")));
  assert.ok(steps.indexOf(first) < steps.findIndex((x) => x.run === "npm ci"));
  const sb = sandbox();
  const r = runStep(first, sb);
  assert.equal(r.status, 0, r.stderr);
  const env = readFileSync(join(sb.dir, "gh_env"), "utf8");
  const m = env.match(/^ARCHIVE_JOB_START_EPOCH=(\d+)$/m);
  assert.ok(m && Math.abs(Number(m[1]) - Date.now() / 1000) < 30, env);
  assert.equal(JOB_START_ENV, "ARCHIVE_JOB_START_EPOCH");
});

test("collect.js really starts its clock at the job: a Collect started 100 s after the job start records it and has 100 s less", () => {
  const out = mkdtempSync(join(tmpdir(), "arch-collect-"));
  const r = spawnSync(process.execPath, [new URL("../scripts/archive/collect.js", import.meta.url).pathname, out], {
    env: { ...process.env, ONLY_SOURCES: "none-such", [JOB_START_ENV]: String(Math.floor(Date.now() / 1000) - 100) }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /deadline: 3000 s from the job start; 10\d s already used before Collect/);
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  assert.equal(m.collect.deadlineAnchor, "job"); assert.ok(m.collect.usedBeforeCollectSeconds >= 99 && m.collect.usedBeforeCollectSeconds <= 105);
  const none = spawnSync(process.execPath, [new URL("../scripts/archive/collect.js", import.meta.url).pathname, mkdtempSync(join(tmpdir(), "arch-collect-"))],
    { env: { ...process.env, ONLY_SOURCES: "none-such", [JOB_START_ENV]: "" }, encoding: "utf8", timeout: 60_000 });
  assert.match(none.stderr, /deadline: none \(not the archive job\)/);
});

test("ensembles-om.yml and blend.yml (they run collect.js too, ~85 min paced) get NO deadline and no 180 s floor cap", () => {
  for (const f of ["ensembles-om.yml", "blend.yml"]) {
    const raw = read(`../.github/workflows/${f}`);
    assert.doesNotMatch(raw, /ARCHIVE_JOB_START_EPOCH/, f);
  }
  const b = createBudget({ ...(({ limited, startMs }) => ({ limited, startMs }))(jobStart({}, Date.now())) });
  assert.equal(b.capMsFor("open-meteo-ensemble"), Infinity);
  assert.equal(capSecondsOf("open-meteo-ensemble"), 180, "in the archive job an unknown source would get the floor: that is why other jobs must run unlimited");
});
function capSecondsOf(n) { return CAP_OVERRIDE_S[n] ?? Math.max(SOURCE_FLOOR_S, Math.ceil(CAP_FACTOR * (SLOWEST_HEALTHY_S[n] ?? 0))); }

test("collect.js runs the sources in the deadline order: Snow-Forecast, then NWS and OnTheSnow (cannot be refilled), then the refillable observations", () => {
  const calls = [...read("../scripts/archive/collect.js").matchAll(/await run\("([a-z-]+)"/g)].map((m) => m[1]).filter((n) => !n.startsWith("open-meteo"));
  assert.deepEqual(calls, ORDER);
});

/* ---------------- REPLAY: real durations through the real budget code on a fake clock ---------------- */

const mulberry = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/* One run on a fake clock. A healthy source (ok, duration known) takes its real time, split into `splits` random pieces with the
   budget asked at every piece boundary. A failed or unknown source takes min(its real time, its cap) - exactly what the new
   code does to it (aborts it); an unknown time is the run's leftover shared among the unknown sources. */
function replay(run, { scale = 1, splits = 1, rnd = Math.random, setupS = 0, sfSeconds = null } = {}) {
  let t = setupS * 1000;                    // the job clock: set-up has already used setupS when Collect starts
  const b = createBudget({ now: () => t, startMs: 0 });
  const known = ORDER.reduce((s, n) => s + (run.sources[n]?.seconds ?? 0), 0);
  const unknown = ORDER.filter((n) => run.sources[n] && run.sources[n].seconds == null);
  const leftover = Math.max(0, run.collectSeconds - known) / Math.max(1, unknown.length);
  const out = { cut: [], margins: [], endS: 0, aborted: [] };
  for (const n of ORDER) {
    const s = run.sources[n];
    if (!s) continue;
    const healthy = s.ok && s.seconds != null;
    const want = ((n === PRIORITY_SOURCE && sfSeconds != null ? sfSeconds : s.seconds) ?? leftover) * (n === PRIORITY_SOURCE ? 1 : scale) * 1000;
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
    const r = replay(run, { rnd, splits: 1 + Math.floor(rnd() * 40), setupS: 28 });   // 28 s = the slowest set-up seen
    assert.deepEqual(r.cut, [], `${run.id} (${run.conclusion}): healthy source cut: ${r.cut.join("; ")}`);
    for (const m of r.margins) if (m.marginS < tight.marginS) tight = { ...m, run: run.id };
    if (run.conclusion === "success") { healthyRuns++; const gapS = COLLECT_DEADLINE_S - r.endS; if (gapS < tightEnd.gapS) tightEnd = { gapS, run: run.id, endS: r.endS }; }
  }
  assert.ok(healthyRuns >= 30);
  console.log(`  [replay] ${FIX.length} runs (${healthyRuns} green); no healthy source cut. Tightest cap margin: ${tight.n} in run ${tight.run}, ${tight.marginS} s to spare. Slowest green run ends at ${tightEnd.endS} s of ${COLLECT_DEADLINE_S} s (run ${tightEnd.run}): ${tightEnd.gapS} s (${(tightEnd.gapS / 60).toFixed(1)} min) to spare.`);
  assert.ok(tight.marginS >= 25, `cap margin ${tight.marginS} s`);
  assert.ok(tightEnd.gapS >= 300);
});

test("REPLAY: 2000 random splits of every run's clock ticks (and 0-120 s of set-up) never change the verdict", () => {
  const rnd = mulberry(11);
  for (let i = 0; i < 2000; i++) {
    const run = FIX[i % FIX.length];
    const r = replay(run, { rnd, splits: 1 + Math.floor(rnd() * 200), setupS: Math.floor(rnd() * 121) });   // set-up 0..120 s (28 s seen)
    assert.deepEqual(r.cut, [], `${run.id}`);
  }
});

test("REPLAY: how much slower than ever seen could the public sources be before a healthy run is cut (sensitivity)", () => {
  const first = new Map();
  for (const scale of [1, 1.25, 1.4, 1.5, 2]) {
    const cutRuns = FIX.filter((r) => replay(r, { scale, setupS: 28 }).cut.length).map((r) => r.id);
    first.set(scale, cutRuns.length);
    if (scale <= 1.4) assert.equal(cutRuns.length, 0, `scale ${scale}: ${cutRuns}`);
  }
  console.log(`  [sensitivity] every public source x1 / 1.25 / 1.4 / 1.5 / 2 of its real time: runs with a healthy source cut = ${[...first.values()].join(" / ")} (x1.5 = exactly the cap for the slowest ones)`);
});

test("REPLAY: a SLOW Snow-Forecast (2160 s, the slowest healthy ever) in every one of the 48 runs: NWS and OnTheSnow still run, completely, in every run", () => {
  const rnd = mulberry(23);
  const cutOther = new Map();
  for (const run of FIX) for (let k = 0; k < 2000 / FIX.length + 1; k++) {
    const r = replay(run, { rnd, splits: 1 + Math.floor(rnd() * 200), setupS: Math.floor(rnd() * 121), sfSeconds: 2160 });
    for (const x of r.cut) {
      const n = x.split(":")[0].split(" ")[0];
      assert.ok(n !== "nws" && n !== "onthesnow" && n !== "snow-forecast", `${run.id}: ${x}`);
      cutOther.set(n, (cutOther.get(n) ?? 0) + 1);
    }
    const nws = r.margins.find((m) => m.n === "nws"), ots = r.margins.find((m) => m.n === "onthesnow");
    if (run.sources.nws?.ok) assert.ok(nws && nws.marginS > 0, `${run.id} nws did not fit`);
    if (run.sources.onthesnow?.ok) assert.ok(ots && ots.marginS > 0, `${run.id} onthesnow did not fit`);
  }
  console.log(`  [slow-sf] Snow-Forecast 2160 s + 0-120 s set-up, ${FIX.length} runs x ~42 splits: NWS and OnTheSnow never cut. Refillable sources cut (count of run-replays): ${JSON.stringify(Object.fromEntries(cutOther))}`);
  // the arithmetic, exactly. At the slowest REAL durations of both (NWS 462 s + OnTheSnow 311 s) and the set-up seen at most (28 s):
  const left28 = COLLECT_DEADLINE_S - 28 - 2160, left120 = COLLECT_DEADLINE_S - 120 - 2160;
  const need = SLOWEST_HEALTHY_S.nws + SLOWEST_HEALTHY_S.onthesnow;
  console.log(`  [slow-sf] left after set-up 28 s + SF 2160 s: ${left28} s vs NWS ${SLOWEST_HEALTHY_S.nws} + OnTheSnow ${SLOWEST_HEALTHY_S.onthesnow} = ${need} s (${left28 - need} s spare). With 120 s of set-up (4x the worst seen): ${left120} s, ${left120 - need} s. Both at their CAPS (${SOURCE_CAPS_S.nws} + ${SOURCE_CAPS_S.onthesnow} = ${SOURCE_CAPS_S.nws + SOURCE_CAPS_S.onthesnow} s) would not fit: a stalled NWS is cut at its cap and OnTheSnow still gets what is left`);
  assert.ok(left28 >= need);
});

test("REPLAY the 2026-12-20 incident (run 50684163912): ECCC stopped at its cap (300 s), Collect ends ~32 min, not 54", () => {
  const run = FIX.find((r) => r.id === INCIDENT);
  assert.ok(run && run.sources["eccc-daily"].seconds === 1641 && run.collectSeconds === 3248);
  const r = replay(run, { setupS: 28 });
  assert.deepEqual(r.cut, []);
  assert.ok(r.aborted.some((a) => /^eccc-daily: 1641 s -> stopped at 300 s/.test(a)), r.aborted.join(";"));
  console.log(`  [incident] ${INCIDENT}: was ${run.collectSeconds} s of the 3600 s job; with the caps: ${r.endS} s (${r.aborted.join("; ")})`);
  assert.ok(r.endS < 2100, `${r.endS}`);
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

/* ---------------- Collect killed while the paid source runs (2026-12-21 review) ---------------- */

const killedSf = { runId: "2026-12-21T0000Z-1", sources: {}, collect: { complete: false, running: "snow-forecast" } };
function ghSandbox(manifest, runs = { workflow_runs: [] }) {
  const sb = sandbox({ "out/manifest.json": JSON.stringify(manifest) });
  sb.fake("gh", `echo "gh $*" >> ${sb.dir}/calls.log\nif [ "$1" = api ]; then cat <<'EOF2'\n${JSON.stringify(runs)}\nEOF2\nfi`);
  return sb;
}
const retryStep = () => step(/^Start a later Snow-Forecast retry/);
const retried = (r) => /gh workflow run archive\.yml/.test(r.calls);

test("retry: Collect killed while the paid source ran (no entry for it, running=snow-forecast) is a FAILED paid pass and starts the existing retry", () => {
  const r = runStep(retryStep(), ghSandbox(killedSf), { CUR: "0", SELF: "1", REPO: "o/r", GH_TOKEN: "x" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(retried(r), r.calls); assert.match(r.calls, /retry_attempt=1/);
  assert.match(r.stdout, /status in this pass: killed/);
  assert.equal(retryStep().shell, "bash");
});

test("retry: the same caps and guards apply to a killed paid pass (2 retries at most; never displaces a waiting run)", () => {
  assert.match(retryStep().if, /fromJSON\(inputs\.retry_attempt \|\| '0'\) < 2/);
  assert.match(retryStep().if, /steps\.collect\.outcome == 'failure'/);
  const waiting = runStep(retryStep(), ghSandbox(killedSf, { workflow_runs: [{ id: 5, status: "queued" }] }), { CUR: "0", SELF: "1", REPO: "o/r", GH_TOKEN: "x" });
  assert.ok(!retried(waiting)); assert.match(waiting.stdout, /::error::Snow-Forecast retry NOT started/);
  // retry number 1 starts retry 2; the `if` (CUR < 2) is what stops 2 -> 3, asserted above on the real condition
  assert.match(runStep(retryStep(), ghSandbox(killedSf), { CUR: "1", SELF: "1", REPO: "o/r", GH_TOKEN: "x" }).calls, /retry_attempt=2/);
  // killed in ANOTHER source with the paid source finished: no paid re-scrape
  for (const m of [{ runId: "x", sources: { "snow-forecast": { ok: true, attempt: { status: "ok" } } }, collect: { complete: false, running: "eccc-daily" } },
                   { runId: "x", sources: {}, collect: { complete: false, running: "snotel" } },
                   { runId: "x", sources: {}, collect: { complete: true, running: null } }]) {
    const r = runStep(retryStep(), ghSandbox(m), { CUR: "0", SELF: "1", REPO: "o/r", GH_TOKEN: "x" });
    assert.ok(!retried(r), JSON.stringify(m));
  }
});

test("Package after a killed paid source: its raw page files are KEPT and tarred, its unfinished rows file is dropped, .part and bad gzip files go, nothing names the paid source in an annotation", () => {
  const pkg = step(/^Package raw files/);
  assert.equal(pkg.shell, "bash");
  const { gzipSync } = require_zlib;
  const good = gzipSync("<html>page</html>");
  const sb = sandbox({ "archive/dictionary.yaml": "x: 1\n", "out/manifest.json": JSON.stringify(killedSf) });
  mkdirSync(join(sb.dir, "out/raw/snow-forecast"), { recursive: true }); mkdirSync(join(sb.dir, "out/rows"), { recursive: true });
  writeFileSync(join(sb.dir, "out/raw/snow-forecast/a-top.html.gz"), good);
  writeFileSync(join(sb.dir, "out/raw/snow-forecast/b-mid.html.gz"), good);
  writeFileSync(join(sb.dir, "out/raw/snow-forecast/c-bot.html.gz.part"), good.subarray(0, 8));
  writeFileSync(join(sb.dir, "out/raw/snow-forecast/d-bad.html.gz"), good.subarray(0, 8));
  writeFileSync(join(sb.dir, "out/rows/snow-forecast.ndjson.gz"), "TRUNCATED");
  // real to_parquet.py behaviour on no rows: exits with "no rows converted"
  sb.fake("python3", `echo "python3 $*" >> ${sb.dir}/calls.log\necho "no rows converted" >&2\nexit 1`);
  const r = runStep(pkg, sb, { RUNNER_TEMP: sb.dir });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(existsSync(join(sb.dir, "out/raw/snow-forecast/a-top.html.gz")) && existsSync(join(sb.dir, "out/raw/snow-forecast/b-mid.html.gz")), "complete raw pages kept");
  assert.ok(!existsSync(join(sb.dir, "out/raw/snow-forecast/c-bot.html.gz.part")) && !existsSync(join(sb.dir, "out/raw/snow-forecast/d-bad.html.gz")), ".part and non-gzip files removed");
  assert.ok(!existsSync(join(sb.dir, "out/rows/snow-forecast.ndjson.gz")), "unfinished rows dropped");
  const tar = join(sb.dir, "up/raw/source=snow-forecast/date=2026-12-21/2026-12-21T0000Z-1.tar");
  assert.ok(existsSync(tar), "raw tar built for upload");
  const listing = spawnSync("tar", ["-tf", tar], { encoding: "utf8" }).stdout;
  assert.match(listing, /a-top\.html\.gz/); assert.match(listing, /b-mid\.html\.gz/); assert.doesNotMatch(listing, /part|d-bad/);
  assert.ok(existsSync(join(sb.dir, "up/runs/2026-12-21T0000Z-1.json")), "manifest goes up too");
  for (const line of r.stdout.split("\n").filter((l) => l.startsWith("::"))) assert.doesNotMatch(line, /snow[\s_-]*forecast/i, line);
  assert.match(r.stdout, /::warning::the paid source was killed mid-run/);
  assert.match(r.stdout, /::warning::no rows were converted \(Collect was killed while the paid source ran\)/);
});

test("Package: 'no rows converted' still FAILS the step when the paid source was not killed (a 0-row run stays red), and any other to_parquet error always fails", () => {
  const pkg = step(/^Package raw files/);
  const mk = (manifest, msg) => { const sb = sandbox({ "archive/dictionary.yaml": "x: 1\n", "out/manifest.json": JSON.stringify(manifest), "out/rows/nws.ndjson.gz": "x" });
    sb.fake("python3", `echo "${msg}" >&2\nexit 1`); return sb; };
  const zero = runStep(pkg, mk({ runId: "2026-12-21T0000Z-1", sources: { nws: { ok: true } }, collect: { complete: true } }, "no rows converted"), { RUNNER_TEMP: tmpdir() });
  assert.notEqual(zero.status, 0);
  const other = mk(killedSf, "duckdb exploded");
  mkdirSync(join(other.dir, "out/raw/snow-forecast"), { recursive: true });
  const o = runStep(pkg, other, { RUNNER_TEMP: tmpdir() });
  assert.notEqual(o.status, 0, "a different failure is not swallowed");
});

test("saveRaw is atomic: the real name only ever holds a whole gzip (a kill leaves a .part file)", async () => {
  const { saveRaw } = await import("../scripts/archive/common.js");
  const { gunzipSync } = await import("node:zlib");
  const dir = tmp();
  await saveRaw(`${dir}/p.html.gz`, "hello");
  assert.equal(gunzipSync(readFileSync(`${dir}/p.html.gz`)).toString(), "hello");
  assert.ok(!existsSync(`${dir}/p.html.gz.part`));
});

test("REAL SIGKILL while the paid source is mid-scrape: valid manifest says running=snow-forecast, every raw file under its real name is whole gzip, then Package + alert + retry do the right thing on that very directory", async () => {
  const dir = tmp();
  const script = join(dir, "child.mjs");
  const base = new URL("../scripts/archive/", import.meta.url).href;
  writeFileSync(script, `
    import { createRunner } from "${base}run-sources.js";
    import { createBudget } from "${base}deadline.js";
    import { saveRaw } from "${base}common.js";
    const manifest = { runId: "2026-12-21T0000Z-1", sources: {}, collect: { complete: false, running: null } };
    const out = process.argv[2];
    const { run, writeManifest } = createRunner({ outDir: out, manifest, budget: createBudget() });
    await writeManifest();
    await run("snow-forecast", async (sink, rawDir) => {
      for (let i = 0; i < 40; i++) { await saveRaw(rawDir + "/page-" + i + ".html.gz", "<html>" + "x".repeat(200000) + i + "</html>"); sink.write({ source: "snow-forecast", kind: "forecast", variable: "snow", value: i }); if (i === 5) console.log("MID"); }
      await new Promise(() => {});
    });
  `);
  const out = join(dir, "out");
  mkdirSync(out);
  const child = spawn(process.execPath, [script, out], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => child.stdout.on("data", (d) => { if (String(d).includes("MID")) resolve(); }));
  child.kill("SIGKILL");
  await new Promise((r) => child.on("exit", r));
  const m = readManifest(out);
  assert.equal(m.collect.complete, false); assert.equal(m.collect.running, "snow-forecast"); assert.equal(m.sources["snow-forecast"], undefined);
  // every file under its real name is a whole gzip
  const { readdirSync } = await import("node:fs");
  const files = readdirSync(`${out}/raw/snow-forecast`);
  assert.ok(files.filter((f) => f.endsWith(".html.gz")).length >= 6);
  for (const f of files.filter((x) => x.endsWith(".html.gz"))) assert.equal(spawnSync("gzip", ["-t", `${out}/raw/snow-forecast/${f}`]).status, 0, f);
  // the workflow's own Package step, on that directory
  writeFileSync(join(dir, "gh_out"), ""); writeFileSync(join(dir, "gh_sum"), "");
  mkdirSync(join(dir, "archive"), { recursive: true }); writeFileSync(join(dir, "archive/dictionary.yaml"), "x: 1\n");
  mkdirSync(join(dir, "bin")); const fake = (n, b) => { writeFileSync(join(dir, "bin", n), `#!/bin/bash\n${b}\n`); chmodSync(join(dir, "bin", n), 0o755); };
  fake("python3", `echo "no rows converted" >&2; exit 1`);
  const sb = { dir, fake };
  const pk = runStep(step(/^Package raw files/), sb, { RUNNER_TEMP: dir });
  assert.equal(pk.status, 0, pk.stderr + pk.stdout);
  const tarList = spawnSync("tar", ["-tf", join(dir, "up/raw/source=snow-forecast/date=2026-12-21/2026-12-21T0000Z-1.tar")], { encoding: "utf8" }).stdout;
  assert.ok(tarList.split("\n").filter((l) => /page-\d+\.html\.gz$/.test(l)).length >= 6, "the saved pages are in the upload");
  assert.ok(!existsSync(join(out, "rows/snow-forecast.ndjson.gz")));
  // the alert and the retry decision read the same manifest
  const alert = spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/archive/alert-text.js"), `${out}/manifest.json`], { env: { ...process.env, RUN_URL: "https://x/1" }, encoding: "utf8" });
  assert.match(alert.stdout, /The paid source FAILED: Collect was killed/); assert.match(alert.stdout, /cannot be refilled later \(the paid source\)/); assert.doesNotMatch(alert.stdout, /snow[\s_-]*forecast/i);
  fake("gh", `echo "gh $*" >> ${dir}/calls.log\nif [ "$1" = api ]; then echo '{"workflow_runs":[]}'; fi`);
  const rt = runStep(retryStep(), sb, { CUR: "0", SELF: "1", REPO: "o/r", GH_TOKEN: "x" });
  assert.ok(retried(rt), rt.stdout + rt.stderr);
});

test("workflow YAML parses and no ${{ }} contains arithmetic", () => {
  const raw = read("../.github/workflows/archive.yml");
  for (const m of raw.matchAll(/\$\{\{([^}]*)\}\}/g)) assert.doesNotMatch(m[1], /[^=!<>]\s[-+*/]\s|\s%\s/, `arithmetic in \${{ ${m[1]} }}`);
});

/* ---------------- 2026-12-21 follow-ups ---------------- */

test("watchdog contract: the archive job has exactly ONE step named exactly 'Collect' (watchdog.yml matches select(.name==\"Collect\" ...) to tell a run that died in set-up from one that collected)", () => {
  const named = steps.filter((s) => s.name === "Collect");
  assert.equal(named.length, 1, `archive job steps named Collect: ${steps.map((s) => s.name ?? s.uses ?? s.run?.slice(0, 20)).join(" | ")}`);
  assert.equal(steps.filter((s) => /^collect/i.test(s.name ?? "")).length, 1, "no other step whose name starts with Collect (a near-miss rename would be silent)");
  assert.equal(named[0].id, "collect");
  // the watchdog's jq literally contains this name: a rename here must be a rename there
  const wd = parse(read("../.github/workflows/watchdog.yml")).jobs.check.steps.find((x) => x.id === "overdue").run;
  assert.ok(wd.includes('select(.name=="Collect"'), "watchdog.yml classifies by the step name Collect");
});

test("requireDeadline(): flag set + job start missing/unusable = error text; valid = null; flag unset/0 = null (other workflows stay unlimited)", () => {
  const now = 1_800_000_000_000, good = String(now / 1000 - 5);
  const js = (env) => jobStart(env, now);
  const e = (env) => requireDeadline(env, js(env));
  assert.equal(e({ ARCHIVE_DEADLINE_REQUIRED: "1", [JOB_START_ENV]: good }), null);
  assert.match(e({ ARCHIVE_DEADLINE_REQUIRED: "1" }), /ARCHIVE_JOB_START_EPOCH is missing/);
  assert.match(e({ ARCHIVE_DEADLINE_REQUIRED: "1", [JOB_START_ENV]: "" }), /missing/);
  for (const bad of ["abc", "-5", String(now / 1000 + 600), String(now / 1000 - 4000)]) assert.match(e({ ARCHIVE_DEADLINE_REQUIRED: "1", [JOB_START_ENV]: bad }), /unusable/, bad);
  assert.match(e({ ARCHIVE_DEADLINE_REQUIRED: "true" }), /missing/, "a typo in the flag fails closed (required)");
  for (const off of [{}, { ARCHIVE_DEADLINE_REQUIRED: "" }, { ARCHIVE_DEADLINE_REQUIRED: "0" }]) {
    assert.equal(e(off), null); assert.equal(e({ ...off, [JOB_START_ENV]: "abc" }), null, "not required: the old behaviour (loud warning, deadline from Collect)");
  }
});

test("archive.yml sets ARCHIVE_DEADLINE_REQUIRED=1 on the Collect step; ensembles-om.yml and blend.yml never set it", () => {
  assert.equal(step(/^Collect$/).env.ARCHIVE_DEADLINE_REQUIRED, "1");
  for (const f of ["ensembles-om.yml", "blend.yml"]) assert.ok(!/ARCHIVE_DEADLINE_REQUIRED/.test(read(`../.github/workflows/${f}`)), f);
});

test("collect.js with the flag and no usable job start: ::error::, non-zero, BEFORE any source runs (no manifest written); without the flag it still runs unlimited", () => {
  const script = new URL("../scripts/archive/collect.js", import.meta.url).pathname;
  const base = { ...process.env, ONLY_SOURCES: "none-such" }; delete base[JOB_START_ENV]; delete base.ARCHIVE_DEADLINE_REQUIRED;
  for (const [label, env] of [["missing", {}], ["empty", { [JOB_START_ENV]: "" }], ["garbage", { [JOB_START_ENV]: "soon" }], ["future", { [JOB_START_ENV]: String(Math.floor(Date.now() / 1000) + 3600) }]]) {
    const out = mkdtempSync(join(tmpdir(), "arch-req-"));
    const r = spawnSync(process.execPath, [script, out], { env: { ...base, ARCHIVE_DEADLINE_REQUIRED: "1", ...env }, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 1, `${label}: ${r.stderr}`);
    assert.match(r.stdout, /::error title=Archive Collect has no job start time::ARCHIVE_DEADLINE_REQUIRED=1 but ARCHIVE_JOB_START_EPOCH is /, label);
    assert.ok(!existsSync(join(out, "manifest.json")), `${label}: no manifest = nothing ran`);
    assert.ok(!/deadline:/.test(r.stderr), `${label}: stopped before the deadline line`);
  }
  const ok = spawnSync(process.execPath, [script, mkdtempSync(join(tmpdir(), "arch-req-"))], { env: { ...base, ARCHIVE_DEADLINE_REQUIRED: "1", [JOB_START_ENV]: String(Math.floor(Date.now() / 1000) - 10) }, encoding: "utf8", timeout: 60_000 });
  assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stderr, /deadline: 3000 s from the job start/);
  const unl = spawnSync(process.execPath, [script, mkdtempSync(join(tmpdir(), "arch-req-"))], { env: base, encoding: "utf8", timeout: 60_000 });
  assert.equal(unl.status, 0, unl.stderr); assert.match(unl.stderr, /deadline: none/);
});

test("eccc-daily cap is 300 s: above its own retry policy for one stalled station, still capped; every other cap unchanged", () => {
  assert.equal(SOURCE_CAPS_S["eccc-daily"], 300);
  assert.deepEqual(CAP_OVERRIDE_S, { "eccc-daily": 300 });
  // 4 attempts x 30 s per-attempt limit + waits (~138 s seen for one stalled station in total) must fit
  assert.ok(SOURCE_CAPS_S["eccc-daily"] > 4 * ECCC_REQUEST_TIMEOUT_MS / 1000 + 18);
  assert.ok(SOURCE_CAPS_S["eccc-daily"] < 600, "still a short cap: it ran 1641 s unbounded on 2026-12-20");
  for (const n of ORDER.slice(1).filter((n) => n !== "eccc-daily")) assert.equal(SOURCE_CAPS_S[n], Math.max(SOURCE_FLOOR_S, Math.ceil(CAP_FACTOR * healthyMax[n])), n);
});
