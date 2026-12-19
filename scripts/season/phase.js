/* Time budgets for the season build, so its worst case is a number and not a hope.
 *
 * The Build step has an 11-minute limit (season.yml). A step that hits it ends RED (so the alert issue runs) but loses
 * the whole file; we want our own loud error first. Every network phase therefore gets a hard wall-clock budget
 * (PHASE_BUDGETS_MS). Inside a phase, EVERY attempt is checked against what is left before it starts, its timeout is
 * shrunk to what is left, and pauses are cut to what is left, so a phase can never run past its budget. The secondary
 * phases (resort reports, avalanche, outlooks, ENSO) stop early and say so loudly, and the file still ships with what
 * they got; AWDB (the primary data) fails the build instead (awdb-fetch.js).
 *
 * Worst case, in order: AWDB 300 s + OnTheSnow 140 s + avalanche 80 s + CPC outlooks 50 s + ENSO 15 s = 585 s,
 * plus TAIL_MARGIN_MS for start-up, parsing and writing = 645 s < 660 s (the step limit). test/season-phases.test.js
 * asserts this arithmetic. Normal run (2026-12-19 logs): AWDB ~70 s, OnTheSnow ~100 s, avalanche ~27 s, CPC ~15 s, ENSO <1 s. */
import { fetchText, sleep } from "../archive/common.js";

export const STEP_LIMIT_MS = 11 * 60_000;          // season.yml, "Build public/season.json"
export const PHASE_BUDGETS_MS = { awdb: 300_000, onthesnow: 140_000, avalanche: 80_000, cpc: 50_000, enso: 15_000 };
export const TAIL_MARGIN_MS = 60_000;
export const PER_ATTEMPT_MS = 20_000;              // one request, connect through body (secondary phases)
export const TRIES = 2;                            // at most two attempts per URL (a 429 is never retried)
export const PAUSE_MS = 2_000;

export function phase(name, totalMs, { now = Date.now, io = {} } = {}) {
  const start = now();
  const get = io.fetchText || fetchText;
  const nap = io.sleep || sleep;
  const remainingMs = () => Math.max(0, totalMs - (now() - start));
  return {
    name, totalMs, remainingMs,
    expired: () => remainingMs() <= 0,
    /* A politeness pause, never longer than what is left of the budget. */
    sleep: (ms) => nap(Math.min(ms, remainingMs())),
    /* fetchText with its own sleeps and retries switched off: <= TRIES attempts, each at most PER_ATTEMPT_MS and at most
       what is left. Throws (loudly, for the caller's warning) when the budget is spent or the last attempt failed. */
    async get(url, opts = {}) {
      let lastErr;
      for (let i = 0; i < TRIES; i++) {
        const left = remainingMs();
        if (left <= 0) { const e = new Error(`${name} time budget (${Math.round(totalMs / 1000)} s) spent`); e.budgetSpent = true; throw lastErr ?? e; }
        try { return await get(url, { ...opts, timeoutMs: Math.min(PER_ATTEMPT_MS, left), retries: 0, retry429: false }); }
        catch (e) { lastErr = e; if (e.rateLimited || i === TRIES - 1) throw e; }
        await nap(Math.min(PAUSE_MS, remainingMs()));
      }
      throw lastErr;
    },
  };
}
