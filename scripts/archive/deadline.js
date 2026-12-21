/* ------------------------------------------------------------------ *
 * Time limits for one archive Collect run (collect.js), so that a slow PUBLIC source can never cost the whole cycle,
 * including the paid Snow-Forecast snapshot (which cannot be re-bought or refilled).
 *
 * 2026-12-20 21:45Z (run 50684163912): Snow-Forecast finished at +16 min, then ECCC alone took 27 min and SNOTEL came back
 * partial: Collect used 54 of the job's 60 minutes. Nothing is uploaded until Collect ends, so ~6 more minutes of slowness
 * would have cancelled the job with nothing in R2.
 *
 * The rules (arithmetic in test/archive-deadline.test.js, real durations in test/fixtures/archive-collect-durations.json):
 *  - ONE shared deadline for the whole Collect process: COLLECT_DEADLINE_S = 50 min after it starts. The job limit is 60 min
 *    (archive.yml), so RESERVE_S = 10 min is kept for set-up (28 s at most in 48 real runs), Package, the upload, the
 *    alert and the retry step (19 s at most), plus slack.
 *  - Snow-Forecast (paid) runs first and has priority: its cap is whatever is left on the deadline (its slowest healthy
 *    run was 36 min; usually 16-18).
 *  - Every other source has its own cap = max(1.5 x its slowest healthy run in the fixture, 180 s), and never more than
 *    what is left on the deadline. A source that hits its cap is aborted, recorded as failed with the reason, and the run
 *    goes red. The sources after it still run (each with what is left).
 * Nothing here changes what a source fetches or writes.
 * ------------------------------------------------------------------ */

export const JOB_LIMIT_S = 60 * 60;              // archive.yml, job `archive`, timeout-minutes: 60
export const COLLECT_DEADLINE_S = 50 * 60;       // the whole Collect process
export const RESERVE_S = JOB_LIMIT_S - COLLECT_DEADLINE_S;
export const STEP_TIMEOUT_MIN = 52;              // archive.yml, step Collect: the backstop if this process is itself stuck
export const GRACE_MS = 10_000;                  // after a cap, how long an aborted source gets to stop by itself
export const PRIORITY_SOURCE = "snow-forecast";
export const SOURCE_FLOOR_S = 180;               // the smallest cap any source gets
export const CAP_FACTOR = 1.5;

/* Slowest HEALTHY run of each source (seconds), from the 48 real runs of 2026-12-06..20 (fixture). Snow-Forecast is not capped
   by a table (see PRIORITY_SOURCE); its figure is here for the record. A test recomputes this from the fixture. */
export const SLOWEST_HEALTHY_S = {
  "snow-forecast": 2160, snotel: 874, "bc-asws": 5, "eccc-daily": 21, slf: 31, amedas: 14,
  cocorahs: 23, snodas: 28, nws: 462, onthesnow: 311,
};
export const capSeconds = (name) => Math.max(SOURCE_FLOOR_S, Math.ceil(CAP_FACTOR * (SLOWEST_HEALTHY_S[name] ?? 0)));
/* a source not in the table gets the floor (a new source must be added to the table with a measured run) */
export const SOURCE_CAPS_S = Object.fromEntries(Object.keys(SLOWEST_HEALTHY_S).filter((n) => n !== PRIORITY_SOURCE).map((n) => [n, capSeconds(n)]));

/** The shared deadline. `now` and the limits are injectable so a test can run it on a fake clock. */
export function createBudget({ now = Date.now, deadlineMs = COLLECT_DEADLINE_S * 1000, capsMs = null } = {}) {
  const start = now();
  const remainingMs = () => Math.max(0, deadlineMs - (now() - start));
  /* what a source may still use: Snow-Forecast everything that is left; the rest their cap, but never more than what is left */
  const capMsFor = (name) => {
    if (name === PRIORITY_SOURCE) return remainingMs();
    const cap = capsMs?.[name] ?? capSeconds(name) * 1000;
    return Math.min(cap, remainingMs());
  };
  return { start, deadlineMs, remainingMs, capMsFor, expired: () => remainingMs() <= 0, elapsedMs: () => now() - start };
}
