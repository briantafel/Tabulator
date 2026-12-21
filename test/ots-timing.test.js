/* OnTheSnow request log (2026-12-21): diagnostic only. Two jobs: (1) the log lines, the summary, the step-summary table and the manifest
   `timing` object say the right thing, never leak, never throw; (2) the logging changes NOTHING a request, a pause, a retry, a row or a
   result does: the new code is replayed on the scenarios of test/harness/ots-equivalence.mjs and must reproduce, byte for byte, the
   trace the code WITHOUT the log produced (test/fixtures/ots-equivalence-golden.json, recorded from origin/main 2d18a78e). */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyError, createOtsTimer } from "../scripts/archive/ots-timing.js";
import { phase } from "../scripts/season/phase.js";
import { fetchText } from "../scripts/archive/common.js";
import { createRunner } from "../scripts/archive/run-sources.js";
import { alertBody } from "../scripts/archive/alert-text.js";
import { traceAll, comparable, SEASON_SCENARIOS, runSeasonScenario, runArchiveScenario, skireportPage } from "./harness/ots-equivalence.mjs";

const ROOT = new URL("../", import.meta.url).pathname;
const LINE = /^ots-try resort=[\w.-]+ page=[\w-]+ try=\d+ outcome=(ok|parse|timeout|network|aborted|skipped_budget|http_\d{3}) status=(\d{3}|-) ms=(\d+|-) bytes=\d+ limit_ms=(\d+|-)$/;
const mk = () => { const lines = []; return { lines, t: createOtsTimer({ label: "t", log: (s) => lines.push(s) }) }; };
const err = (msg, extra = {}) => Object.assign(new Error(msg), extra);

test("classifyError: timeout, network, http status, rate limit, source cap; reads type and status, not text", () => {
  assert.deepEqual(classifyError(err("https://x/y: The operation was aborted due to timeout", { name: "TimeoutError" })), { outcome: "timeout", status: null });
  assert.deepEqual(classifyError(err("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })), { outcome: "timeout", status: null });
  assert.deepEqual(classifyError(err("fetch failed", { cause: { code: "ECONNRESET" } })), { outcome: "network", status: null });
  assert.deepEqual(classifyError(err("https://x/y: HTTP 503")), { outcome: "http_503", status: 503 });
  assert.deepEqual(classifyError(err("HTTP 429 (rate limited)", { rateLimited: true })), { outcome: "http_429", status: 429 });
  assert.deepEqual(classifyError(err("stopped: cap", { sourceAborted: true })), { outcome: "aborted", status: null });
  assert.deepEqual(classifyError(null), { outcome: "network", status: null });
  assert.deepEqual(classifyError({ get message() { throw new Error("boom"); } }), { outcome: "network", status: null });
});

test("one compact line per attempt; the summary counts pages by their final outcome and lists 2nd-try and failed pages", () => {
  const { lines, t } = mk();
  const a = t.hook("alta", "skireport"), b = t.hook("snowbird", "skireport"), c = t.hook("brighton", "skireport"), d = t.hook("solitude", "skireport");
  a({ try: 1, status: 200, ms: 412.4, bytes: 183204, limitMs: 20000 });
  b({ try: 1, error: err("x: The operation was aborted due to timeout", { name: "TimeoutError" }), ms: 20003, limitMs: 20000 });
  b({ try: 2, status: 200, ms: 800, bytes: 1000, limitMs: 20000 });
  c({ try: 1, error: err("x: The operation was aborted due to timeout"), ms: 20001 });
  c({ try: 2, error: err("x: The operation was aborted due to timeout"), ms: 20002 });
  d({ try: 1, status: 403, ms: 150, bytes: 9 });
  assert.equal(lines[0], "ots-try resort=alta page=skireport try=1 outcome=ok status=200 ms=412 bytes=183204 limit_ms=20000");
  assert.equal(lines[1], "ots-try resort=snowbird page=skireport try=1 outcome=timeout status=- ms=20003 bytes=0 limit_ms=20000");
  assert.equal(lines[5], "ots-try resort=solitude page=skireport try=1 outcome=http_403 status=403 ms=150 bytes=9 limit_ms=-");
  for (const l of lines) assert.match(l, LINE);
  assert.equal(lines.length, 6, "exactly one line per attempt");
  t.parseFailed("alta", "skireport");
  assert.match(lines[6], /^ots-try resort=alta page=skireport try=1 outcome=parse status=200 /);
  t.summaryLine();
  const s = t.summary();
  assert.deepEqual(s.outcomes, { parse: 1, ok: 1, timeout: 1, http_403: 1 });   // alta (parse overrides ok), snowbird 2nd try ok, brighton timeout, solitude 403
  assert.equal(s.pages, 4); assert.equal(s.attempts, 6);
  assert.deepEqual(s.secondTry, ["snowbird/skireport(ok)", "brighton/skireport(timeout)"]);
  assert.deepEqual(s.failed, ["alta/skireport(parse)", "brighton/skireport(timeout)", "solitude/skireport(http_403)"]);
  assert.equal(s.maxMs, 20003); assert.equal(s.p50Ms, 800); assert.equal(s.p90Ms, 20003);   // nearest rank over 6 attempts
  const sum = lines.at(-1);
  assert.match(sum, /^ots-summary phase=t pages=4 attempts=6 not_tried=0 http_403=1 ok=1 parse=1 timeout=1 p50_ms=800 p90_ms=20003 max_ms=20003 second_try=\[snowbird\/skireport\(ok\),brighton\/skireport\(timeout\)\] failed=\[/);
});

test("table: top 10 slowest attempts, longest first; manifest timing is small and additive", () => {
  const { t } = mk();
  for (let i = 0; i < 25; i++) t.hook(`r${i}`, "skireport")({ try: 1, status: 200, ms: 100 + i * 10, bytes: 5000 });
  const md = t.markdown();
  const rows = md.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.equal(rows.length, 10);
  assert.match(rows[0], /^\| 1 \| r24 \| skireport \| 1 \| ok \| 200 \| 0\.3 \| - \| 5 \|$/);
  assert.match(md, /^### OnTheSnow requests \(t\)/);
  const m = t.manifest();
  assert.deepEqual(Object.keys(m).sort(), ["attempts", "failed", "maxMs", "notTried", "outcomes", "p50Ms", "p90Ms", "pages", "secondTry", "slowest"]);
  assert.equal(m.slowest.length, 10);
  assert.ok(JSON.stringify(m).length < 4500, `timing object is ${JSON.stringify(m).length} bytes`);
  assert.equal(createOtsTimer({ log: () => {} }).manifest(), undefined, "nothing recorded: no timing key at all");
});

test("long lists are cut, so a bad day cannot bloat the manifest or the issue", () => {
  const { t } = mk();
  for (let i = 0; i < 130; i++) { const h = t.hook(`r${i}`, "skireport"); h({ try: 1, error: err("t", { name: "TimeoutError" }), ms: 20000 }); h({ try: 2, error: err("t", { name: "TimeoutError" }), ms: 20000 }); }
  const m = t.manifest();
  assert.equal(m.failed.length, 21); assert.equal(m.failed.at(-1), "+110 more");
});

test("never leaks: no URL, query, token, cookie, header or body text in any line, table or manifest", () => {
  const { lines, t } = mk();
  const secret = "SECRET-TOKEN-123";
  const nasty = err(`https://www.onthesnow.com/x/skireport?token=${secret}: fetch failed Cookie: sid=${secret} Authorization: Bearer ${secret}`, { name: "TimeoutError", cause: { message: `body ${secret}`, code: "ETIMEDOUT" } });
  t.hook("alta", "skireport")({ try: 1, error: nasty, ms: 5 });
  t.hook("alta", "skireport")({ try: 1, status: 200, ms: 5, bytes: 10, text: secret, headers: { cookie: secret } });
  t.summaryLine();
  const all = JSON.stringify([lines, t.markdown(), t.manifest()]);
  assert.doesNotMatch(all, /SECRET|Bearer|https?:\/\/|Cookie|token/i);
  for (const l of lines.filter((x) => x.startsWith("ots-try"))) assert.match(l, LINE);
  // even a hostile id or page name can only contribute plain characters (no ?, =, :, /, spaces)
  const h = mk();
  h.t.hook("a b?x=1&y=2/../z:w", "skireport?token=1 2")({ try: 1, status: 200, ms: 1, bytes: 1 });
  assert.match(h.lines[0], LINE);
  assert.doesNotMatch(h.lines[0], /[?=&:/ ].*resort=.*[?&:/]/);
});

test("logging never throws and never changes anything: broken log sink, garbage input, broken summary file", () => {
  const t = createOtsTimer({ label: "t", log: () => { throw new Error("sink down"); } });
  const h = t.hook("a", "skireport");
  for (const bad of [undefined, null, 7, "x", { ms: {} }, { error: { get message() { throw new Error("x"); } } }, { status: {}, bytes: -1 }]) assert.doesNotThrow(() => h(bad));
  assert.doesNotThrow(() => t.parseFailed(undefined, null));
  assert.doesNotThrow(() => t.summaryLine());
  assert.doesNotThrow(() => t.markdown());
  assert.doesNotThrow(() => t.writeStepSummary("/nonexistent-dir/x/y", () => { throw new Error("disk full"); }));
  assert.doesNotThrow(() => t.manifest());
  assert.doesNotThrow(() => createOtsTimer({ log: null }).hook("a", "b")({ try: 1, status: 200 }));
});

/* ---- the hooks inside phase.get and fetchText ---- */
const fakeClock = () => { let t = 0; return { now: () => t, advance: (ms) => { t += ms; } }; };
async function phaseRun(steps, { hook, budget = 360_000 } = {}) {
  const c = fakeClock(), calls = [], naps = [];
  const io = { clock: c.now, sleep: async (ms) => { naps.push(ms); c.advance(ms); }, fetchText: async (url, o) => { calls.push({ url, o: { ...o } }); const s = steps[calls.length - 1]; c.advance(s.ms ?? 100); if (s.throw) throw s.throw; return s.res; } };
  const p = phase("onthesnow", budget, { now: c.now, io });
  let res, e = null;
  try { res = await p.get("https://x/a/skireport", hook ? { onAttempt: hook } : {}); } catch (x) { e = x; }
  return { res, e, calls, naps, timedOut: p.timedOut };
}

test("phase.get: one line per attempt (timeout then ok), requests identical with and without the hook; the hook option never reaches the request", async () => {
  const steps = [{ ms: 20000, throw: err("https://x: The operation was aborted due to timeout", { name: "TimeoutError" }) }, { ms: 700, res: { status: 200, text: "hello" } }];
  const { lines, t } = mk();
  const withLog = await phaseRun(steps, { hook: t.hook("alta", "skireport") });
  const without = await phaseRun(steps);
  assert.deepEqual(withLog, { ...without, e: null });
  assert.deepEqual(withLog.calls.map((x) => x.o), [{ timeoutMs: 20000, retries: 0, retry429: false }, { timeoutMs: 20000, retries: 0, retry429: false }]);
  assert.deepEqual(withLog.naps, [2000]);
  assert.deepEqual(lines, ["ots-try resort=alta page=skireport try=1 outcome=timeout status=- ms=20000 bytes=0 limit_ms=20000", "ots-try resort=alta page=skireport try=2 outcome=ok status=200 ms=700 bytes=5 limit_ms=20000"]);
});

test("phase.get: a hook that throws, or rejects, changes nothing: same result on success, same error after two failed tries, same pauses", async () => {
  const boom = () => { throw new Error("hook bug"); };
  const rej = () => Promise.reject(new Error("async hook bug"));
  const okSteps = [{ ms: 300, res: { status: 200, text: "x" } }];
  const failSteps = [{ ms: 20000, throw: err("t1", { name: "TimeoutError" }) }, { ms: 20000, throw: err("t2", { name: "TimeoutError" }) }];
  for (const hook of [boom, rej]) {
    const a = await phaseRun(okSteps, { hook }), b = await phaseRun(okSteps);
    assert.deepEqual(a, b);
    const c = await phaseRun(failSteps, { hook }), d = await phaseRun(failSteps);
    assert.equal(c.e?.message, "t2"); assert.deepEqual({ ...c, e: c.e.message }, { ...d, e: d.e.message });
  }
  await new Promise((r) => setImmediate(r));   // an async hook's rejection was handled (no unhandled rejection kills the run)
});

test("phase.get: 403 returned, 429 never retried, budget spent: each logged or not exactly as it happened", async () => {
  const { lines, t } = mk();
  const r403 = await phaseRun([{ res: { status: 403, text: "no" } }], { hook: t.hook("a", "skireport") });
  assert.equal(r403.res.status, 403);
  const r429 = await phaseRun([{ throw: err("HTTP 429 (rate limited)", { rateLimited: true }) }], { hook: t.hook("b", "skireport") });
  assert.equal(r429.calls.length, 1); assert.equal(r429.naps.length, 0);
  const spent = await phaseRun([], { hook: t.hook("c", "skireport"), budget: 0 });
  assert.equal(spent.calls.length, 0);
  assert.deepEqual(lines.map((l) => l.replace(/ ms=.*/, "")), ["ots-try resort=a page=skireport try=1 outcome=http_403 status=403", "ots-try resort=b page=skireport try=1 outcome=http_429 status=429", "ots-try resort=c page=skireport try=1 outcome=skipped_budget status=-"]);
  assert.match(lines[2], /ms=0 bytes=0 limit_ms=0$/);
  assert.equal(t.summary().notTried, 1, "a page refused because the budget is spent is counted, not invented as a failure of the site");
  assert.equal(t.summary().attempts, 2, "a skipped try is not a request");
});

async function withFetch(steps, fn) {
  const real = globalThis.fetch, realST = globalThis.setTimeout, calls = [], pauses = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, init: { ...init, signal: !!init.signal } }); const s = steps[calls.length - 1]; if (s.throw) throw s.throw; return { status: s.status, ok: s.status < 300, text: async () => s.text ?? "" }; };
  globalThis.setTimeout = (f, ms) => { pauses.push(ms); return setImmediate(f); };
  try { return { ...(await fn()), calls, pauses }; } finally { globalThis.fetch = real; globalThis.setTimeout = realST; }
}
test("fetchText: every attempt reported (5xx, then ok), nothing doubled; request and pauses the same with or without the hook; a throwing hook changes nothing", async () => {
  const steps = [{ status: 503, text: "down" }, { throw: err("fetch failed", { cause: { code: "ECONNRESET" } }) }, { status: 200, text: "page" }];
  const seen = [];
  const run = (onAttempt) => withFetch(steps, async () => { try { return { res: await fetchText("https://x/a", { delayMs: 10, ...(onAttempt ? { onAttempt } : {}) }) }; } catch (e) { return { e: e.message }; } });
  const a = await run((i) => seen.push(i)), b = await run(null), c = await run(() => { throw new Error("hook"); });
  assert.deepEqual(a, b); assert.deepEqual(c, b);
  assert.deepEqual(a.res, { status: 200, text: "page" });
  assert.deepEqual(a.pauses, [20, 30]);
  assert.deepEqual(seen.map((i) => [i.try, i.status ?? null, i.error ? "err" : "-", i.bytes ?? null]), [[1, 503, "-", 4], [2, null, "err", null], [3, 200, "-", 4]]);
  assert.ok(seen.every((i) => Number.isFinite(i.ms) && i.ms >= 0));
});

/* ---- the whole thing: equivalence on the scenarios, and the new lines ---- */
test("equivalence: requests (url + options), pauses, results, errors, rows, raw files, season pieces, degraded flags and every old log line are IDENTICAL to the code without the log, on every scenario", async () => {
  const golden = JSON.parse(readFileSync(new URL("./fixtures/ots-equivalence-golden.json", import.meta.url), "utf8"));
  const sum = join(mkdtempSync(join(tmpdir(), "ots-t-")), "s.md");
  writeFileSync(sum, "");
  const now = comparable(await traceAll(ROOT, { stepSummaryFile: sum }));
  assert.deepEqual(Object.keys(now.season), Object.keys(golden.season));
  assert.deepEqual(Object.keys(now.archive), Object.keys(golden.archive));
  for (const layer of ["season", "archive"]) for (const k of Object.keys(golden[layer])) assert.deepEqual(now[layer][k], golden[layer][k], `${layer}/${k}`);
  // the scenarios really exercised what the task names
  const ev = (k) => golden.season[k].events;
  assert.ok(ev("timeoutBoth").some((e) => e.ev === "nap" && e.ms === 2000), "pause between tries");
  assert.ok(golden.season.deadlineExpiry.counters.skipped > 0 && golden.season.deadlineExpiry.counters.timedOut, "deadline expiry: skipped pages and timedOut");
  assert.equal(golden.season.deadlineSpent.counters.tried, 0, "a deadline already spent: no request at all");
  assert.ok(golden.archive.capAbort.lines.some((l) => /onthesnow/.test(l)));
});

test("the new lines exist in the season build loop: one per attempt, a summary line, the step-summary table (fail on code without the log)", async () => {
  const sum = join(mkdtempSync(join(tmpdir(), "ots-t-")), "s.md");
  writeFileSync(sum, "");
  const r = await runSeasonScenario(ROOT, "mixed", SEASON_SCENARIOS.mixed, { stepSummaryFile: sum });
  const tries = r.otsLines.filter((l) => l.startsWith("ots-try"));
  assert.equal(tries.length, 11, "11 attempts in the mixed scenario");
  for (const l of tries) assert.match(l, LINE);
  assert.ok(tries.includes("ots-try resort=a page=skireport try=1 outcome=timeout status=- ms=20000 bytes=0 limit_ms=20000"));
  assert.ok(tries.includes("ots-try resort=c page=skireport try=1 outcome=http_403 status=403 ms=200 bytes=9 limit_ms=20000"));
  assert.ok(tries.some((l) => /resort=e .*outcome=network/.test(l)));
  assert.match(r.otsLines.at(-1), /^ots-summary phase=season build pages=8 attempts=11 not_tried=0 http_403=1 network=1 ok=5 timeout=1 p50_ms=300 p90_ms=20000 max_ms=20000 second_try=\[a\/skireport\(timeout\),d\/skireport\(ok\),e\/skireport\(network\)\] failed=\[a\/skireport\(timeout\),c\/skireport\(http_403\),e\/skireport\(network\)\]$/);
  const md = readFileSync(sum, "utf8");
  assert.match(md, /### OnTheSnow requests \(season build\)/);
  assert.equal(md.split("\n").filter((l) => /^\| \d+ \|/.test(l)).length, 10, "top 10 slowest");
  // parse failure is its own line
  const p = await runSeasonScenario(ROOT, "parseFail", SEASON_SCENARIOS.parseFail, {});
  assert.ok(p.otsLines.some((l) => /resort=b .*outcome=parse/.test(l)));
  // deadline expiry: the pages never tried are not invented
  const d = await runSeasonScenario(ROOT, "deadlineExpiry", SEASON_SCENARIOS.deadlineExpiry, {});
  assert.ok(d.counters.skipped > 0);
  assert.match(d.otsLines.at(-1), new RegExp(`pages=${d.counters.tried + d.counters.skipped} attempts=\\d+ not_tried=${d.counters.skipped} `), "pages = tried + never tried; the never-tried ones are counted apart");
  assert.doesNotMatch(d.otsLines.at(-1), /failed=\[[^\]]*skipped_budget/, "skipped pages are not listed as failures of the site");
});

test("the archive pass: per-attempt lines include the retries fetchText makes inside, summary line, manifest timing; result otherwise unchanged", async () => {
  const r = await runArchiveScenario(ROOT, "x", { "a/skireport": [{ k: "timeout" }, { k: "net" }, { k: "status", status: 403 }], "b/skireport": [{ k: "status", status: 503 }, { k: "ok", text: skireportPage(1), ms: 1 }] });
  const tries = r.otsLines.filter((l) => l.startsWith("ots-try"));
  assert.deepEqual(tries.slice(0, 5).map((l) => l.replace(/ ms=\d+/, "")), [
    "ots-try resort=a page=skireport try=1 outcome=timeout status=- bytes=0 limit_ms=-",
    "ots-try resort=a page=skireport try=2 outcome=network status=- bytes=0 limit_ms=-",
    "ots-try resort=a page=skireport try=3 outcome=http_403 status=403 bytes=8 limit_ms=-",
    "ots-try resort=a page=ski-report-reviews try=1 outcome=ok status=200 bytes=" + tries[3].split("bytes=")[1].split(" ")[0] + " limit_ms=-",
    "ots-try resort=b page=skireport try=1 outcome=http_503 status=503 bytes=8 limit_ms=-",
  ]);
  assert.match(r.otsLines.at(-1), /^ots-summary phase=archive pass pages=8 attempts=11 not_tried=0 /);
  assert.equal(r.timing.attempts, 11);
  assert.deepEqual(r.timing.outcomes, { http_403: 1, ok: 7 });
  assert.deepEqual(r.timing.failed, ["a/skireport(http_403)"]);
  assert.deepEqual(r.timing.secondTry, ["a/skireport(http_403)", "b/skireport(ok)"]);
  assert.deepEqual(Object.keys(r.result).sort(), ["dailyReadings", "failures", "ok", "pages", "skierReports", "tried"], "existing result keys unchanged");
});

/* ---- readers of the manifest ---- */
test("manifest: `timing` sits under the existing onthesnow entry; the runner, the alert text and the jq-read keys are unaffected", async () => {
  const base = { ok: true, pages: 130, tried: 130, dailyReadings: 1000, skierReports: 50, failures: [] };
  const timing = (() => { const { t } = mk(); t.hook("alta", "skireport")({ try: 1, status: 200, ms: 400, bytes: 1000 }); return t.manifest(); })();
  const build = (extra) => {
    const manifest = { runId: "r1", collect: { complete: true }, sources: {}, };
    return createRunner({ outDir: mkdtempSync(join(tmpdir(), "ots-m-")), manifest, budget: { capMsFor: () => 60000, deadlineMs: 1, elapsedMs: () => 0 } }).run("onthesnow", async (sink) => { sink.write({ variable: "v", value: 1 }); return { ...base, ...extra }; }).then(() => manifest);
  };
  const [a, b] = [await build({}), await build({ timing })];
  assert.deepEqual({ ...b.sources.onthesnow, timing: undefined, seconds: 0 }, { ...a.sources.onthesnow, timing: undefined, seconds: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(b)).sources.onthesnow.timing, timing);
  for (const m of [a, b]) { m.sources.nws = { ok: false, error: "x", rows: 0 }; }
  const strip = (m) => alertBody({ runUrl: "u", manifest: JSON.parse(JSON.stringify(m)) }).replace(/seconds.*/g, "");
  assert.equal(strip(b), strip(a), "alert text identical with timing present");
  // the keys archive.yml's jq reads (ok, rows, error, attempt, collect.*) are untouched
  for (const k of ["ok", "rows", "error"]) assert.equal(b.sources.onthesnow[k], a.sources.onthesnow[k]);
});

test("wiring guards: the phase line the budget tests match is untouched; hooks are passed, not copied into requests", () => {
  const b = readFileSync(new URL("../scripts/season/build.js", import.meta.url), "utf8");
  assert.match(b, /phase\("onthesnow", PHASE_BUDGETS_MS\.onthesnow, \{ deadline: dl \}\)/);
  assert.match(b, /otsBud\.get\(`https:\/\/www\.onthesnow\.com\/\$\{r\.otsPath\}\/skireport`, \{ onAttempt: otsHook\(r\.id\) \}\)/);
  assert.match(b, /await otsBud\.sleep\(1500\);/);
  const o = readFileSync(new URL("../scripts/archive/onthesnow.js", import.meta.url), "utf8");
  assert.match(o, /fetchText\(`\$\{BASE\}\/\$\{resort\.otsPath\}\/\$\{kind\}`, \{ delayMs: DELAY_MS, onAttempt \}\)/);
  assert.match(o, /await sleep\(DELAY_MS\);/);
});

/* ---- verifier fixes (2026-12-21): D1 cap abort, D2 limit_ms and skipped_budget, D3 manifest size ---- */
test("D1: a request in flight when the source's time cap fires is `aborted`, not `network`; the thrown error is unchanged", async () => {
  const { sourceContext, fetchText: ft } = await import("../scripts/archive/common.js");
  const { lines, t } = mk();
  const ac = new AbortController();
  const real = globalThis.fetch, realST = globalThis.setTimeout;
  globalThis.fetch = (u, o) => new Promise((_, rej) => { o.signal.addEventListener("abort", () => rej(o.signal.reason)); setImmediate(() => ac.abort(new Error("onthesnow reached its time cap"))); });
  let thrown;
  try { await sourceContext.run({ signal: ac.signal }, () => ft("https://x", { onAttempt: t.hook("alta", "skireport") })); } catch (e) { thrown = e; }
  finally { globalThis.fetch = real; globalThis.setTimeout = realST; }
  assert.equal(thrown.sourceAborted, true);
  assert.match(thrown.message, /^stopped: onthesnow reached its time cap$/);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^ots-try resort=alta page=skireport try=1 outcome=aborted status=- ms=\d+ bytes=0 limit_ms=-$/);
});

test("D2: limit_ms is the timeout the try really ran with (budget-shrunk tries are told apart); tries refused for budget are logged as skipped_budget and counted, with no request", async () => {
  const { lines, t } = mk();
  // 25 s budget: first try gets 20 s and times out, the pause eats 2 s, the second try is shrunk to what is left (3 s)
  const r = await phaseRun([{ ms: 20000, throw: err("t", { name: "TimeoutError" }) }, { ms: 1000, res: { status: 200, text: "ok" } }], { hook: t.hook("a", "skireport"), budget: 25_000 });
  assert.deepEqual(r.calls.map((c) => c.o.timeoutMs), [20000, 3000]);
  assert.deepEqual(lines.map((l) => /limit_ms=(\d+)/.exec(l)[1]), ["20000", "3000"]);
  // budget gone after try 1: try 2 is refused; the page keeps its real failure as its outcome
  const { lines: l2, t: t2 } = mk();
  const r2 = await phaseRun([{ ms: 20000, throw: err("t", { name: "TimeoutError" }) }], { hook: t2.hook("b", "skireport"), budget: 20_000 });
  assert.equal(r2.calls.length, 1);
  assert.deepEqual(l2.map((l) => l.replace(/ ms=.*? bytes/, " ms=_ bytes")), ["ots-try resort=b page=skireport try=1 outcome=timeout status=- ms=_ bytes=0 limit_ms=20000", "ots-try resort=b page=skireport try=2 outcome=skipped_budget status=- ms=_ bytes=0 limit_ms=0"]);
  assert.deepEqual(t2.summary().outcomes, { timeout: 1 });
  assert.equal(t2.summary().notTried, 0);
  // the build loop: resorts the budget never reached get one line each, in the summary line and the table
  const sum = join(mkdtempSync(join(tmpdir(), "ots-t-")), "s.md");
  writeFileSync(sum, "");
  const d = await runSeasonScenario(ROOT, "deadlineExpiry", SEASON_SCENARIOS.deadlineExpiry, { stepSummaryFile: sum });
  const skippedLines = d.otsLines.filter((l) => /outcome=skipped_budget/.test(l));
  assert.equal(skippedLines.length, d.counters.skipped + (d.otsLines.filter((l) => /try=2 outcome=skipped_budget/.test(l)).length));
  assert.ok(d.counters.skipped > 0);
  assert.match(d.otsLines.at(-1), new RegExp(`not_tried=${d.counters.skipped} `));
  assert.match(readFileSync(sum, "utf8"), new RegExp(`${d.counters.skipped} never tried`));
  for (const l of d.otsLines.filter((x) => x.startsWith("ots-try"))) assert.match(l, LINE);
});

test("D3: the manifest timing object stays under 4.5 KB even in the worst case (long names, every page failed, every list full)", () => {
  const { t } = mk();
  const id = "x".repeat(48);
  for (let i = 0; i < 200; i++) {
    for (const pg of ["skireport", "ski-report-reviews"]) { const h = t.hook(`${id}${i}`.slice(0, 48), pg); h({ try: 1, status: 403, ms: 123456, bytes: 9999999, limitMs: 20000 }); h({ try: 2, status: 403, ms: 123456, bytes: 9999999, limitMs: 20000 }); }
  }
  const n = JSON.stringify(t.manifest()).length;
  assert.ok(n < 4500, `timing object is ${n} bytes`);
});
