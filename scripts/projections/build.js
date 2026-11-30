/* Build public/projections.json and public/calibration.json from one
 * archive run.
 *
 *   node scripts/projections/build.js <archiveOutDir> [publicDir]
 *
 * Reads the raw ensemble responses the archive collector just saved
 * (<out>/raw/open-meteo-ensemble/<resort>-<model>.json.gz), the app's own
 * Snow-Forecast file (public/forecast.json) and the previous calibration.
 * Writes both files; never touches anything else. A resort with no
 * ensemble data is simply absent — the app treats absent as "no
 * projection", never as zero snow. See lib.js for the reasoning.
 */

import { readFile, writeFile, access } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { slrLineFor,
  dailyByMember, pool, summarize, runEvidence, learn, correct, projectionDates, PROJECTION_DAYS, EWMA_ALPHA,
} from "./lib.js";

const MODELS = ["ecmwf_ifs025", "gfs025"];
const root = new URL("../..", import.meta.url).pathname;
const outDir = process.argv[2];
const pub = process.argv[3] ?? `${root}public`;
if (!outDir) { console.error("usage: build.js <archiveOutDir> [publicDir]"); process.exit(2); }

const log = (s) => console.error(s);
const exists = (p) => access(p).then(() => true, () => false);
const readJson = async (p, fallback) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return fallback; } };

const resorts = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8")).resorts
  .filter((r) => !r.archiveOnly); // projections feed the app; archiveOnly resorts are not in it
const forecast = await readJson(`${pub}/forecast.json`, null);
if (!forecast?.resorts?.length) { log("no public/forecast.json — nothing to calibrate against"); process.exit(1); }
if (forecast.synthetic) { log("forecast.json is sample data — refusing to learn from it"); process.exit(1); }
const sfById = Object.fromEntries(forecast.resorts.map((r) => [r.id, r]));
const prevCal = await readJson(`${pub}/calibration.json`, { resorts: {} });
/* A judged SLR (promote-temps.yml writes public/slr.json only when every lead
   was promoted). Anything else → no snowSlr, and the app keeps 7:1. */
const slrRaw = await readJson(`${pub}/slr.json`, null);
const slr = ["slr-v2", "slr-v3"].includes(slrRaw?.version) && Number.isFinite(slrRaw.a) && Number.isFinite(slrRaw.b) &&
  Object.values(slrRaw.promote ?? {}).length && Object.values(slrRaw.promote).every(Boolean) ? slrRaw : null;
log(slr ? `SLR: ${slr.version} (pooled ${slr.a} + ${slr.b}·T; own line: ${
  Object.entries(slr.regions ?? {}).filter(([, e]) => e.promoted).map(([r, e]) => `${r} ${e.a} + ${e.b}·T`).join(", ") || "none"})`
  : "SLR: none judged — snowSlr not built (app keeps 7:1)");

const generatedAt = new Date().toISOString();
const projections = { generatedAt, sfGeneratedAt: forecast.generatedAt, days: PROJECTION_DAYS,
  units: { snow: "cm", temp: "C", wind: "km/h" }, models: MODELS,
  // snowSlr / membersSlr: Open-Meteo snow rescaled by this ratio (the app's days 7–10 ratio).
  slr: slr ? { version: slr.version, a: slr.a, b: slr.b, clamp: slr.clamp,
    regions: Object.fromEntries(Object.entries(slr.regions ?? {}).filter(([, e]) => e.promoted)
      .map(([r, e]) => [r, { a: e.a, b: e.b }])) } : null, resorts: {} };
const calibration = { updatedAt: generatedAt, method: `EWMA α=${EWMA_ALPHA} of per-run medians; wind = SF ÷ ensemble, temp = SF − ensemble`,
  // Resorts missing from this run keep what they had learned.
  resorts: { ...(prevCal.resorts ?? {}) } };

let built = 0, skipped = [];
const modelsSeen = new Set(); // models that actually had ensemble data this run (gfs025 is paused: see below)
for (const resort of resorts) {
  const sf = sfById[resort.id];
  const tz = resort.tz;
  if (!sf || !tz) { skipped.push(`${resort.id}: ${!sf ? "not in forecast.json" : "no tz"}`); continue; }

  const byModel = {};
  for (const model of MODELS) {
    const p = `${outDir}/raw/open-meteo-ensemble/${resort.id}-${model}.json.gz`;
    if (!(await exists(p))) continue;
    try {
      byModel[model] = dailyByMember(JSON.parse(gunzipSync(await readFile(p)).toString("utf8")), tz,
        slrLineFor(slr, resort.id));
    } catch (e) { log(`  ✗ ${resort.id}/${model}: ${e.message}`); }
  }
  if (!Object.keys(byModel).length) { skipped.push(`${resort.id}: no ensemble data`); continue; }
  for (const m of Object.keys(byModel)) modelsSeen.add(m);

  const pooled = pool(byModel);
  const summary = new Map([...pooled].map(([d, p]) => [d, summarize(p)]));

  // Learn: this run's SF-vs-ensemble gap, folded into the running correction.
  const ev = runEvidence(sf.days, summary);
  const cal = learn(prevCal.resorts?.[resort.id], ev);
  calibration.resorts[resort.id] = { ...cal, lastRun: ev };

  // Project: the days after Snow-Forecast's horizon, corrected.
  const sfDates = sf.days.map((d) => d.date);
  const dates = projectionDates(sfDates, summary);
  if (!dates.length) { skipped.push(`${resort.id}: no ensemble days past ${sfDates.at(-1)}`); continue; }

  /* Per-member snow for the projected dates, kept so the app can add a trip's
     days up member by member — summing daily percentiles would overstate the
     range. Rounded to 0.1 cm; ~80 members × 4 days per resort. */
  const members = {}, membersSlr = {};
  const perDayOf = (perMember, k) => [...perMember.values()].map((perDay) => dates.map((d) => {
    const v = perDay.get(d)?.[k]; return v == null ? null : Math.round(v * 10) / 10;
  }));
  for (const [model, perMember] of Object.entries(byModel)) {
    members[model] = perDayOf(perMember, "snow");
    if (slr) membersSlr[model] = perDayOf(perMember, "snowSlr");
  }

  /* The ensemble's snow spread on Snow-Forecast's own days, so the app can
     draw likely/possible bands around SF's number for days 1–6. Spread only:
     the app centres it on SF's value, never on the ensemble median. */
  const spread = {};
  for (const date of sfDates) {
    const s = summary.get(date)?.snow;
    if (s) spread[date] = s;
  }

  projections.resorts[resort.id] = {
    issuedAt: generatedAt,
    days: dates.map((date) => ({ date, ...correct(summary.get(date), cal) })),
    spread,
    members,
    ...(slr ? { membersSlr } : {}),
  };
  built++;
}

/* CARRY FORWARD (2026-11-11). A resort this run could not build keeps its
   previous projections while they are fresh, each with its own issuedAt —
   the app checks that age per resort (src/lib/projections.js STALE_HOURS),
   so a carried entry is never shown older than a whole file would be.
   Before this, a rate-limited pass published a file missing 35 of 56
   resorts and the run stayed green. */
const STALE_HOURS = 36; // = src/lib/projections.js
const prevProj = await readJson(`${pub}/projections.json`, { resorts: {} });
const carried = [], lost = [];
for (const resort of resorts) {
  if (projections.resorts[resort.id]) continue;
  const prev = prevProj.resorts?.[resort.id];
  const issuedAt = prev?.issuedAt ?? prevProj.generatedAt;
  const age = (Date.parse(generatedAt) - Date.parse(issuedAt ?? "")) / 3600e3;
  if (prev && Number.isFinite(age) && age <= STALE_HOURS) {
    projections.resorts[resort.id] = { ...prev, issuedAt, carried: true };
    carried.push(`${resort.id} (${Math.round(age)} h old)`);
  } else lost.push(resort.id);
}

/* gfs025 was paused 2026-11-11 (claude/lean-data-plan.md, Phase 0; GEFS now comes from dynamical.org), so the label
   lists only the models that really had members this run. Says so out loud if a configured model is absent. */
projections.models = MODELS.filter((m) => modelsSeen.has(m));
const absent = MODELS.filter((m) => !modelsSeen.has(m));
if (absent.length) log(`models with no ensemble data this run (not in projections.models): ${absent.join(", ")}`);
await writeFile(`${pub}/projections.json`, JSON.stringify(projections));
await writeFile(`${pub}/calibration.json`, `${JSON.stringify(calibration, null, 1)}\n`);
log(`projections: ${built}/${resorts.length} resorts fresh, ${carried.length} carried forward, ${lost.length} without`);
for (const s of skipped) log(`  · ${s}`);
if (carried.length) log(`  carried: ${carried.join(", ")}`);
if (lost.length) log(`  WITHOUT projections: ${lost.join(", ")}`);

/* LOUD. Under 90% fresh is a failed build even though the file is written
   (the workflow still commits it). Annotations show on the run page. */
const MIN_FRESH = 0.9;
if (built < MIN_FRESH * resorts.length) {
  const msg = `only ${built}/${resorts.length} resorts refreshed (${carried.length} carried, ${lost.length} without projections)`;
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=projections coverage short::${msg}`);
  log(`FAILED: ${msg}`);
  process.exit(1);
}
