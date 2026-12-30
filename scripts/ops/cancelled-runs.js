/* Finds runs of every scheduled workflow (see WATCHED) that ended "cancelled" and raises a tracked issue for each, once.
 *
 * Why: a run can end grey with no alert from its own steps. (1) GitHub keeps one pending run per concurrency group; a
 * newer run cancels the waiting one before any job starts (no jobs, no steps, nothing to report). (2) A job that hits
 * its timeout-minutes ends "cancelled", and a step that only says failure() never runs. Both lose a twice-daily
 * snapshot that cannot be refilled, so the hourly watchdog calls this. Called from .github/workflows/watchdog.yml.
 *
 * A hand-cancel looks the same; the issue text says so. Each run is reported once (marker `cancelled-run:<id>` in the
 * issue body or a comment). Nothing here closes an issue. All comment pages are read (an issue can pass 100 comments,
 * and a marker that falls off page 1 would be re-reported every hour). Open issues are queried on their own (30 recent
 * closed ones cannot hide an open one). An issue closed inside the look-back window is read for its markers (so a run
 * reported there is not reported again), but a NEW report is never commented onto a closed issue, where nobody looks:
 * the issue is reopened first (REST PATCH state=open) and then commented on, so the history stays in one place; if the
 * reopen fails, a new issue is opened instead. */
import { execFileSync } from "node:child_process";

/* Every scheduled workflow: all the files the Worker (workers/scheduler/index.js SCHEDULE) starts, plus every workflow with a
 * `schedule:` cron in .github/workflows. test/ops-cancelled-coverage.test.js derives that set from the code and fails when it
 * differs from this list, so a new scheduled workflow cannot be added without being watched (or exempted below, with a reason).
 * `label` reuses the label the workflow's own failure issue already carries where one exists (so a cancel lands on the issue
 * Brian already watches); the others get "<name>-failure", which GitHub creates on first use. `what` says what was lost. */
const W = (workflow, label, title, what, mainOnly = false) => ({ workflow, label, title, what, mainOnly });
export const WATCHED = [
  W("health.yml", "health-check-failure", "Data health check run cancelled", "hourly data health check (the next hour's run repeats it)"),
  W("archive.yml", "archive-failure", "Forecast archive run failed", "archive pass (Snow-Forecast, SNOTEL, NWS, ... — cannot be refilled later)", true),
  W("forecast.yml", "scrape-failure", "Forecast scrape failed", "forecast scrape (the sheet's numbers)"),
  W("backfill.yml", "archive-failure", "Forecast archive backfill failed", "history backfill pass"),
  W("blend.yml", "blend-failure", "Our forecast (live blend) run cancelled", "blend check/build (our forecast; a new model run may not be on the sheet yet)"),
  W("verify.yml", "verify-failure", "Scoring (verify) run failed", "scoring run (the accuracy numbers did not update)"),
  W("ensembles-om.yml", "ensembles-om-failure", "Open-Meteo ensemble pass run cancelled", "Open-Meteo ensemble pass and projections (one paced pass a day)"),
  W("temps.yml", "temps-failure", "Temperature build failed", "temperature build"),
  W("wind-obs.yml", "wind-obs-failure", "Wind observation collection failed", "wind observation collection (ECCC keeps ~28 days; the last 6 h are re-taken next hour)"),
  W("wind-world.yml", "wind-world-failure", "Wind observations outside North America failed", "wind collection outside North America (the sources keep at least 7 days; the next run re-takes them)"),
  W("extra-models.yml", "extra-models-failure", "Extra model collection failed (HRRR precip, HRDPS, AIGEFS)", "extra-model collection (HRRR precip, HRDPS, AIGEFS; some are kept only about a day upstream)"),
  W("dynamical-ens.yml", "dynamical-failure", "dynamical.org ensemble collection failed", "dynamical.org ensemble collection"),
  W("dynamical-history.yml", "dynamical-history-failure", "Dynamical history load failed", "dynamical.org history load"),
  W("nbm.yml", "nbm-failure", "NBM collection failed", "NBM collection"),
  W("om-ifs9.yml", "om-ifs9-failure", "ECMWF 9 km archive run failed", "ECMWF 9 km archive pass (open-meteo-ifs9, archive only)"),
  W("upper-air.yml", "upper-air-failure", "Upper-air profile collection failed", "upper-air profile collection"),
  W("nohrsc.yml", "nohrsc-failure", "NOHRSC snowfall collection failed", "NOHRSC snowfall truth collection"),
  W("longrange.yml", "longrange-failure", "Long-range odds run cancelled", "long-range odds build"),
  W("projections-dyn.yml", "projections-dyn-failure", "Shadow projections (dynamical.org) run cancelled", "shadow projections build"),
  W("season.yml", "season-failure", "Season-to-date build failed", "season-to-date build"),
  W("terrain3d-weather.yml", "terrain3d-weather-failure", "3D viewer weather build failed", "3D viewer weather build"),
  W("regional-eps.yml", "regional-eps-failure", "Regional ensemble collection run cancelled", "regional ensemble collection (DWD / MeteoSwiss keep files about 24 h)"),
  W("refit-blend.yml", "refit-failure", "Scheduled blend refit run cancelled", "weekly refit of the blend (the review of it is monthly)"),
  W("synoptic.yml", "synoptic-failure", "Synoptic capture failed", "Synoptic capture (paid trial; history may not be fetchable later; run backfill)", true),
  W("issued-score.yml", "issued-score-failure", "Issued-forecast weekly count run cancelled", "weekly issued-forecast export and sample count (rebuilt from git on the next run)"),
  W("forward-check.yml", "forward-check-failure", "Forward test weekly check run cancelled", "weekly data check of the blend-vs-ensemble forward test (run it again by hand)"),
  W("wind-dev.yml", "wind-dev-failure", "Wind development run failed", "weekly wind development pull and score (not the app's forecast; the next week run fetches what is missing)", true),
  W("hrrr-backfill.yml", "hrrr-backfill-failure", "HRRR backfill run cancelled", "HRRR precipitation backfill (disabled since 2026-11-19; listed so a re-enable is watched)"),
  W("normals.yml", "normals-failure", "Station history (normals) run cancelled", "monthly station-history build"),
  W("enso-history.yml", "enso-history-failure", "El Nino history run cancelled", "yearly El Nino history build"),
  W("buoy-study.yml", "buoy-study-failure", "Buoy study run cancelled", "one-off buoy study"),
];
/* Scheduled on purpose NOT watched. watchdog.yml: it runs this very script, a cancelled one is a displaced duplicate of another
 * watchdog run (the Worker and the GitHub cron both start it), and its own health is watched by watchdog-issue.js and
 * scheduler-stall.js. */
export const EXEMPT = { "guard.yml": "a newer push displaces a waiting run by design: the next run checks everything since the last checked commit; the health check watches that nothing stays unchecked", "watchdog.yml": "runs this script; its health is watched by watchdog-issue.js and scheduler-stall.js" };
export const LOOKBACK_HOURS = 26;
export const marker = (id) => `cancelled-run:${id}`;

/* Pure: which cancelled runs inside the look-back window have not been reported yet. */
export function unreported(runs, { now, reportedText = "", hours = LOOKBACK_HOURS }) {
  const cut = now - hours * 3600_000;
  return runs.filter((r) => r.conclusion === "cancelled" && Date.parse(r.created_at) >= cut && !reportedText.includes(marker(r.id)));
}

export function describe(run, jobCount, w) {
  const how = jobCount === 0
    ? "It was cancelled BEFORE any job started. That is what happens when a newer run arrives while another run is already waiting in the same concurrency group: GitHub cancels the older waiting run. This " + w.what + " did not run."
    : "It was cancelled while running (" + jobCount + " job(s) started). A job time limit is the likely cause; a hand cancel looks the same.";
  return [
    `Run: ${run.html_url}`, `Started: ${run.created_at} (${run.event})`, "",
    `A scheduled-or-manual ${w.workflow} run ended grey "cancelled", which raises no alert of its own.`, how, "",
    "If you cancelled it yourself, ignore this. Otherwise check that the next run covered it; the watchdog starts an overdue archive pass on its own.",
    "", `<!-- ${marker(run.id)} -->`,
  ].join("\n");
}

export const defaultGh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 50e6 }) || "null");
const defaultReopen = (path) => execFileSync("gh", ["api", "-X", "PATCH", path, "-f", "state=open"], { encoding: "utf8" });
export const defaultPost = (path, fields) => execFileSync("gh", ["api", "-X", "POST", path, ...Object.entries(fields).flatMap(([k, v]) => (Array.isArray(v) ? v.flatMap((x) => ["-f", `${k}[]=${x}`]) : ["-f", `${k}=${v}`]))], { encoding: "utf8" });

/* Every page of a list endpoint (100 per page). */
export function allPages(gh, path, { pageSize = 100, maxPages = 50 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const got = gh([`${path}${path.includes("?") ? "&" : "?"}per_page=${pageSize}&page=${page}`]);
    out.push(...got);
    if (got.length < pageSize) return out;
  }
  throw new Error(`${path}: more than ${maxPages * pageSize} items; refusing to guess what is missing`);
}

/* At most this many reports per workflow per pass; more cancelled runs than this are reported in ONE comment that lists them all
 * (with every marker, so none is reported again). Bounds the alert volume if many runs are cancelled at once (a hand cancel
 * of a queue, a GitHub incident). */
export const MAX_INDIVIDUAL = 3;
/* ...and at most this many report comments per workflow's issue in any rolling 24 h (counted from the timestamps of the comments
 * that carry a marker). Past it, new cancelled runs are HELD (still unreported, shown as ::warning every pass) and go out as one
 * comment once the cap frees up. A cancel every hour for a day is one issue with at most 6 comments, not 24. */
export const DAILY_CAP = 6;

export function describeMany(list, w) {
  return [
    `${list.length} ${w.workflow} runs ended grey "cancelled" (listed together because there are more than ${MAX_INDIVIDUAL}); each raises no alert of its own.`,
    "Causes: displaced from the concurrency queue before any job started, a job time limit, or a hand cancel (ignore those). Check that the next run covered the " + w.what + ".", "",
    ...list.map(({ run, jobs }) => `- ${run.html_url} started ${run.created_at} (${run.event}), ${jobs === 0 ? "cancelled BEFORE any job started" : `${jobs} job(s) had started`}`),
    "", ...list.map(({ run }) => `<!-- ${marker(run.id)} -->`),
  ].join("\n");
}

export async function main({ repo, now = Date.now(), gh = defaultGh, post = defaultPost, reopen = defaultReopen, log = console.log } = {}) {
  let raised = 0;
  const errors = [];
  for (const w of WATCHED) {
    try {
      raised += await passFor(w, { repo, now, gh, post, reopen, log });
    } catch (e) {
      // one workflow's lookup failing must not blind the others: keep going, then fail the step (loud) at the end
      errors.push(`${w.workflow}: ${String(e.message).slice(0, 160)}`);
      log(`::error title=Cancelled-run check failed for ${w.workflow}::${String(e.message).slice(0, 200)}`);
    }
  }
  log(raised ? `${raised} cancelled run(s) reported.` : `No unreported cancelled runs in the last ${LOOKBACK_HOURS} h (${WATCHED.length} workflows checked).`);
  if (errors.length) throw new Error(`cancelled-run check failed for ${errors.length} workflow(s): ${errors.join("; ")}`);
  return raised;
}

async function passFor(w, { repo, now, gh, post, reopen, log }) {
  const { workflow_runs: all } = gh([`repos/${repo}/actions/workflows/${w.workflow}/runs?status=cancelled&per_page=30`]);
  // archive.yml: a dispatch on a BRANCH never scrapes (ref guard), so a cancelled one lost nothing. A run whose head_branch is
  // missing from the answer is kept (reporting too much is the loud side).
  const runs = w.mainOnly ? all.filter((r) => r.head_branch === undefined || r.head_branch === "main") : all;
  const cut = now - LOOKBACK_HOURS * 3600_000;
  // Nothing cancelled inside the window: nothing to read (the issue lists and comment pages are only fetched when they can matter).
  if (!unreported(runs, { now, reportedText: "" }).length) return 0;
  // Open issues are queried alone (all pages); issues closed inside the window are queried alone too, for their markers
  // and as reopen candidates. Neither list can crowd out the other.
  const readIssues = () => ({
    open: allPages(gh, `repos/${repo}/issues?state=open&labels=${w.label}`),
    closed: allPages(gh, `repos/${repo}/issues?state=closed&labels=${w.label}&since=${new Date(cut).toISOString()}`)
      .filter((i) => Date.parse(i.closed_at) >= cut)
      .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at)),
  });
  let { open, closed } = readIssues();
  let text = "";
  let recent = 0; // report comments (marker present) written in the last 24 h
  const dayAgo = now - 24 * 3600_000;
  for (const i of [...open, ...closed]) {
    text += `${i.body ?? ""}\n`;
    if (String(i.body ?? "").includes("cancelled-run:") && Date.parse(i.created_at) >= dayAgo) recent++;
    for (const c of allPages(gh, `repos/${repo}/issues/${i.number}/comments`)) {
      text += `${c.body ?? ""}\n`;
      if (String(c.body ?? "").includes("cancelled-run:") && Date.parse(c.created_at) >= dayAgo) recent++;
    }
  }
  const fresh = unreported(runs, { now, reportedText: text });
  const allowed = DAILY_CAP - recent;
  if (fresh.length && allowed <= 0) {
    log(`::warning title=${w.workflow}: ${fresh.length} cancelled run(s) held back::${recent} report comments already written in the last 24 h (cap ${DAILY_CAP}); they will be reported in one comment when the cap frees up. Runs: ${fresh.map((r) => r.html_url).join(" ")}`);
    return 0;
  }
  const withJobs = fresh.map((run) => ({ run, jobs: gh([`repos/${repo}/actions/runs/${run.id}/jobs?per_page=1`]).total_count ?? 0 }));
  const posts = (withJobs.length > MAX_INDIVIDUAL || withJobs.length > allowed) ? [{ list: withJobs, body: describeMany(withJobs, w) }] : withJobs.map((x) => ({ list: [x], body: describe(x.run, x.jobs, w) }));
  let did = 0;
  for (const { list, body } of posts) {
    for (const { run, jobs } of list) log(`::error title=${w.workflow} run ${run.id} was cancelled::${jobs === 0 ? "displaced before any job started" : "cancelled mid-run (timeout?)"}; raising an issue`);
    let target = open[0];
    if (!target && closed.length) {
      // never comment onto a closed issue (nobody sees it): reopen it, or open a new one if the reopen is refused
      try { reopen(`repos/${repo}/issues/${closed[0].number}`); target = closed[0]; log(`::notice::reopened issue #${target.number} for ${w.workflow}`); } catch (e) { log(`::warning::could not reopen issue #${closed[0].number} (${String(e.message).slice(0, 120)}); opening a new issue`); }
    }
    if (target) post(`repos/${repo}/issues/${target.number}/comments`, { body });
    else post(`repos/${repo}/issues`, { title: w.title, body, labels: [w.label] });
    did += list.length;
    // the next post in this loop must find the issue we just opened or reopened: re-read
    ({ open, closed } = readIssues());
  }
  return did;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main({ repo: process.env.REPO }).catch((e) => { console.error(e); process.exit(1); });
}
