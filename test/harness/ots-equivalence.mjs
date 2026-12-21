/* Equivalence harness for the OnTheSnow request log (2026-12-21).
 *
 * Runs the SAME synthetic scenarios against a checkout (`root`) and records everything a request log must never change:
 * the requests (url + options) in order, the pauses in order, the results, the errors, the rows, the raw files, the season.json
 * pieces (out + check), the degraded flags and every log line that is not a new "ots-" line.
 *
 *   node test/harness/ots-equivalence.mjs <baseRoot> <newRoot>     compares two checkouts, prints the differences (exit 1 if any)
 *   node test/harness/ots-equivalence.mjs --write-golden <baseRoot> <file>   records the baseline's trace (test/fixtures/ots-equivalence-golden.json)
 *
 * test/ots-timing.test.js replays the new code against that golden file in CI, so the equivalence outlives the baseline checkout.
 * Layer 1: the season build's OnTheSnow loop, taken as TEXT from <root>/scripts/season/build.js (the real code, not a copy) and run
 *          with the real phase() on a fake clock. Layer 2: the archive pass, real onthesnow.js + common.js fetchText, global fetch faked. */
import { readFileSync, mkdtempSync, writeFileSync, readdirSync, readFileSync as rf, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const imp = (root, rel) => import(pathToFileURL(join(root, rel)).href);

/* ---------- synthetic pages ---------- */
const push = (rows) => `<html><script>self.__next_f.push([1,${JSON.stringify(rows.join("\n") + "\n")}])</script></html>`;
export const skireportPage = (n = 1) => push([`1:${JSON.stringify({ recent: [{ date: "2026-12-19", snow: 2.54 * n }, { date: "2026-12-20", snow: 5.08 }, { date: "2026-12-21", snow: 0 }, { date: "2026-12-18", snow: 1 }], snow: { base: 100, middle: 110, summit: 120, last24: 2, last48: 3, last72: 4 }, depths: { base: 1 }, updatedAt: "2026-12-21T10:00:00Z", recentLastModified: "2026-12-21T09:00:00Z", forecast: [{ date: "2026-12-22", snow: 3 }] })}`]);
export const reviewsPage = () => push([`1:${JSON.stringify({ reportsList: [{ uuid: "u1", date: "2026-12-20T10:00:00Z", body: "Great powder" }] })}`]);
export const BAD_PAGE = "<html>no stream here</html>";

/* ---------- scenario steps: what the Nth request to a URL does ---------- */
const ok = (text, ms = 300) => ({ k: "ok", text, ms });
const slowOk = (text) => ({ k: "ok", text, ms: 15000 });
const timeout = () => ({ k: "timeout" });
const st = (status, ms = 200) => ({ k: "status", status, ms });
const net = () => ({ k: "net" });

/* Layer 1: id -> steps for successive requests of that resort's page. Missing -> ok. */
export const SEASON_SCENARIOS = {
  allOk: {},
  slow200: { a: [slowOk(skireportPage(1))] },
  timeoutBoth: { a: [timeout(), timeout()], c: [timeout(), timeout()] },
  timeoutThenOk: { a: [timeout(), ok(skireportPage(2))], b: [timeout(), ok(skireportPage(3), 19000)] },
  forbidden403: { b: [st(403)], d: [st(403)] },
  http500Twice: { b: [st(500), st(500)] },
  rateLimited429: { b: [st(429)] },
  networkError: { a: [net(), net()], c: [net(), ok(skireportPage(1))] },
  parseFail: { b: [ok(BAD_PAGE)], e: [ok("")] },
  mixed: { a: [timeout(), timeout()], b: [ok(skireportPage(1))], c: [st(403)], d: [timeout(), ok(skireportPage(4))], e: [net(), net()], f: [slowOk(skireportPage(1))] },
  /* each page eats its 2 x 20 s + pauses, so a 360 s phase budget (or whatever the shared deadline leaves) runs out mid-phase */
  deadlineExpiry: Object.fromEntries("abcdefghijklmnopqrstuvwxyz".split("").map((id) => [id, [timeout(), timeout()]])),
  /* the whole build's shared deadline is nearly spent before the phase starts */
  deadlineAlmostSpent: { _totalMs: 25_000, _used: 20_000, a: [timeout(), timeout()], b: [ok(skireportPage(1))] },
  deadlineSpent: { _totalMs: 25_000, _used: 25_000 },
};
const RESORT_IDS = "abcdefghijklmnopqrstuvwxyz".split("");

export function extractLoop(buildSrc) {
  const a = buildSrc.indexOf("  const check = [];");
  const b = buildSrc.indexOf("  /* A resort whose report was not read today");
  if (a < 0 || b < a) throw new Error("cannot find the OnTheSnow loop in build.js");
  return buildSrc.slice(a, b);
}

export async function runSeasonScenario(root, name, plan, { stepSummaryFile } = {}) {
  const { phase, deadline, PHASE_BUDGETS_MS } = await imp(root, "scripts/season/phase.js");
  const { reportedSummary } = await imp(root, "scripts/season/build.js");
  const { createOtsTimer } = await imp(root, "scripts/archive/ots-timing.js").catch(() => ({ createOtsTimer: undefined }));
  const body = extractLoop(readFileSync(join(root, "scripts/season/build.js"), "utf8"));
  const run = new AsyncFunction("phase", "PHASE_BUDGETS_MS", "dl", "resorts", "out", "skireportToRows", "reportedSummary", "now", "createOtsTimer", "console", `${body}\nreturn { check, otsOk, otsTried, otsSkipped, otsBud };`);

  let t = 0, nowReads = 0;
  const clk = { now: () => { nowReads++; return t; }, advance: (ms) => { t += ms; } };
  const ev = [], lines = [];
  const counts = new Map();
  const fetchText = async (url, o) => {
    const id = url.split("/")[3].replace("path-", "");
    const i = counts.get(id) ?? 0; counts.set(id, i + 1);
    const step = (plan[id] ?? [])[i] ?? ok(skireportPage(1));
    ev.push({ ev: "fetch", url, opts: JSON.parse(JSON.stringify(o)), t });
    const cut = (ms) => { if (ms > o.timeoutMs) { clk.advance(o.timeoutMs); const e = new Error(`${url}: The operation was aborted due to timeout`); e.name = "TimeoutError"; throw e; } clk.advance(ms); };
    if (step.k === "timeout") { clk.advance(o.timeoutMs); const e = new Error(`${url}: The operation was aborted due to timeout`); e.name = "TimeoutError"; throw e; }
    if (step.k === "net") { clk.advance(50); throw new Error(`${url}: fetch failed (ECONNRESET)`); }
    cut(step.ms ?? 200);
    if (step.k === "status") {
      if (step.status === 429) { const e = new Error("HTTP 429 (rate limited)"); e.rateLimited = true; throw e; }
      if (step.status >= 500) throw new Error(`${url}: HTTP ${step.status}`);
      return { status: step.status, text: "forbidden" };
    }
    return { status: 200, text: step.text };
  };
  const io = { fetchText, clock: () => t, sleep: async (ms) => { ev.push({ ev: "nap", ms, t }); clk.advance(ms); } };
  const totalMs = plan._totalMs;
  const dl = deadline({ now: clk.now, ...(totalMs ? { totalMs } : {}) });
  if (plan._used) clk.advance(plan._used);
  const wrapped = (n, cap, o) => phase(n, cap, { ...o, now: clk.now, io });
  const resorts = RESORT_IDS.slice(0, name === "deadlineExpiry" ? 26 : 8).map((id) => ({ id, otsPath: `path-${id}`, tz: "America/Denver" }));
  const out = Object.fromEntries(resorts.map((r) => [r.id, { asOf: "2026-12-21", new7Cm: 10 }]));
  const skireportToRows = (text, { resort }) => {
    if (typeof text !== "string" || !text.includes("__next_f")) throw new Error("no RSC stream — the page is not the one we think it is");
    return [{ variable: "reported_daily_snow", value: text.length % 17, valid_start: "2026-12-20T07:00:00.000Z", issued_at: "2026-12-21T09:00:00.000Z" }, { variable: "reported_base_depth", value: resort.id.charCodeAt(0) }];
  };
  const con = { log: (...a) => lines.push(a.join(" ")) };
  const prevSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummaryFile) process.env.GITHUB_STEP_SUMMARY = stepSummaryFile; else delete process.env.GITHUB_STEP_SUMMARY;
  let r, err = null;
  try { r = await run(wrapped, PHASE_BUDGETS_MS, dl, resorts, out, skireportToRows, reportedSummary, new Date("2026-12-21T12:00:00Z"), createOtsTimer, con); }
  catch (e) { err = e.message; }
  finally { if (prevSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY; else process.env.GITHUB_STEP_SUMMARY = prevSummary; }
  return {
    events: ev, endT: t, nowReads, err,
    counters: r ? { ok: r.otsOk, tried: r.otsTried, skipped: r.otsSkipped, timedOut: r.otsBud.timedOut, totalMs: r.otsBud.totalMs } : null,
    seasonPieces: r ? JSON.stringify({ out, check: r.check }) : null,
    lines: lines.filter((l) => !l.startsWith("ots-")),
    otsLines: lines.filter((l) => l.startsWith("ots-")),
  };
}

/* ---------- Layer 2: the archive pass ---------- */
export const ARCHIVE_SCENARIOS = {
  allOk: {},
  slow200: { "a/skireport": [ok(skireportPage(1), 15000)] },
  timeoutThenOk: { "a/skireport": [timeout(), ok(skireportPage(2))], "b/ski-report-reviews": [net(), ok(reviewsPage())] },
  timeoutAllTries: { "a/skireport": [timeout(), timeout(), timeout()], "c/skireport": [net(), net(), net()] },
  forbidden403: { "b/skireport": [st(403)], "c/ski-report-reviews": [st(403)] },
  http500ThenOk: { "a/skireport": [st(500), ok(skireportPage(1))], "b/skireport": [st(502), st(503), st(504)] },
  rateLimited429: { "a/skireport": [st(429), ok(skireportPage(1))] },
  parseFail: { "b/skireport": [ok(BAD_PAGE)], "c/ski-report-reviews": [ok(BAD_PAGE)] },
  capAbort: { _abortAtCall: 5 },
};
export async function runArchiveScenario(root, name, plan) {
  const common = await imp(root, "scripts/archive/common.js");
  const ots = await imp(root, "scripts/archive/onthesnow.js");
  const dir = mkdtempSync(join(tmpdir(), "ots-eq-"));
  const rawDir = join(dir, "raw"), ev = [], lines = [], rowsOut = [];
  const counts = new Map();
  const realFetch = globalThis.fetch, realST = globalThis.setTimeout, realCT = globalThis.clearTimeout, realAT = AbortSignal.timeout;
  const ac = new AbortController();
  let calls = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls++;
    const key = url.replace("https://www.onthesnow.com/path-", "");
    const i = counts.get(key) ?? 0; counts.set(key, i + 1);
    const step = (plan[key] ?? [])[i] ?? ok(key.endsWith("reviews") ? reviewsPage() : skireportPage(1));
    ev.push({ ev: "fetch", url, headers: init.headers, hasSignal: !!init.signal });
    if (plan._abortAtCall && calls === plan._abortAtCall) { ac.abort(new Error("source time cap reached")); const e = new Error("This operation was aborted"); e.name = "AbortError"; throw e; }
    if (step.k === "timeout") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
    if (step.k === "net") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    const status = step.k === "status" ? step.status : 200;
    const text = step.k === "ok" ? step.text : "body " + status;
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  globalThis.setTimeout = (fn, ms) => { ev.push({ ev: "pause", ms }); return setImmediate(fn); };
  globalThis.clearTimeout = () => {};
  const prevSummary = process.env.GITHUB_STEP_SUMMARY;
  delete process.env.GITHUB_STEP_SUMMARY;
  const resorts = RESORT_IDS.slice(0, 4).map((id) => ({ id, otsPath: `path-${id}`, tz: "America/Denver" }));
  resorts.splice(2, 0, { id: "nopath", tz: "America/Denver" });
  const sink = { write: (r) => rowsOut.push(r) };
  let result, err = null;
  try {
    const go = () => ots.collect({ resorts, sink, rawDir, fetchedAt: "2026-12-21T12:00:00.000Z", runId: "run-x", log: (s) => lines.push(s) });
    result = await (plan._abortAtCall ? common.sourceContext.run({ signal: ac.signal, source: "onthesnow" }, go) : go());
  } catch (e) { err = e.message; }
  finally { globalThis.fetch = realFetch; globalThis.setTimeout = realST; globalThis.clearTimeout = realCT; AbortSignal.timeout = realAT; if (prevSummary !== undefined) process.env.GITHUB_STEP_SUMMARY = prevSummary; }
  const files = {};
  const walk = (d, rel = "") => { for (const f of readdirSync(d, { withFileTypes: true })) { if (f.isDirectory()) walk(join(d, f.name), `${rel}${f.name}/`); else files[rel + f.name] = createHash("sha256").update(gunzipSync(rf(join(d, f.name)))).digest("hex"); } };
  try { walk(rawDir); } catch { /* no raw dir */ }
  rmSync(dir, { recursive: true, force: true });
  const { timing, ...rest } = result ?? {};
  return { events: ev, err, result: result ? rest : null, timing: timing ?? null, rows: rowsOut, files, lines: lines.filter((l) => !l.startsWith("ots-")), otsLines: lines.filter((l) => l.startsWith("ots-")) };
}

export async function traceAll(root, opts = {}) {
  const season = {}, archive = {};
  for (const [n, p] of Object.entries(SEASON_SCENARIOS)) season[n] = await runSeasonScenario(root, n, p, opts);
  for (const [n, p] of Object.entries(ARCHIVE_SCENARIOS)) archive[n] = await runArchiveScenario(root, n, p);
  return { season, archive };
}
/* Only what must be identical; the new ots- lines and the timing object are compared elsewhere. */
export const comparable = (t) => JSON.parse(JSON.stringify(t, (k, v) => (k === "otsLines" || k === "timing" ? undefined : v)));

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2);
  if (a[0] === "--write-golden") {
    writeFileSync(a[2], JSON.stringify(comparable(await traceAll(a[1])), null, 1) + "\n");
    console.log(`golden trace of ${a[1]} written to ${a[2]}`);
  } else {
    const [base, next] = a;
    const sum = join(mkdtempSync(join(tmpdir(), "ots-eq-sum-")), "summary.md");
    writeFileSync(sum, "");
    const A = comparable(await traceAll(base)), B = comparable(await traceAll(next, { stepSummaryFile: sum }));
    let bad = 0, n = 0;
    for (const layer of ["season", "archive"]) for (const s of Object.keys(A[layer])) { n++; const same = JSON.stringify(A[layer][s]) === JSON.stringify(B[layer][s]); if (!same) bad++; console.log(`${same ? "SAME" : "DIFF"}  ${layer}/${s}  (${A[layer][s].events.length} events)`); }
    console.log(bad ? `${bad} of ${n} scenarios differ` : `all ${n} scenarios identical`);
    process.exit(bad ? 1 : 0);
  }
}
