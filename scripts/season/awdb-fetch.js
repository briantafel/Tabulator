/* AWDB (USDA SNOTEL) request with bounded backoff, for the daily season build.
 *
 * AWDB has answered the runner with HTTP 403 (2026-12-12, 12-16): the same kind of address refusal as
 * Snow-Forecast. A 403/429/5xx is asked again after a pause (30 s, then 90 s), three tries in all; any other answer
 * is final. Every refusal is logged as a workflow warning, never swallowed, and the LAST answer is returned so the
 * caller fails loudly as before. Nothing here changes the address, the headers or the pace of the requests.
 * The season build keeps the last good public/season.json when it fails (it only writes at the very end). */
import { appendFileSync } from "node:fs";
import { sleep, UA } from "../archive/common.js";

export const AWDB_WAITS_MS = [30_000, 90_000];
/* One attempt, connect through body. 2026-12-20: this used to be a fixed 45 s, but a single HEALTHY AWDB answer can take longer
 * (12-08: data chunks averaged >= 61 s; 12-06: the stations call ~51 s), so the 45 s abort turned slow-but-fine days into
 * retries (30 s + 90 s pauses) and a failed build, i.e. a lost season.json refresh. Now an attempt may use whatever the shared AWDB budget
 * still allows, up to AWDB_ATTEMPT_CAP_MS. A hung request is still bounded two ways: once bytes flow, 45 s of silence aborts it
 * (AWDB_STALL_MS); before the first byte only the attempt cap / remaining budget applies (AWDB may be computing a big answer).
 * fetchText's own retries and 429 sleeps stay off (the tries and pauses are the ones here). */
export const AWDB_ATTEMPT_CAP_MS = 150_000;
export const AWDB_STALL_MS = 45_000;
/* Worst case for ONE request if the shared budget did not cut it short; the budget always does (see awdbBudget). */
export const AWDB_WORST_CASE_MS = (AWDB_WAITS_MS.length + 1) * AWDB_ATTEMPT_CAP_MS + AWDB_WAITS_MS.reduce((a, b) => a + b, 0); // 570 s
const RETRYABLE = (s) => s === 403 || s === 429 || s >= 500;

/* One GET with a hard cap and stall detection. Same answers as fetchText with retries: 0 (4xx other than 429 is returned; 429 and
 * 5xx throw), plus `bytes`. The body is read as a stream so silence after the first byte can be told from a slow steady answer. */
export async function awdbGet(url, { timeoutMs = AWDB_ATTEMPT_CAP_MS, stallMs = AWDB_STALL_MS } = {}) {
  const ac = new AbortController();
  const abort = (why) => ac.abort(new Error(why));
  const hard = setTimeout(() => abort(`timeout: no complete answer within ${Math.round(timeoutMs / 100) / 10} s`), timeoutMs);
  let stall = null;
  const arm = () => { clearTimeout(stall); stall = setTimeout(() => abort(`stalled: no bytes for ${Math.round(stallMs / 100) / 10} s`), stallMs); };
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "en" }, signal: ac.signal });
    arm();
    const parts = []; let bytes = 0;
    if (res.body) for await (const part of res.body) { parts.push(part); bytes += part.length; arm(); }
    const text = Buffer.concat(parts).toString("utf8");
    if (res.status === 429) throw new Error("HTTP 429 (rate limited)");   // no sleep here: awdbFetch paces the retries
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    return { status: res.status, text, bytes };
  } catch (e) {
    if (ac.signal.aborted && ac.signal.reason instanceof Error) throw new Error(`${url.split("?")[0]}: ${ac.signal.reason.message}`);
    const cause = e.cause?.code || e.cause?.message;
    throw new Error(`${url.split("?")[0]}: ${e.message}${cause ? ` (${cause})` : ""}`);
  } finally { clearTimeout(hard); clearTimeout(stall); }
}

/* io.budget (an awdbBudget): the time left is checked before EVERY attempt, each attempt's timeout is cut to what is left,
 * and pauses too, so one call can never run past the budget (the stations call counts in it, like the data chunks).
 * Every attempt is logged as ONE line (duration, attempt number, bytes, outcome) and recorded on the budget for the summary. */
export async function awdbFetch(url, io = {}) {
  const get = io.fetchText || awdbGet;
  const nap = io.sleep || sleep;
  const log = io.log || console.log;
  const now = io.now || io.budget?.now || Date.now;
  const label = io.label || url.split("?")[0].split("/").slice(-1)[0];
  const left = () => (io.budget ? io.budget.remainingMs() : Infinity);
  let res, err;
  for (let i = 0; i <= AWDB_WAITS_MS.length; i++) {
    if (left() <= 0) {
      log(`::warning::AWDB time budget spent before attempt ${i + 1} for ${url.split("?")[0]}; giving up`);
      if (err) throw err;
      if (res) return res;
      throw new Error("AWDB time budget spent before the request could be made");
    }
    const more = i < AWDB_WAITS_MS.length;
    const tail = `for ${url.split("?")[0]}${more ? `; asking again in ${AWDB_WAITS_MS[i] / 1000} s` : "; giving up"}`;
    const t0 = now();
    const note = (outcome, bytes) => {
      const ms = now() - t0;
      log(`AWDB attempt ${i + 1}/${AWDB_WAITS_MS.length + 1} ${label}: ${outcome} in ${(ms / 1000).toFixed(1)} s, ${bytes ?? "?"} bytes`);
      io.budget?.note?.({ label, attempt: i + 1, ms, bytes, outcome });
    };
    try {
      res = await get(url, { timeoutMs: Math.min(io.timeoutMs ?? AWDB_ATTEMPT_CAP_MS, left()), retries: 0 }); err = null;
      note(`HTTP ${res.status}`, res.bytes ?? res.text?.length);
      if (!RETRYABLE(res.status)) return res;
      log(`::warning::AWDB answered HTTP ${res.status}${res.status === 403 ? " (this runner's address may be refused)" : ""} ${tail}`);
    } catch (e) {
      // a timeout or reset here is the same kind of refusal from the network.
      err = e; res = undefined;
      note(`failed (${e.message})`, 0);
      log(`::warning::AWDB request failed (${e.message}) ${tail}`);
    }
    if (more) await nap(Math.min(AWDB_WAITS_MS[i], left()));
  }
  if (err) throw err;
  return res;
}

/* The per-run summary for the step summary: the slowest attempt and how many retries (attempts beyond the first per request). */
export const AWDB_SLOW_ATTEMPT_MS = 120_000;   // one healthy attempt has been seen at 90-100 s; past 120 s AWDB is crawling and the budget is at risk
export function slowestAttempt(budget) {
  return budget.attempts().reduce((m, x) => (x.ms > (m?.ms ?? -1) ? x : m), null);
}
export function awdbSummaryText(budget) {
  const a = budget.attempts();
  const retries = a.filter((x) => x.attempt > 1).length;
  const slow = a.reduce((m, x) => (x.ms > (m?.ms ?? -1) ? x : m), null);
  const fails = a.filter((x) => !/^HTTP 200/.test(x.outcome)).length;
  return `### AWDB requests\n- attempts: ${a.length}, retries: ${retries}, not-200 or failed attempts: ${fails}\n- slowest attempt: ${slow ? `${(slow.ms / 1000).toFixed(1)} s (${slow.label}, attempt ${slow.attempt}, ${slow.outcome})` : "none"}\n- AWDB budget used: ${Math.round(budget.usedMs() / 1000)} s of ${Math.round(budget.totalMs / 1000)} s\n${slow && slow.ms > AWDB_SLOW_ATTEMPT_MS ? `- SLOW AWDB: the slowest attempt took ${(slow.ms / 1000).toFixed(1)} s, over ${AWDB_SLOW_ATTEMPT_MS / 1000} s (${slow.label}); AWDB is slow today, watch the next runs\n` : ""}`;
}
export function writeAwdbSummary(budget, file = process.env.GITHUB_STEP_SUMMARY, append = appendFileSync) {
  const text = awdbSummaryText(budget);
  console.log(text);
  const slow = slowestAttempt(budget);
  if (slow && slow.ms > AWDB_SLOW_ATTEMPT_MS) console.log(`::warning title=AWDB slow::slowest AWDB attempt took ${(slow.ms / 1000).toFixed(1)} s (${slow.label}, attempt ${slow.attempt}, ${slow.outcome}); over ${AWDB_SLOW_ATTEMPT_MS / 1000} s`);
  if (file) append(file, text);
  return text;
}

/* Overall budget for ALL AWDB calls (the stations list and the data chunks). Each refused chunk can wait ~2 min in
 * awdbFetch, and ~45 chunks would outlast the workflow's limits: GitHub then ends the job grey "cancelled" instead of red.
 * So the build gives up early and loudly: after MAX_REFUSED_IN_A_ROW chunks in a row that AWDB still refused, or when the
 * wall-clock budget is spent. The budget is 375 s: everything on the build's shared 510 s deadline except the 120 s kept for the
 * later phases (scripts/season/phase.js). Healthy runs: median ~70 s, slowest of 53 runs 311.5 s (2026-12-08, no warnings),
 * so no healthy run is cut short; a slower one fails the build loudly (last good season.json kept). */
export const MAX_REFUSED_IN_A_ROW = 3;
export const TOTAL_BUDGET_MS = 375_000;   // = PHASE_BUDGETS_MS.awdb (asserted in test/season-phases.test.js)

export function awdbBudget({ maxRefused = MAX_REFUSED_IN_A_ROW, totalMs = TOTAL_BUDGET_MS, now = Date.now } = {}) {
  const start = now();
  let refusedInARow = 0;
  const log = [];
  return {
    now, totalMs,
    note: (a) => { log.push(a); },
    attempts: () => log.slice(),
    usedMs: () => now() - start,
    /* Call before each chunk; throws a clear error when the budget is spent. */
    check() {
      if (refusedInARow >= maxRefused) throw new Error(`AWDB refused ${refusedInARow} data chunks in a row after retries; giving up early so the build fails loudly (last good season.json kept)`);
      const spent = now() - start;
      if (spent > totalMs) throw new Error(`AWDB data requests used up their ${Math.round(totalMs / 1000)}-second budget (${Math.round(spent / 1000)} s spent); giving up so the build fails loudly (last good season.json kept)`);
    },
    /* Time left; awdbFetch cuts every attempt and pause to this. */
    remainingMs: () => Math.max(0, totalMs - (now() - start)),
    /* Call after each chunk with whether AWDB finally answered 200. */
    record(ok) { refusedInARow = ok ? 0 : refusedInARow + 1; },
  };
}
