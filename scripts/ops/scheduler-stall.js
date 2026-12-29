/* "The scheduler stopped" alert. Called by the watchdog (.github/workflows/watchdog.yml) on every tick it manages to run.
 *
 * Why: the Cloudflare Worker (workers/scheduler) is the only reliable clock. Nothing reported when it stopped, and the watchdog's own
 * GitHub cron fired only 41 times in 15 days (median gap 7.4 h, max 21.2 h), so the watchdog cannot be trusted to be the clock either.
 * So whenever the watchdog does run, it checks three things and opens ONE deduped issue (label scheduler-stalled; the state
 * machine of watchdog-issue.js: open on the first bad tick, a reminder at most every 6 h, one "recovered" comment):
 *   1. For every workflow the Worker starts HOURLY (read from workers/scheduler/index.js SCHEDULE, `every: 1`), the newest
 *      workflow_dispatch run (any status, this run excluded) is no older than STALL_HOURS. Real history, 2026-12-06..21:
 *      the largest gap between consecutive dispatches of any of them was 1.0 h, so 3 h has no false alarms in 15 days.
 *   2. public/forecast.json (generatedAt, read from the checkout of main) is no older than FORECAST_HOURS. Real history (63 commits since
 *      11-20): normal gaps are 9-16.4 h (two scrapes a day), a single missed scrape is 24 h, and the 403 period had one 33 h gap.
 *      Above 30 h = two scrapes in a row missed; one missed scrape (24 h) is already covered by the scrape's own alerts.
 *      Since 2026-12-21 this is its OWN condition ("forecast-stale", label forecast-stale, its own issue): the scheduler is fine
 *      when only the scrape is stale (a Snow-Forecast block, a broken parser), so it must not blame the Worker and must not turn the
 *      watchdog job red every hour. Same state machine (open once, remind every 6 h, one recovered comment); the step stays GREEN
 *      for that condition alone (a ::warning:: is printed). Only the Worker / hourly workflows and the watchdog gap stay red.
 *      An UNREADABLE forecast.json (no usable generatedAt) is still an error (red): that is not "stale", it is "cannot tell".
 *   3. The previous watchdog run (any trigger, this run excluded) was no older than STALL_HOURS: the watchdog is the only monitor, so a
 *      silent gap in it is itself reported. Its age is always printed in the step summary.
 * An hourly workflow that the owner disabled by hand (REST state "disabled_manually", e.g. dynamical-history.yml, a one-time job that
 * is documented as disable-able) is skipped, and the summary says so. Any other non-active state (disabled_inactivity ...) stays
 * checked: the Worker's dispatch would fail on it and that is exactly a stall.
 * It cannot report when the Worker AND the watchdog's GitHub cron are both down: nothing is left to run it. */
import { appendFileSync, readFileSync } from "node:fs";
import { SCHEDULE } from "../../workers/scheduler/index.js";
import { defaultGh, defaultPost } from "./cancelled-runs.js";
import { runStateMachine } from "./watchdog-issue.js";

export const STALL_HOURS = 3;
export const FORECAST_HOURS = 30;
export const LABEL = "scheduler-stalled";
export const TITLE = "Scheduler stalled: hourly workflows are no longer being started";
export const FAIL_MARK = "<!-- scheduler-stalled:failing -->";
export const OK_MARK = "<!-- scheduler-stalled:recovered -->";
export const STALE_LABEL = "forecast-stale";
export const STALE_TITLE = "Forecast data is stale (over 30 h): the forecast scrape is the likely cause, not the scheduler";
export const STALE_FAIL_MARK = "<!-- forecast-stale:failing -->";
export const STALE_OK_MARK = "<!-- forecast-stale:recovered -->";
export const SKIP_STATE = "disabled_manually";
export const REQUIRED = SCHEDULE.filter((s) => s.required).map((s) => s.file);   // disabling these is itself an alert

export const hourlyFiles = (schedule = SCHEDULE) => [...new Set(schedule.filter((s) => s.every === 1).map((s) => s.file))];
const hours = (now, iso) => (now - Date.parse(iso)) / 3600_000;
const fmt = (h) => (h == null ? "never" : `${h.toFixed(1)} h`);

/* Pure. newest = { file: ISO time of the newest workflow_dispatch run, or null }, forecastAt/prevWatchdogAt ISO strings (prev may be null).
   skipped = files left out because the owner disabled them by hand (listed in the summary). Returns
   { stalled (RED: scheduler / watchdog), reasons, forecastStale (own condition, step stays green), staleReason, lines }. */
export function evaluate({ now, newest, forecastAt, prevWatchdogAt, skipped = [] }) {
  const reasons = [], lines = [];
  let forecastStale = false, staleReason = null;
  for (const [file, at] of Object.entries(newest)) {
    const h = at ? hours(now, at) : null;
    lines.push(`${file}: newest scheduler-started run ${fmt(h)} ago`);
    if (h === null || h > STALL_HOURS) reasons.push(`${file} was last started by the scheduler ${fmt(h)} ago (limit ${STALL_HOURS} h)`);
  }
  for (const f of skipped) lines.push(`${f}: skipped (disabled by hand in GitHub Actions)`);
  const fh = hours(now, forecastAt);
  lines.push(`public/forecast.json generatedAt ${fmt(fh)} ago (stale above ${FORECAST_HOURS} h)`);
  if (Number.isNaN(fh)) reasons.push(`public/forecast.json has an unreadable age (generatedAt "${String(forecastAt).slice(0, 40)}"): cannot tell whether the scrape is fresh`);
  else if (fh > FORECAST_HOURS) { forecastStale = true; staleReason = `public/forecast.json is ${fmt(fh)} old (limit ${FORECAST_HOURS} h; normal is under 17 h)`; }
  const ph = prevWatchdogAt ? hours(now, prevWatchdogAt) : null;
  lines.push(`previous watchdog run ${fmt(ph)} ago`);
  if (ph === null || ph > STALL_HOURS) reasons.push(`the previous watchdog run was ${fmt(ph)} ago: the watchdog (the only monitor) did not run for that long`);
  return { stalled: reasons.length > 0, reasons, forecastStale, staleReason, lines };
}

const failText = (reasons) => (runUrl, again) => `Run: ${runUrl}

The hourly scheduler (Cloudflare Worker, workers/scheduler) looks stopped or late. Checked by the watchdog, which is the only thing that notices:

${reasons.map((r) => `- ${r}`).join("\n")}

What this means: model runs, the live blend, wind observations and the archive are not being started on time; the numbers on the sheet get stale and live-only data (wind observations, HRRR/HRDPS) is lost for good while it stays down. Check the Worker's Cron Events in Cloudflare (a failed dispatch shows there as an error) and that its GITHUB_TOKEN secret has not expired.${again ? "\n\nThis is a reminder (at most every 6 hours while it continues)." : ""}

${FAIL_MARK}`;
const okText = (runUrl) => `Run: ${runUrl}

Recovered: the scheduler is starting the hourly workflows again, forecast.json is fresh and the watchdog ran on time. Close this issue if the cause is understood; a new stall will be commented here again.

${OK_MARK}`;

const staleText = (reason) => (runUrl, again) => `Run: ${runUrl}

The forecast data on the sheet is stale: ${reason}.

The scheduler itself looks fine (its hourly workflows are being started on time; if that changes there is a separate "scheduler stalled" issue). The likely cause is the forecast scrape (the Snow-Forecast block or a parser) or its push to main: open the latest "Forecast scrape" runs (forecast.yml) and read the first red step. Until it is fixed the sheet shows old numbers for days 1-3.${again ? "\n\nThis is a reminder (at most every 6 hours while it continues)." : ""}

${STALE_FAIL_MARK}`;
const staleOkText = (runUrl) => `Run: ${runUrl}

Recovered: public/forecast.json is fresh again (under ${FORECAST_HOURS} h old). Close this issue if the cause is understood; a new stale period will be commented here again.

${STALE_OK_MARK}`;

/* Impure: gather the evidence with REST calls (`gh` injectable). */
export function gather({ repo, runId, gh = defaultGh, readForecast = () => readFileSync(new URL("../../public/forecast.json", import.meta.url), "utf8"), files = hourlyFiles() }) {
  const newestOf = (path) => {
    const { workflow_runs: runs } = gh([path]);
    if (!Array.isArray(runs)) throw new Error(`${path}: no workflow_runs in the answer`);
    const times = runs.filter((r) => String(r.id) !== String(runId)).map((r) => r.created_at).filter(Boolean).sort();
    return times.length ? times.at(-1) : null;
  };
  const newest = {}, skipped = [];
  for (const f of files) {
    // a workflow the owner disabled by hand is not expected to be started (dynamical-history.yml is documented as disable-able)
    const wf = gh([`repos/${repo}/actions/workflows/${f}`]);
    if (!wf || typeof wf.state !== "string") throw new Error(`workflows/${f}: no state in the answer`);
    if (wf.state === SKIP_STATE && !REQUIRED.includes(f)) { skipped.push(f); continue; }
    newest[f] = newestOf(`repos/${repo}/actions/workflows/${f}/runs?event=workflow_dispatch&per_page=5`);
  }
  const prevWatchdogAt = newestOf(`repos/${repo}/actions/workflows/watchdog.yml/runs?per_page=5`);
  const forecastAt = JSON.parse(readForecast()).generatedAt;
  if (!forecastAt || Number.isNaN(Date.parse(forecastAt))) throw new Error(`public/forecast.json has no usable generatedAt (${String(forecastAt).slice(0, 40)})`);
  return { newest, prevWatchdogAt, forecastAt, skipped };
}

export async function main({ repo, runId, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log, summary = () => {}, readForecast } = {}) {
  const ev = evaluate({ now, ...gather({ repo, runId, gh, ...(readForecast ? { readForecast } : {}) }) });
  summary(`**Scheduler check** (${ev.stalled ? "STALLED" : "ok"}${ev.forecastStale ? "; forecast data STALE (own issue, step stays green)" : ""})\n\n${ev.lines.map((l) => `- ${l}`).join("\n")}\n`);
  if (ev.stalled) for (const r of ev.reasons) log(`::error title=Scheduler stalled::${r}`);
  if (ev.forecastStale) log(`::warning title=Forecast data is stale::${ev.staleReason}. The scheduler is not the cause; see the forecast-stale issue.`);
  if (!ev.stalled && !ev.forecastStale) log(`scheduler ok: ${ev.lines.join("; ")}`);
  // two independent conditions, two issues, the same state machine each
  const sm = { repo, runUrl, now, gh, post, log };
  const act = await runStateMachine({ ...sm, failed: ev.stalled, label: LABEL, title: TITLE, failMark: FAIL_MARK, okMark: OK_MARK, failText: failText(ev.reasons), okText, what: "scheduler-stalled" });
  let staleAct = "none";
  try {
    staleAct = await runStateMachine({ ...sm, failed: ev.forecastStale, label: STALE_LABEL, title: STALE_TITLE, failMark: STALE_FAIL_MARK, okMark: STALE_OK_MARK, failText: staleText(ev.staleReason ?? ""), okText: staleOkText, what: "forecast-stale" });
  } catch (e) {
    // could not raise the stale issue: that is not quiet. Red this tick (the scheduler issue above has already been handled).
    log(`::error title=Forecast-stale issue could not be raised::${String(e.message).slice(0, 200)}`);
    return { ...ev, act, staleAct: "error", stalled: true, reasons: [...ev.reasons, `could not raise the forecast-stale issue: ${String(e.message).slice(0, 100)}`] };
  }
  return { ...ev, act, staleAct };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sum = process.env.GITHUB_STEP_SUMMARY;
  main({ repo: process.env.REPO, runId: process.env.RUN_ID, runUrl: process.env.RUN_URL, summary: (t) => { if (sum) appendFileSync(sum, t + "\n"); } })
    .then((r) => { if (r.stalled) process.exit(1); })
    .catch((e) => { console.error(`::error title=Scheduler check could not run::${String(e.message).slice(0, 300)}`); process.exit(1); });
}
