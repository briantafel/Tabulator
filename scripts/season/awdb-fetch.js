/* AWDB (USDA SNOTEL) request with bounded backoff, for the daily season build.
 *
 * AWDB has answered the runner with HTTP 403 (2026-12-12, 12-16): the same kind of address refusal as
 * Snow-Forecast. A 403/429/5xx is asked again after a pause (30 s, then 90 s), three tries in all; any other answer
 * is final. Every refusal is logged as a workflow warning, never swallowed, and the LAST answer is returned so the
 * caller fails loudly as before. Nothing here changes the address, the headers or the pace of the requests.
 * The season build keeps the last good public/season.json when it fails (it only writes at the very end). */
import { fetchText, sleep } from "../archive/common.js";

export const AWDB_WAITS_MS = [30_000, 90_000];
/* One attempt, connect through body, is cut off after this long (fetchText's AbortSignal). Without it a stalled connection
 * waits for undici's own 300 s header/body timeouts, and 429s made fetchText itself sleep 60 s + 120 s per try on top of
 * the waits below (~11 min for one request). fetchText's own retries are switched off (retries: 0): the three tries and
 * their pauses are the ones here, so the worst case for one request is AWDB_WORST_CASE_MS, whatever AWDB does. */
export const AWDB_TIMEOUT_MS = 45_000;
export const AWDB_WORST_CASE_MS = (AWDB_WAITS_MS.length + 1) * AWDB_TIMEOUT_MS + AWDB_WAITS_MS.reduce((a, b) => a + b, 0); // 255 s
const RETRYABLE = (s) => s === 403 || s === 429 || s >= 500;

/* io.budget (an awdbBudget): the time left is checked before EVERY attempt, each attempt's timeout is cut to what is left,
 * and pauses too, so one call can never run past the budget (the stations call counts in it, like the data chunks). */
export async function awdbFetch(url, io = {}) {
  const get = io.fetchText || fetchText;
  const nap = io.sleep || sleep;
  const log = io.log || console.log;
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
    try {
      res = await get(url, { timeoutMs: Math.min(io.timeoutMs ?? AWDB_TIMEOUT_MS, left()), retries: 0 }); err = null;
      if (!RETRYABLE(res.status)) return res;
      log(`::warning::AWDB answered HTTP ${res.status}${res.status === 403 ? " (this runner's address may be refused)" : ""} ${tail}`);
    } catch (e) {
      // a timeout or reset here is the same kind of refusal from the network.
      err = e; res = undefined;
      log(`::warning::AWDB request failed (${e.message}) ${tail}`);
    }
    if (more) await nap(Math.min(AWDB_WAITS_MS[i], left()));
  }
  if (err) throw err;
  return res;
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
  return {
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
