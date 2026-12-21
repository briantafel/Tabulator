/* Time budgets for the season build, so its worst case is a number and not a hope.
 *
 * ONE shared deadline (HARD_DEADLINE_MS, 510 s) covers the whole build process. It is shorter than the Build step's limit
 * (9 min, season.yml) so our own loud error comes first, and the chain build + commit + redeploy + issue stays under the
 * 15-minute job limit (arithmetic in test/season-phases.test.js).
 *
 * Who gets what (a fixed per-phase slice would have failed healthy runs: 59 successful runs, test/fixtures/season-run-durations.json,
 * AWDB up to 311.5 s, CPC up to 101.9 s, OnTheSnow up to 118.8 s, then 166.7 s and a 180 s cut-off on 2026-12-20/21):
 *  - AWDB is the primary data (a failure loses the whole file, so days-1-3 freshness is never traded away): it gets everything
 *    the later phases are not reserved. LATE_RESERVE_MS is 120 s, so AWDB's share is USABLE_MS - LATE_RESERVE_MS = 375 s
 *    (1.2 x its slowest healthy run, 311.5 s).
 *  - The later phases run in LATE_ORDER: avalanche, CPC outlooks, ENSO, then OnTheSnow resort reports LAST (2026-12-21). The first
 *    three are quick and steady (healthy sum 30-70 s typical); OnTheSnow is the slow, growing one (55 s -> 180 s+) and the only one
 *    with a fallback (the previous run's report, carried forward and marked stale, carry.js). Last, it gets whatever the quick ones
 *    did not use instead of a guess made before they ran. Replayed on the real runs (59 AWDB x 13 recent later-phase times = 767 cases,
 *    test/season-phases.test.js): OnTheSnow cut 1.2% -> 0.26%, no other phase cut.
 *  - Each later phase gets min(its maximum, what is left on the shared deadline minus the SUM OF THE FLOORS of the phases after it),
 *    never less than its own floor while time exists, never more than what is left.
 *    A cap can no longer override the floors behind it (2026-12-21: CPC's 150 s cap could starve ENSO to 0 s).
 *    2026-12-20: a fixed 180 s OnTheSnow cap ran out (18 of 33 resorts read)
 *    while AWDB had used 41 of its 375 s, i.e. ~5 min of the shared deadline sat unused. Now a fast AWDB hands that time on.
 *    A phase that still runs out stops early and says so loudly (and the workflow raises an issue); the file still ships with
 *    what it got (resort reports: the previous run's values, marked stale).
 * Inside a phase EVERY attempt is checked against what is left, its timeout is shrunk to it, and pauses are cut to it. */
import { appendFileSync } from "node:fs";
import { fetchText, sleep, noteAttempt, textBytes } from "../archive/common.js";

export const STEP_LIMIT_MS = 9 * 60_000;           // season.yml, "Build public/season.json"
export const HARD_DEADLINE_MS = 510_000;           // the whole process; 8.5 min
export const TAIL_MARGIN_MS = 15_000;              // start-up, parsing, writing (normal: under 1 s)
export const LATE_RESERVE_MS = 120_000;            // what AWDB leaves for the four later phases (their healthy sum: 108 s typical, 187 s worst seen)
export const USABLE_MS = HARD_DEADLINE_MS - TAIL_MARGIN_MS;
/* awdb = its cap on the shared deadline; the others are caps, each also limited to what is left. */
export const PHASE_BUDGETS_MS = { awdb: USABLE_MS - LATE_RESERVE_MS, avalanche: 60_000, cpc: 150_000, enso: 15_000, onthesnow: 180_000 };
/* The most a later phase may take when time is spare. */
export const PHASE_MAX_MS = { avalanche: 120_000, cpc: 200_000, enso: 15_000, onthesnow: 360_000 };
/* What the phases AFTER a given one keep, so a slow or stalled phase cannot take the time they need. A floor is a reserve taken from the
 * allowance of the phases before it, so every second of floor costs them a second when AWDB is slow. Sized from the 59 real runs:
 * avalanche p90 30.9 s / max 37.6 -> 40 s; CPC p90 28 s / max 101.9 (two outliers, 101.9 and 62.5; the third slowest is 35.0) -> 60 s;
 * ENSO max 0.6 s -> 5 s (8x; was 15 s, 25x: ENSO still gets up to its 15 s when time is spare); OnTheSnow 15 s, so a stalled avalanche
 * or CPC can never leave the resort reports 0 s (15 s reads a handful of resorts; the rest are carried, loudly). The four floors sum to
 * exactly LATE_RESERVE_MS, so at AWDB's 375 s cap every floor is still honoured (asserted). OnTheSnow floors of 15 to 45 s give the
 * same cut rates on the real runs; 60 s starts to cut CPC (replayed in test/season-phases.test.js).
 * Why not 2x the slowest for avalanche and CPC: that is 75 + 204 s of reserve, more than the 120 s AWDB leaves; with OnTheSnow first
 * it cut resort reports on 4 of the real runs (replayed in test/season-phases.test.js). */
export const PHASE_FLOORS_MS = { avalanche: 40_000, cpc: 60_000, enso: 5_000, onthesnow: 15_000 };
export const LATE_ORDER = ["avalanche", "cpc", "enso", "onthesnow"];
export const PER_ATTEMPT_MS = 20_000;              // one request, connect through body (secondary phases)
export const TRIES = 2;                            // at most two attempts per URL (a 429 is never retried)
export const PAUSE_MS = 2_000;

/* The shared deadline for the whole build. capFor(cap) = the smaller of a phase's cap and what is left. */
export function deadline({ totalMs = USABLE_MS, now = Date.now } = {}) {
  const start = now();
  const remainingMs = () => Math.max(0, totalMs - (now() - start));
  /* A later phase's allowance: the most it may have without taking what the phases AFTER it are guaranteed (their FLOORS), and never
     more than its own maximum or what is left. Its own floor is its minimum while time exists. The cap passed in is no longer a
     minimum: a cap above "what is left minus the later floors" used to let one phase starve the next (CPC's 150 s could leave ENSO 0 s). */
  const shareFor = (name, capMs) => {
    const i = LATE_ORDER.indexOf(name);
    if (i < 0) return Math.min(capMs, remainingMs());
    const left = remainingMs();
    const after = LATE_ORDER.slice(i + 1).reduce((s, k) => s + (PHASE_FLOORS_MS[k] ?? 0), 0);
    return Math.max(0, Math.min(left, Math.max(PHASE_FLOORS_MS[name] ?? 0, Math.min(PHASE_MAX_MS[name], left - after))));
  };
  return { remainingMs, capFor: (capMs) => Math.min(capMs, remainingMs()), shareFor };
}

/* The workflow's "loud" channel for a secondary phase that ran out of time, or whose data was not read fresh: step outputs the issue step
   reads. `detail` (one line) is the sentence the issue quotes. */
export function writeDegraded(names, file = process.env.GITHUB_OUTPUT, append = appendFileSync, detail = "") {
  if (!names.length || !file) return false;
  append(file, `degraded=${names.join(",")}\n`);
  const one = String(detail ?? "").replace(/\s+/g, " ").trim();
  if (one) append(file, `degraded_detail=${one}\n`);
  return true;
}

export function phase(name, capMs, { now = Date.now, io = {}, deadline: dl } = {}) {
  const totalMs = dl ? (dl.shareFor ? dl.shareFor(name, capMs) : dl.capFor(capMs)) : capMs;
  const start = now();
  let timedOut = totalMs <= 0;
  const get = io.fetchText || fetchText;
  const nap = io.sleep || sleep;
  const remainingMs = () => Math.max(0, totalMs - (now() - start));
  const tick = () => { try { return io.clock ? io.clock() : performance.now(); } catch { return NaN; } };   // diagnostic clock only (onAttempt)
  return {
    name, totalMs, remainingMs,
    /* true once a request was refused or cut short because the budget ran out (not for an ordinary failure) */
    get timedOut() { return timedOut; },
    expired: () => remainingMs() <= 0,
    /* A politeness pause, never longer than what is left of the budget. */
    sleep: (ms) => nap(Math.min(ms, remainingMs())),
    /* fetchText with its own sleeps and retries switched off: <= TRIES attempts, each at most PER_ATTEMPT_MS and at most
       what is left. Throws (loudly, for the caller's warning) when the budget is spent or the last attempt failed. */
    /* opts.onAttempt (2026-12-21, diagnostic only, ots-timing.js): told how each attempt went (status, ms, bytes or the error). It is taken
       out of opts before the request, so the request, its timeout, its pauses and its retries are exactly what they were without it. */
    async get(url, opts = {}) {
      const { onAttempt, ...reqOpts } = opts ?? {};
      let lastErr;
      for (let i = 0; i < TRIES; i++) {
        const left = remainingMs();
        if (left <= 0) { if (onAttempt) noteAttempt(onAttempt, () => ({ try: i + 1, skipped: true, ms: 0, limitMs: 0 })); timedOut = true; const e = new Error(`${name} time budget (${Math.round(totalMs / 1000)} s) spent`); e.budgetSpent = true; throw lastErr ?? e; }
        const limitMs = Math.min(PER_ATTEMPT_MS, left), t0 = onAttempt ? tick() : 0;
        try {
          const res = await get(url, { ...reqOpts, timeoutMs: limitMs, retries: 0, retry429: false });
          if (onAttempt) noteAttempt(onAttempt, () => ({ try: i + 1, status: res?.status, ms: tick() - t0, bytes: textBytes(res?.text), limitMs }));
          return res;
        }
        catch (e) { if (onAttempt) noteAttempt(onAttempt, () => ({ try: i + 1, error: e, ms: tick() - t0, limitMs })); lastErr = e; if (remainingMs() <= 0) timedOut = true; if (e.rateLimited || i === TRIES - 1) throw e; }
        await nap(Math.min(PAUSE_MS, remainingMs()));
      }
      throw lastErr;
    },
  };
}
