/* Tabulator scheduler (Cloudflare Worker cron). Every hour it starts the
   GitHub workflows that are due, via workflow_dispatch. This is the clock
   for almost every job: the GitHub cron lines were removed 2026-11-23. The
   exceptions that keep a GitHub cron are the watchdog (an independent backstop,
   so one clock failing cannot silence it), the monthly/yearly jobs and
   backfill. Every workflow has a concurrency group and done markers, so a
   duplicate start costs a minute and re-archives nothing.

   Secret: GITHUB_TOKEN, a fine-grained token for briantafel/Tabulator with
   "Actions: Read and write" only. Entered by Brian in Cloudflare, never in chat.

   Failures are loud: a dispatch that GitHub refuses makes the cron invocation
   throw, which shows as an error in the Worker's Cron Events log, and the
   watchdog workflow (hourly, started from here too) checks the archive. */

import { runWatchdogSafely, runWatchdog, sendPush } from "./watchdog.js";

// workflow file → every N hours (hour of day % N === offset)
export const SCHEDULE = [
  { file: "watchdog.yml", every: 1, offset: 0 },
  { file: "dynamical-history.yml", every: 1, offset: 0 },
  // 2026-11-23: wind observations (ECCC keeps ~28 days; every missed hour is permanent). Each run re-takes the last 6 h.
  { file: "wind-obs.yml", every: 1, offset: 0 },
  { file: "regional-eps.yml", every: 3, offset: 1 },   // 01, 04, … UTC: after DWD/MeteoSwiss publish
  { file: "dynamical-ens.yml", every: 3, offset: 2 },
  { file: "nbm.yml", every: 3, offset: 2 },
  { file: "upper-air.yml", every: 3, offset: 0 },
  // 2026-11-18: HRRR precipitation, Canada's HRDPS (Datamart keeps ~1 day), NOAA AIGEFS.
  { file: "extra-models.yml", every: 1, offset: 0 },
  // hrrr-backfill.yml removed 2026-11-23: BACKFILL COMPLETE on 2026-11-19 and the workflow is disabled.
  // Daily (2026-11-11): one paced Open-Meteo ensemble pass (~90 min) after
  // ECMWF's 00z is on Open-Meteo, then the dynamical.org shadow build, which
  // compares itself against that pass.
  { file: "ensembles-om.yml", every: 24, offset: 8 },
  { file: "projections-dyn.yml", every: 24, offset: 10 },
  // 2026-11-16: the scoring job and the temperature build were on GitHub's
  // cron only, and GitHub skipped them (no verify run on 11-16 until Brian
  // asked). verify after the 02:30 archive run and the 08:13 ensemble pass;
  // temps after each main model cycle, as temps.yml's own cron says.
  // 2026-11-16: our live forecast (blend), an hour before the ensemble pass.
  // Our forecast twice a day, on Snow-Forecast's rhythm (Brian, 2026-11-18:
  // "Same times as snow-forecast... Their schedule is perfect for skiers").
  // 07 UTC rather than SF's 06: ECMWF's 00z isn't on Open-Meteo until ~07.
  // 21 UTC = 4:07 PM ET, all three 12z runs are out.
  // Snow-Forecast scrape (2026-11-19): GitHub's cron skipped the 06:15 run, so
  // the app opened on the 19th still starting at the 18th. Same two slots.
  { file: "forecast.yml", every: 24, offset: 6 },
  { file: "forecast.yml", every: 24, offset: 21 },
  // 2026-11-22 (Brian): our forecast timed to model updates. This only WAKES blend.yml; its `check` job builds when a model
  // has a run the last blend did not use (GFS and GEM every 6-12 h, ECMWF 12 h), so most wakes end there.
  // 2026-11-25 (Brian): wake it HOURLY (was every 3 h), so a new run is picked up within the hour, not up to 3 h late.
  { file: "blend.yml", every: 1, offset: 0 },
  { file: "verify.yml", every: 24, offset: 9 },
  { file: "temps.yml", every: 6, offset: 5 },
  // 2026-11-23 (ops review): these were on GitHub's cron only, the clock the Worker exists to replace. Their GitHub
  // cron lines stay as a backup until the Worker is seen starting them; then remove the lines.
  // archive: 30 min after the app's own scrape (forecast.yml, 06:07 / 21:07), so minute 45 (2nd cron trigger).
  { file: "archive.yml", every: 24, offset: 6, minute: 45 },
  { file: "archive.yml", every: 24, offset: 21, minute: 45 },
  { file: "season.yml", every: 24, offset: 14 },    // SNOTEL's daily values are in by mid-morning Mountain
  { file: "nohrsc.yml", every: 24, offset: 15 },    // after the 12 UTC analysis
  // longrange was 10:27, "after projections-dyn.yml (10:07)". 11:07 keeps that order without a third cron trigger.
  { file: "longrange.yml", every: 24, offset: 11 },
  // 2026-12-14 (Brian): the weekly refit review was on GitHub's cron only (Monday 14:17) and did not start on 12-14 at all
  // (the 12-08 run was ~13 h late). Monday (dow 1, UTC) 14:07: after verify (09:07, build ~50 min, job under 2 h) has scored
  // the weekend. The GitHub cron line stays as a backup; its concurrency group makes a second start harmless.
  { file: "refit-blend.yml", every: 24, offset: 14, dow: 1 },
];

// An entry without `minute` starts at :07 (the hourly trigger). `minute: 45` needs its own cron trigger in
// wrangler.toml; test/scheduler.test.js fails if an entry names a minute no trigger fires at.
export const DEFAULT_MINUTE = 7;
// `dow` (0 = Sunday … 6 = Saturday, UTC) on an entry restricts it to that weekday. Called without a weekday, due() does
// not filter on it (the per-hour table tests); the Worker always passes the real weekday.
export function due(hour, schedule = SCHEDULE, minute = DEFAULT_MINUTE, dow = undefined) {
  return [...new Set(schedule
    .filter((s) => (s.minute ?? DEFAULT_MINUTE) === minute && hour % s.every === s.offset % s.every
      && (s.dow === undefined || dow === undefined || s.dow === dow))
    .map((s) => s.file))];
}

async function dispatch(env, file) {
  const r = await fetch(`https://api.github.com/repos/${env.REPO}/actions/workflows/${file}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "tabulator-scheduler",
    },
    body: JSON.stringify({ ref: "main" }),
  });
  // 204 = started. 422 = workflow disabled (e.g. history finished): not an error.
  if (r.status === 204 || r.status === 422) return `${file}: ${r.status === 204 ? "started" : "disabled, skipped"}`;
  throw new Error(`${file}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
}

/* Starts the due workflows. Throws if a dispatch fails (loud), exactly as before the watchdog was added. */
async function startDueWorkflows(event, env) {
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN secret is not set");
    const t = new Date(event.scheduledTime);
    const files = due(t.getUTCHours(), SCHEDULE, t.getUTCMinutes(), t.getUTCDay());
    const results = await Promise.allSettled(files.map((f) => dispatch(env, f)));
    const failed = results.filter((r) => r.status === "rejected").map((r) => r.reason.message);
    console.log(results.filter((r) => r.status === "fulfilled").map((r) => r.value).join("; "));
    if (failed.length) throw new Error("dispatch failed: " + failed.join("; "));
}

export default {
  async scheduled(event, env) {
    // 1. The scheduler's own job comes first and is never skipped or delayed by the watchdog.
    let dispatchError = null;
    try { await startDueWorkflows(event, env); } catch (e) { dispatchError = e; }
    // 2. Freshness watchdog, once an hour at :07 (not on the :45 trigger). runWatchdogSafely never throws.
    if (new Date(event.scheduledTime).getUTCMinutes() === DEFAULT_MINUTE) await runWatchdogSafely(env, event.scheduledTime);
    // 3. A failed dispatch still fails the invocation, as before.
    if (dispatchError) throw dispatchError;
  },
  // GET https://tabulator-scheduler.<you>.workers.dev/ shows what the next hours start (no token needed).
  async fetch(request, env) {
    const url = new URL(request.url);
    // GET /watchdog: a DRY RUN of the freshness watchdog. Measures everything, prints what it would send, sends nothing,
    // writes nothing. POST /watchdog/test-push (Authorization: Bearer <the NTFY_TOPIC value>) sends one real test push.
    if (url.pathname === "/watchdog") {
      const r = await runWatchdogSafelyDry(env);
      return new Response(r, { headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === "/watchdog/test-push" && request.method === "POST") {
      const given = request.headers.get("Authorization") || "";
      if (!env.NTFY_TOPIC || given !== `Bearer ${env.NTFY_TOPIC}`) return new Response("forbidden\n", { status: 403 });
      const res = await sendPush(env, { title: "[Tabulator] TEST: watchdog push works", body: "This is a test push from the Tabulator freshness watchdog. If you can read this on your phone, delivery works.", priority: "default", tags: "white_check_mark" }, fetch);
      return new Response(res.ok ? "sent\n" : `FAILED: ${res.error}\n`, { status: res.ok ? 200 : 502 });
    }
    const now = Date.now();
    const lines = [0, 1, 2, 3].flatMap((d) => {
      const t = new Date(now + d * 3600e3), x = t.getUTCHours(), hh = String(x).padStart(2, "0"), wd = t.getUTCDay();
      return [[7, due(x, SCHEDULE, 7, wd)], [45, due(x, SCHEDULE, 45, wd)]].filter(([, f]) => f.length).map(([m, f]) => `${hh}:${String(m).padStart(2, "0")} UTC  ${f.join(", ")}`);
    });
    return new Response(lines.join("\n") + "\n", { headers: { "content-type": "text/plain" } });
  },
};

async function runWatchdogSafelyDry(env) {
  try {
    const r = await runWatchdog({ env, dry: true, forceHeartbeat: true });
    return r.report + "\n";
  } catch (e) { return `watchdog dry run FAILED: ${e.message}\n`; }
}
