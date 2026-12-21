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
 *      Alert above 30 h = two scrapes in a row missed; one missed scrape (24 h) is already covered by the scrape's own alerts.
 *   3. The previous watchdog run (any trigger, this run excluded) was no older than STALL_HOURS: the watchdog is the only monitor, so a
 *      silent gap in it is itself reported. Its age is always printed in the step summary.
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

export const hourlyFiles = (schedule = SCHEDULE) => [...new Set(schedule.filter((s) => s.every === 1).map((s) => s.file))];
const hours = (now, iso) => (now - Date.parse(iso)) / 3600_000;
const fmt = (h) => (h == null ? "never" : `${h.toFixed(1)} h`);

/* Pure. newest = { file: ISO time of the newest workflow_dispatch run, or null }, forecastAt/prevWatchdogAt ISO strings (prev may be null). */
export function evaluate({ now, newest, forecastAt, prevWatchdogAt }) {
  const reasons = [], lines = [];
  for (const [file, at] of Object.entries(newest)) {
    const h = at ? hours(now, at) : null;
    lines.push(`${file}: newest scheduler-started run ${fmt(h)} ago`);
    if (h === null || h > STALL_HOURS) reasons.push(`${file} was last started by the scheduler ${fmt(h)} ago (limit ${STALL_HOURS} h)`);
  }
  const fh = hours(now, forecastAt);
  lines.push(`public/forecast.json generatedAt ${fmt(fh)} ago (alert above ${FORECAST_HOURS} h)`);
  if (!(fh <= FORECAST_HOURS)) reasons.push(`public/forecast.json is ${fmt(fh)} old (limit ${FORECAST_HOURS} h; normal is under 17 h)`);
  const ph = prevWatchdogAt ? hours(now, prevWatchdogAt) : null;
  lines.push(`previous watchdog run ${fmt(ph)} ago`);
  if (ph === null || ph > STALL_HOURS) reasons.push(`the previous watchdog run was ${fmt(ph)} ago: the watchdog (the only monitor) did not run for that long`);
  return { stalled: reasons.length > 0, reasons, lines };
}

const failText = (reasons) => (runUrl, again) => `Run: ${runUrl}

The hourly scheduler (Cloudflare Worker, workers/scheduler) looks stopped or late. Checked by the watchdog, which is the only thing that notices:

${reasons.map((r) => `- ${r}`).join("\n")}

What this means: model runs, the live blend, wind observations and the archive are not being started on time; the numbers on the sheet get stale and live-only data (wind observations, HRRR/HRDPS) is lost for good while it stays down. Check the Worker's Cron Events in Cloudflare (a failed dispatch shows there as an error) and that its GITHUB_TOKEN secret has not expired.${again ? "\n\nThis is a reminder (at most every 6 hours while it continues)." : ""}

${FAIL_MARK}`;
const okText = (runUrl) => `Run: ${runUrl}

Recovered: the scheduler is starting the hourly workflows again, forecast.json is fresh and the watchdog ran on time. Close this issue if the cause is understood; a new stall will be commented here again.

${OK_MARK}`;

/* Impure: gather the evidence with REST calls (`gh` injectable). */
export function gather({ repo, runId, gh = defaultGh, readForecast = () => readFileSync(new URL("../../public/forecast.json", import.meta.url), "utf8"), files = hourlyFiles() }) {
  const newestOf = (path) => {
    const { workflow_runs: runs } = gh([path]);
    if (!Array.isArray(runs)) throw new Error(`${path}: no workflow_runs in the answer`);
    const times = runs.filter((r) => String(r.id) !== String(runId)).map((r) => r.created_at).filter(Boolean).sort();
    return times.length ? times.at(-1) : null;
  };
  const newest = {};
  for (const f of files) newest[f] = newestOf(`repos/${repo}/actions/workflows/${f}/runs?event=workflow_dispatch&per_page=5`);
  const prevWatchdogAt = newestOf(`repos/${repo}/actions/workflows/watchdog.yml/runs?per_page=5`);
  const forecastAt = JSON.parse(readForecast()).generatedAt;
  if (!forecastAt || Number.isNaN(Date.parse(forecastAt))) throw new Error(`public/forecast.json has no usable generatedAt (${String(forecastAt).slice(0, 40)})`);
  return { newest, prevWatchdogAt, forecastAt };
}

export async function main({ repo, runId, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log, summary = () => {}, readForecast } = {}) {
  const ev = evaluate({ now, ...gather({ repo, runId, gh, ...(readForecast ? { readForecast } : {}) }) });
  summary(`**Scheduler check** (${ev.stalled ? "STALLED" : "ok"})\n\n${ev.lines.map((l) => `- ${l}`).join("\n")}\n`);
  if (ev.stalled) for (const r of ev.reasons) log(`::error title=Scheduler stalled::${r}`);
  else log(`scheduler ok: ${ev.lines.join("; ")}`);
  const act = await runStateMachine({ repo, failed: ev.stalled, runUrl, now, gh, post, log, label: LABEL, title: TITLE, failMark: FAIL_MARK, okMark: OK_MARK, failText: failText(ev.reasons), okText, what: "scheduler-stalled" });
  return { ...ev, act };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sum = process.env.GITHUB_STEP_SUMMARY;
  main({ repo: process.env.REPO, runId: process.env.RUN_ID, runUrl: process.env.RUN_URL, summary: (t) => { if (sum) appendFileSync(sum, t + "\n"); } })
    .then((r) => { if (r.stalled) process.exit(1); })
    .catch((e) => { console.error(`::error title=Scheduler check could not run::${String(e.message).slice(0, 300)}`); process.exit(1); });
}
