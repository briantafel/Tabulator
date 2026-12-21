/* ------------------------------------------------------------------ *
 * Time limits for one archive Collect run (collect.js), so that a slow PUBLIC source can never cost the whole cycle,
 * including the paid Snow-Forecast snapshot (which cannot be re-bought or refilled).
 *
 * 2026-12-20 21:45Z (run 50684163912): Snow-Forecast finished at +16 min, then ECCC alone took 27 min and SNOTEL came back
 * partial: Collect used 54 of the job's 60 minutes. Nothing is uploaded until Collect ends, so ~6 more minutes of slowness
 * would have cancelled the job with nothing in R2.
 *
 * The rules (arithmetic in test/archive-deadline.test.js, real durations in test/fixtures/archive-collect-durations.json):
 *  - ONE shared deadline for the whole Collect process: COLLECT_DEADLINE_S = 50 min after the JOB started (not after Collect
 *    started: archive.yml's first step writes ARCHIVE_JOB_START_EPOCH, so `npm ci` and `pip install` - which have no retries -
 *    are counted). The job limit is 60 min (archive.yml), so RESERVE_S = 10 min is kept for the grace, Package, the upload,
 *    the alert and the retry step (19 s at most in 48 real runs), plus slack. Set-up took 28 s at most.
 *  - Without ARCHIVE_JOB_START_EPOCH (ensembles-om.yml, blend.yml, a local run) there is NO deadline and no per-source cap:
 *    those jobs run other sources (the paced Open-Meteo ensembles take ~85 min) under their own job limits, as before.
 *  - Snow-Forecast (paid) runs first and has priority: its cap is whatever is left on the deadline (its slowest healthy
 *    run was 36 min; usually 16-18). It is NOT given a cap of its own: a cut Snow-Forecast is retried by archive.yml and a
 *    retry costs paid pages.
 *  - Order after it (collect.js): the sources that can never be refilled (NWS and OnTheSnow forecasts as issued) come first, then
 *    the observations a later run reads again (SNOTEL 36 h hourly / 3 d daily, ECCC 30 d, SLF, AMeDAS, CoCoRaHS, SNODAS and
 *    BC ASWS 3 d). If the deadline is ever short, what is lost is what can be recovered.
 *  - Every other source has its own cap = max(1.5 x its slowest healthy run in the fixture, 180 s) (eccc-daily: 300 s, above its own
 *    retry policy, see CAP_OVERRIDE_S), and never more than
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
export const JOB_START_ENV = "ARCHIVE_JOB_START_EPOCH";   // seconds since 1970, written by archive.yml's first step
export const SOURCE_FLOOR_S = 180;               // the smallest cap any source gets
export const CAP_FACTOR = 1.5;

/* Slowest HEALTHY run of each source (seconds), from the 48 real runs of 2026-12-06..20 (fixture). Snow-Forecast is not capped
   by a table (see PRIORITY_SOURCE); its figure is here for the record. A test recomputes this from the fixture. */
export const SLOWEST_HEALTHY_S = {
  "snow-forecast": 2160, snotel: 874, "bc-asws": 5, "eccc-daily": 21, slf: 31, amedas: 14,
  cocorahs: 23, snodas: 28, nws: 462, onthesnow: 311,
};
/* Caps that are set by what the source's own retry policy needs, not by its healthy run time. eccc-daily: each request has a 30 s
   per-attempt limit and 4 attempts (retries: 3) with waits between them, ~138 s for ONE stalled station, so a 180 s cap would
   cut it after about one stalled station. 300 s still bounds it (it ran 27 min unbounded on 2026-12-20) and a cut is loud. */
export const CAP_OVERRIDE_S = { "eccc-daily": 300 };
export const capSeconds = (name) => CAP_OVERRIDE_S[name] ?? Math.max(SOURCE_FLOOR_S, Math.ceil(CAP_FACTOR * (SLOWEST_HEALTHY_S[name] ?? 0)));
/* a source not in the table gets the floor (a new source must be added to the table with a measured run) */
export const SOURCE_CAPS_S = Object.fromEntries(Object.keys(SLOWEST_HEALTHY_S).filter((n) => n !== PRIORITY_SOURCE).map((n) => [n, capSeconds(n)]));

/** The shared deadline. `now` and the limits are injectable so a test can run it on a fake clock.
 *  startMs: when the clock started (the job start); default is now. limited: false = no deadline, no caps (other workflows). */
export function createBudget({ now = Date.now, deadlineMs = COLLECT_DEADLINE_S * 1000, capsMs = null, startMs = null, limited = true } = {}) {
  const start = startMs ?? now();
  const remainingMs = () => (limited ? Math.max(0, deadlineMs - (now() - start)) : Infinity);
  /* what a source may still use: Snow-Forecast everything that is left; the rest their cap, but never more than what is left */
  const capMsFor = (name) => {
    if (!limited || name === PRIORITY_SOURCE) return remainingMs();
    const cap = capsMs?.[name] ?? capSeconds(name) * 1000;
    return Math.min(cap, remainingMs());
  };
  return { start, deadlineMs: limited ? deadlineMs : null, limited, remainingMs, capMsFor, expired: () => limited && remainingMs() <= 0, elapsedMs: () => now() - start };
}

/** Where the deadline starts. env[JOB_START_ENV] is set by archive.yml's first step.
 *  - unset: limited=false (not the archive job: no deadline, no caps)
 *  - valid: the clock starts at the job start
 *  - set but unusable (not a number, in the future, older than the job limit): limited=true from NOW and a loud `problem`, never silent */
export function jobStart(env = process.env, nowMs = Date.now()) {
  const raw = env[JOB_START_ENV];
  if (raw === undefined || raw === "") return { limited: false, startMs: nowMs, anchor: "none", problem: null };
  const sec = Number(raw);
  const ms = sec * 1000;
  if (!/^\d+$/.test(String(raw).trim()) || ms > nowMs + 60_000 || nowMs - ms > JOB_LIMIT_S * 1000) {
    return { limited: true, startMs: nowMs, anchor: "collect", problem: `${JOB_START_ENV}="${String(raw).slice(0, 40)}" is not a usable job start time; the deadline starts at Collect instead (set-up time is NOT counted)` };
  }
  return { limited: true, startMs: Math.min(ms, nowMs), anchor: "job", problem: null };
}

/** archive.yml sets ARCHIVE_DEADLINE_REQUIRED=1 on its Collect step. Then a missing or unusable ARCHIVE_JOB_START_EPOCH is a hard
 *  error (the job-start step did not run or wrote garbage), never a silent run with no deadline or a deadline from the wrong
 *  moment. ensembles-om.yml and blend.yml never set the flag and stay unlimited. Returns the error text, or null when fine.
 *  Unset, "" and "0" = not required; any other value (even a typo like "true") = required, so a typo fails loudly. */
export const REQUIRED_ENV = "ARCHIVE_DEADLINE_REQUIRED";
export function requireDeadline(env, js) {
  const flag = String(env[REQUIRED_ENV] ?? "").trim();
  if (flag === "" || flag === "0") return null;
  if (js.anchor === "job" && !js.problem) return null;
  const raw = env[JOB_START_ENV];
  return `${REQUIRED_ENV}=${flag.slice(0, 20)} but ${JOB_START_ENV} is ${raw === undefined || raw === "" ? "missing" : `unusable ("${String(raw).slice(0, 40)}")`}. The archive job must know when it started: its first step writes it. No source was run, nothing was collected.`;
}
