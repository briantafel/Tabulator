/* Every scheduled job and data source, and how to tell it is healthy. Read by scripts/ops/health-check.mjs (hourly,
 * .github/workflows/health.yml). test/ops-health.test.js fails when a workflow with a cron, a Worker SCHEDULE entry or a
 * workflow started by another one is missing from JOBS (or EXEMPT with a reason), and when a collector has a source that no
 * entry in SOURCES watches. Plain arithmetic only; limits are hours.
 *
 * owner = the standing agent who fixes it (.claude/agents/<owner>.md). */
import { readFileSync } from "node:fs";

/* ---------------- jobs: the newest SUCCESSFUL run on main must be younger than maxAgeH, and fewer than failLimit of the
 * newest finished runs in a row may have failed. maxAgeH null = started by events, not a clock: only failures count.
 * notBefore: a job that has never been due yet (shown as "waiting", not as healthy). A green run is not proof of data:
 * SOURCES below checks what arrived. */
/* A collector behind a switch that is off must not go red: failures of hand-started runs still count. */
const FLAGS_JSON = JSON.parse(readFileSync(new URL("../../public/flags.json", import.meta.url), "utf8"));
export const coopChecks = (on) => on
  ? { job: [40, { notBefore: "2026-12-31T00:00:00Z" }], files: [40, 48, { notBefore: "2026-12-31T00:00:00Z", historyFrom: "2027-01-08T00:00:00Z" }] }
  : { job: [null, {}], files: [Infinity, Infinity, { notBefore: "9999-01-01T00:00:00Z", historyFrom: "9999-01-01T00:00:00Z", minRatio: 0 }] };
const COOP = coopChecks(FLAGS_JSON["ops.nwsCoopArchive"] === "on");
const J = (file, owner, everyH, maxAgeH, failLimit, extra = {}) => ({ file, owner, everyH, maxAgeH, failLimit, ...extra });
export const JOBS = [
  J("watchdog.yml", "ops", 1, 3, 3),
  J("guard.yml", "ops", 1, 3, 2, { required: true }),
  J("dynamical-history.yml", "data-engineer", 1, 6, 3),
  J("wind-obs.yml", "data-engineer", 1, 3, 3),
  J("wind-world.yml", "data-engineer", 6, 14, 2),
  J("regional-eps.yml", "data-engineer", 3, 10, 3),
  J("dynamical-ens.yml", "data-engineer", 3, 10, 2),
  J("nbm.yml", "data-engineer", 3, 10, 2),
  J("upper-air.yml", "data-engineer", 3, 10, 2),
  J("om-ifs9.yml", "data-engineer", 2, 8, 2),
  J("om-gem-parts.yml", "data-engineer", 1, 6, 3, { notBefore: "2026-12-29T00:00:00Z" }),   // started by blend.yml
  J("nws-coop.yml", "data-engineer", 12, COOP.job[0], 2, COOP.job[1]),   // started by archive.yml
  J("extra-models.yml", "data-engineer", 1, 4, 3),
  J("ensembles-om.yml", "data-engineer", 24, 30, 1),
  J("projections-dyn.yml", "ops", 24, 30, 1),
  J("forecast.yml", "ops", 12, 18, 2),
  J("blend.yml", "ops", 1, 4, 3),
  J("verify.yml", "forecasting", 24, 30, 1),
  J("temps.yml", "forecasting", 6, 14, 2),
  J("archive.yml", "data-engineer", 12, 18, 2),
  J("terrain3d-weather.yml", "product-ux", 3, 10, 2),
  J("season.yml", "data-engineer", 24, 30, 1),
  J("nohrsc.yml", "data-engineer", 24, 30, 1),
  J("longrange.yml", "forecasting", 24, 30, 1),
  J("refit-blend.yml", "forecasting", 168, 192, 1),
  J("issued-score.yml", "forecasting", 168, 192, 1),
  J("forward-check.yml", "forecasting", 168, 192, 1, { notBefore: "2026-12-30T18:00:00Z" }),
  J("wind-dev.yml", "forecasting", 168, 192, 1, { notBefore: "2027-01-05T20:00:00Z" }),
  J("backfill.yml", "data-engineer", 24, 40, 1),
  J("scorecard.yml", "forecasting", 24, 50, 2, { notBefore: "2027-01-05T00:00:00Z" }),   // starts itself after a green verify.yml
  J("synoptic.yml", "data-engineer", 24, 48, 1),      // GitHub cron only: starts 5-19 h late
  J("normals.yml", "data-engineer", 744, 840, 1),
  J("enso-history.yml", "data-engineer", 8760, 9000, 1),
  J("buoy-study.yml", "forecasting", 8760, 9000, 1),
  // started by another workflow or by a push
  J("pages.yml", "ops", null, null, 2),
  J("regional-map.yml", "product-ux", 12, 30, 2),
  J("terrain-refresh.yml", "product-ux", 12, 30, 2),
  J("deploy-scheduler.yml", "ops", null, null, 1),
];

export const EXEMPT = {
  "health.yml": "this check itself; the watchdog (scheduler-stall.js) notices when the Worker stops starting it",
  "hrrr-backfill.yml": "one-time backfill, finished 2026-11-19 and disabled",
  "gust-backfill.yml": "one-time backfill, started by hand",
  "nbm-backfill.yml": "one-time backfill, started by hand (restarts itself until done)",
  "terrain-publish.yml": "a part of terrain-refresh.yml (reusable workflow), covered by it",
  "terrain-render.yml": "a part of terrain-refresh.yml (reusable workflow), covered by it",
};

/* ---------------- public files the app reads (checkout of main). minResorts = fraction of the app's resorts the file
 * must hold; minCount = a plain floor where only some resorts can appear. */
const F = (file, owner, maxAgeH, extra = {}) => ({ type: "public", id: `file-${file.replace(/^public\//, "").replace(/\.json$/, "").replace(/\//g, "-")}`, file, owner, maxAgeH, ...extra });
export const PUBLIC_FILES = [
  F("public/forecast.json", "ops", 18, { minResorts: 0.97, noFailures: "failures", paid: true }),
  F("public/history.json", "data-engineer", 18, { field: "updatedAt" }),
  F("public/reports.json", "data-engineer", 18, { minResorts: 0.97 }),
  F("public/weather.json", "data-engineer", 18, { minResorts: 0.97 }),
  F("public/blend-forecast.json", "ops", 6, { minResorts: 0.97 }),
  F("public/editorial.json", "product-ux", 18),
  F("public/editorial-ours.json", "product-ux", 6),
  F("public/calibration.json", "data-engineer", 30, { field: "updatedAt", minResorts: 0.97, paid: true }),
  F("public/projections.json", "data-engineer", 30, { minResorts: 0.97 }),
  F("public/projections-dyn.json", "ops", 30, { minResorts: 0.97 }),
  F("public/longrange.json", "forecasting", 30, { minResorts: 0.97 }),
  F("public/season.json", "data-engineer", 30, { minCount: 30 }),
  F("public/temps.json", "forecasting", 14, { minResorts: 0.97 }),
  F("public/terrain3d/weather_today.json", "product-ux", 10),
];

/* ---------------- what arrived in R2. Needs the R2 secrets; without them every one of these is UNKNOWN. */
// From the run manifests in runs/: newest OK entry for the source, and its counts against the median of earlier OK runs.
const M = (source, owner, maxAgeH, extra = {}) => ({ type: "manifest", id: `source-${source}`, source, owner, maxAgeH, minRatio: 0.5, counts: ["rows"], ...extra });
export const MANIFEST_SOURCES = [
  M("snow-forecast", "data-engineer", 18, { paid: true }),
  M("nws", "data-engineer", 18),
  M("onthesnow", "data-engineer", 18),
  M("snotel", "data-engineer", 18),
  M("bc-asws", "data-engineer", 18),
  M("eccc-daily", "data-engineer", 18),
  M("slf", "data-engineer", 18),
  M("amedas", "data-engineer", 18),
  M("cocorahs", "data-engineer", 18),
  M("snodas", "data-engineer", 18),
  M("open-meteo-ensemble", "data-engineer", 30),
  M("open-meteo-forecast", "ops", 14),
  M("wind-obs", "data-engineer", 3, { idMatch: /Z-wind-(\d|local)/, counts: ["rows", "eccc_stations", "nws_stations"] }),
];

// From the archive files themselves (name starts with the model cycle): age of the newest upload, age of its cycle, and
// the bytes uploaded in the last windowH against the median of the seven windows before it.
const A = (id, source, owner, maxAgeH, maxCycleAgeH, windowH, extra = {}) => ({ type: "files", id: `source-${id}`, source, owner, maxAgeH, maxCycleAgeH, windowH, minRatio: 0.4, ...extra });
export const FILE_SOURCES = [
  A("open-meteo-ifs9", "open-meteo-ifs9", "data-engineer", 14, 30, 24),
  A("open-meteo-gem_hrdps_continental", "open-meteo-gem_hrdps_continental", "data-engineer", 14, 20, 24, { notBefore: "2026-12-29T00:00:00Z", historyFrom: "2027-01-04T00:00:00Z" }),
  A("open-meteo-gem_regional", "open-meteo-gem_regional", "data-engineer", 14, 20, 24, { notBefore: "2026-12-29T00:00:00Z", historyFrom: "2027-01-04T00:00:00Z" }),
  A("open-meteo-gem_global", "open-meteo-gem_global", "data-engineer", 24, 36, 48, { notBefore: "2026-12-29T00:00:00Z", historyFrom: "2027-01-07T00:00:00Z" }),
  A("nws-coop", "nws-coop", "data-engineer", COOP.files[0], COOP.files[1], 48, { match: /-nwscoop-/, ...COOP.files[2] }),
  A("nbm", "nbm", "data-engineer", 14, 20, 24, { match: /-nbm-/ }),
  A("nbm-gust", "nbm", "data-engineer", 14, 20, 24, { match: /-nbmgust-/ }),
  A("hrrr-surface", "noaa-hrrr", "data-engineer", 14, 20, 24, { match: /-hrrr-sfc-/ }),
  A("hrrr-gust", "noaa-hrrr", "data-engineer", 14, 20, 24, { match: /-hrrr-gust-sfc-/ }),
  A("hrrr-profile", "noaa-hrrr", "data-engineer", 14, 20, 24, { match: /-hrrr-prof-/ }),
  A("hrdps", "msc-hrdps", "data-engineer", 16, 22, 24),
  A("aigefs", "noaa-aigefs", "data-engineer", 30, 36, 48),
  A("gefs-profile", "noaa-gefs", "data-engineer", 30, 36, 48),
  A("ecmwf-opendata", "ecmwf-opendata", "data-engineer", 30, 36, 48),
  A("dwd-icon-eps", "dwd-icon-eps", "data-engineer", 18, 30, 24),
  A("meteoswiss-icon-eps", "meteoswiss-icon-eps", "data-engineer", 18, 30, 24),
  A("dynamical-ens", "dynamical-ens", "data-engineer", 14, 30, 24),
  A("nohrsc-snowfall", "nohrsc-snowfall", "data-engineer", 30, 48, 48),
];

// Single objects or folders: the newest LastModified must be younger than maxAgeH.
const O = (id, prefix, owner, maxAgeH, extra = {}) => ({ type: "object", id, prefix, owner, maxAgeH, ...extra });
export const OBJECTS = [
  O("verify-pairs", "verify/latest/pairs.parquet", "forecasting", 30),
  O("issued-state", "issued/state.json", "forecasting", 192),
  O("forward-check-state", "issued/forward/check-state.json", "forecasting", 192, { notBefore: "2026-12-30T18:00:00Z" }),
  O("synoptic-capture", "paid/synoptic/manifest/", "data-engineer", 48, { paid: true, workflow: "synoptic.yml", hint: "The daily run stays green and collects nothing while the SYNOPTIC_TOKEN secret is missing: add it, or disable the workflow if the trial is not wanted." }),
  O("terrain3d-scores", "terrain3d/scores/", "product-ux", 12),
];

// State files that hold one "archived up to" time per resort or station.
export const STATES = [
  // every resort that the collector tracks must be current
  { type: "state", id: "wind-obs-resorts", key: "wind-obs-state/eccc.json", field: "eccc", owner: "data-engineer", maxAgeH: 6, maxStaleShare: 0 },
  // over 200 stations in several countries; single stations go quiet, so red only when more than a tenth are behind.
  // maxAgeByPrefix (Brian approved 2026-12-28): Météo-France (mf:) only. It publishes once a day, ~06:45-07:10 UTC, data to
  // 03-04 UTC, so a healthy station is up to ~29 h old at the 08:07 check (same minute as the pull). Others stay 24 h.
  { type: "state", id: "wind-world-stations", key: "wind-world-state/live.json", field: "stations", owner: "data-engineer", maxAgeH: 24, maxAgeByPrefix: { "mf:": 36 }, maxStaleShare: 0.1, expected: "scripts/archive/wind-world-stations.json" },
];

/* Source names that are NOT watched for freshness, with the reason (the test reads this). */
export const UNWATCHED_SOURCES = {
  "open-meteo-previous-runs": "backfill.yml itself checks every resort x model up to yesterday and fails when behind",
  "station-gust": "one-off pull of past winters for the wind test (station-gust.yml, started by hand); its runs are fixed past dates, so it has no freshness",
};

export const R2_CHECKS = [...MANIFEST_SOURCES, ...FILE_SOURCES, ...OBJECTS, ...STATES];
