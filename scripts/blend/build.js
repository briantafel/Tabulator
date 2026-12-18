/* Build public/blend-forecast.json from today's Open-Meteo forecast pass.
 *
 *   node scripts/blend/build.js <collectOutDir> <publicDir>
 *
 * Needs public/blend.json (judged blend-v1 parameters: public models only,
 * promoted by promote-temps.yml) and public/slr.json. Without either, or
 * with fewer than 90 % of the app's resorts built, it fails loudly and
 * writes nothing — the app then simply shows no gray mark.
 */
import { readFile, writeFile, access, appendFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { resortDays, localDate, chooseParams } from "./lib.js";
import { NBM_LINE, nbmLineResorts, nbmDays } from "./nbm-line.js";
import { NBM_WIND, windDays } from "./nbm-wind.js";
import { parseFlags, resolveFlags } from "../../src/lib/flags.js";
import { splitModels } from "../archive/om-forecast.js";

const [outDir, pub] = process.argv.slice(2);
if (!outDir || !pub) { console.error("usage: build.js <collectOutDir> <publicDir>"); process.exit(2); }
const root = new URL("../..", import.meta.url).pathname;
const log = (s) => console.error(s);
const readJson = async (p, d) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return d; } };
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

const v1 = await readJson(`${pub}/blend.json`, null);
const slr = await readJson(`${pub}/slr.json`, null);
/* Calibrated bands (bands.py), only when judged and promoted; else none — the
   app then falls back to the ensemble-spread band. */
const bandsDoc = await readJson(`${pub}/bands.json`, null);
const bands = bandsDoc?.promote === true && bandsDoc.version === "bands-v1" ? bandsDoc : null;
if (!v1?.weights || !v1?.factors) { log("✗ public/blend.json missing or not a judged blend — nothing built"); process.exit(1); }
if (!slr?.a || !slr?.b) { log("✗ public/slr.json missing — nothing built"); process.exit(1); }
/* Scheduled refit (2026-11-29): used only when flags.json forecast.blendRefit is "on" and the weekly refit is judged ok
   and fresh; otherwise v1, with the reason printed as a workflow warning. */
const resolved = resolveFlags(parseFlags(await readJson(`${pub}/flags.json`, null)));
const refitOn = resolved["forecast.blendRefit"] === true;
const refit = refitOn ? await readJson(`${pub}/blend-refit.json`, null) : null;
const { params, used, note } = chooseParams({ v1, refit, refitOn });
if (note) console.error(`::warning title=blend: refit not used::${note}`);
log(`blend parameters: ${used}${used === "blend-v1-refit" ? ` (fit through ${refit.cutoff})` : ""}`);
const manifest = await readJson(`${outDir}/manifest.json`, {});
const fetchedAt = manifest.fetchedAt ?? new Date().toISOString();

const { resorts } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
const app = resorts.filter((r) => !r.archiveOnly);
const out = { generatedAt: new Date().toISOString(), fetchedAt, version: params.version ?? "blend-v1", refitCutoff: used === "blend-v1-refit" ? refit.cutoff : null, slr: slr.version,
  bands: bands ? bands.version : null,
  modelRuns: await readJson(`${outDir}/model-runs.json`, null),   // each model's run time when this was built (model-runs.js)
  models: Object.keys(params.weights[Object.keys(params.weights)[0]] ?? {}),
  note: "Our forecast: blend-v1 water (ECMWF, GFS, GEM; corrected, lead-weighted) × our snow-to-liquid ratio. cm.",
  resorts: {} };
/* NBM's own snow level as the rain/snow line for the Cascades, the Coast Mountains and Tahoe (2026-12-07, flag
   forecast.nbmSnowLine, file-only; scripts/blend/nbm-line.js says what it does). Off or anything but "on": nothing here runs and
   the output is today's, byte for byte. On: a missing or stale NBM line falls back to the 2 °C rule for that resort-day and is
   counted, logged and written into the file's meta.nbmSnowLine; it never stops the blend and never counts as zero. */
const nbmOn = resolved["forecast.nbmSnowLine"] === true;
const nbmIds = nbmOn ? new Set(nbmLineResorts()) : new Set();
const nbmDoc = nbmOn ? await readJson(`${outDir}/nbm-snowlevel.json`, null) : null;
const nbmStat = { applied: 0, vetoed: 0, fallback: 0, outOfLead: 0, fallbackDays: [], reasons: {} };
const nbmNowMs = Date.parse(fetchedAt);
const nbmCycles = new Set(), nbmStale = new Set();
function tally(id, d) {
  if (d.snowSrc === "nbm") { nbmStat.applied++; if (d.snow === 0 && d.snow2c > 0) nbmStat.vetoed++; }
  else if (d.snowSrc === "2c-fallback") {
    nbmStat.fallback++;
    nbmStat.reasons[d.nbmWhy] = (nbmStat.reasons[d.nbmWhy] ?? 0) + 1;
    if (nbmStat.fallbackDays.length < 60) nbmStat.fallbackDays.push({ resort: id, date: d.date, lead: d.lead, why: d.nbmWhy });
  } else nbmStat.outOfLead++;
}
/* Model wind (2026-12-18, flag forecast.modelWind, file-only): NBM's 10 m wind as the day's lift-hours maximum, written as windMax (km/h)
   with windSrc, for the sheet's skeleton when Snow-Forecast's scrape is down (src/lib/skeleton.js). Off or anything but "on": nothing
   here runs and the file is today's, byte for byte. On: a day with no complete NBM cycle gets NO windMax (absent, never zero). */
const windOn = resolved["forecast.modelWind"] === true;
const windDoc = windOn ? await readJson(`${outDir}/nbm-wind.json`, null) : null;
const windStat = { days: 0, without: 0, cycles: new Set() };
if (windOn && !windDoc) console.error("::warning title=blend: no model wind::nbm-wind.json was not written or not readable; the sheet has no model wind this run");
const midHeights = nbmOn ? await readJson(`${root}src/data/sf-elevations.json`, {}) : {};
const missed = [];
for (const r of app) {
  const p = `${outDir}/raw/open-meteo-forecast/${r.id}.json.gz`;
  if (!(await exists(p))) { missed.push(r.id); continue; }
  try {
    const json = JSON.parse(gunzipSync(await readFile(p)).toString("utf8"));
    let nbm = null;
    if (nbmIds.has(r.id)) {
      let got = null, bad = null;
      try { got = nbmDoc?.resorts?.[r.id] ? nbmDays(nbmDoc.resorts[r.id], r.tz, nbmNowMs) : null; }
      catch (e) { bad = `the NBM file for this resort could not be read (${e.message})`; }
      if (got) { for (const c of got.usedCycles) nbmCycles.add(c); for (const c of got.staleCycles) nbmStale.add(c); }
      const why = bad ?? (!nbmDoc ? "nbm-snowlevel.json was not written or not readable" : !got ? "this resort is not in the NBM file"
        : got.days.size ? null : got.staleCycles.length ? `newest cycle ${got.staleCycles.sort().at(-1)} is older than ${NBM_LINE.maxAgeH} h`
        : "the NBM file has no 00z/12z cycle for this resort");
      nbm = { midM: midHeights[r.id], days: got?.days ?? new Map(), none: { missing: why ?? "no NBM cycle within the age limit reaches this day" } };
    }
    const days = resortDays({ time: json.hourly.time, byModel: splitModels(json), tz: r.tz, region: r.region,
      issueDate: localDate(Date.parse(fetchedAt), r.tz), params, slr, resortId: r.id, bands, nbm });
    if (nbm) for (const d of days) tally(r.id, d);
    if (windOn) {
      const wd = windDoc?.resorts?.[r.id] ? windDays(windDoc.resorts[r.id], r.tz, Date.parse(fetchedAt)) : new Map();
      for (const d of days) {
        const w = wd.get(d.date);
        if (w) { d.windMax = Math.round(w.kmh); d.windSrc = "nbm-10m"; windStat.days++; windStat.cycles.add(w.cycle); }
        else windStat.without++;
      }
    }
    if (days.length) out.resorts[r.id] = { days };
    else missed.push(`${r.id} (no complete days)`);
  } catch (e) { missed.push(`${r.id} (${e.message})`); }
}
const n = Object.keys(out.resorts).length;
log(`blend-forecast: ${n}/${app.length} resorts${missed.length ? `; missing: ${missed.join(", ")}` : ""}`);
if (n < 0.9 * app.length) { log("✗ coverage under 90 % — not written"); process.exit(1); }
if (nbmOn) {
  const inScope = nbmStat.applied + nbmStat.fallback;
  out.nbmSnowLine = { version: NBM_LINE.version, on: true, leads: NBM_LINE.leads, maxAgeH: NBM_LINE.maxAgeH, resorts: nbmIds.size,
    fileGeneratedAt: nbmDoc?.generatedAt ?? null, fileSource: nbmDoc?.source ?? null, cyclesUsed: [...nbmCycles].sort(), cyclesTooOld: [...nbmStale].sort(),
    resortDaysInScope: inScope, applied: nbmStat.applied, vetoed: nbmStat.vetoed, fallback: nbmStat.fallback,
    fallbackReasons: nbmStat.reasons, fallbackDays: nbmStat.fallbackDays };
  const head = `NBM snow line (forecast.nbmSnowLine on): ${nbmStat.applied}/${inScope} lead-${NBM_LINE.leads[0]}-${NBM_LINE.leads[1]} resort-days used NBM's line` +
    ` (${nbmStat.vetoed} turned to no snow), ${nbmStat.fallback} FELL BACK to the 2 °C rule`;
  log(head);
  // every run prints the whole meta.nbmSnowLine summary (2026-12-09: the first live runs fell back 42/42 and the log did not say why in one place)
  const covered = [...nbmIds].filter(id => nbmDoc?.resorts?.[id]).length;
  const metaLine = `meta.nbmSnowLine: fallback ${nbmStat.fallback}/${inScope}; newest cycle in file ${nbmDoc?.newestCycle ?? "none (file missing)"}; cycles used ${[...nbmCycles].sort().join(", ") || "none"}; ` +
    `resorts in file ${covered}/${nbmIds.size}; file ${nbmDoc ? `${nbmDoc.source} ${nbmDoc.generatedAt}` : "not read"}; reasons ${JSON.stringify(nbmStat.reasons)}`;
  log(metaLine);
  if (nbmStat.fallback) {
    log(`✗ NBM SNOW LINE FALLBACK: ${nbmStat.fallback} of ${inScope} resort-days use the 2 °C rule because NBM's line is missing or stale. ` +
      Object.entries(nbmStat.reasons).map(([k, v]) => `${v} × ${k}`).join("; "));
    console.error(`::warning title=blend: NBM snow line fell back to 2 °C::${nbmStat.fallback} of ${inScope} resort-days (${Object.keys(nbmStat.reasons).slice(0, 3).join(" | ")})`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `### NBM snow line (sheet)\n\n- ${head}\n- ${metaLine}\n- cycles used: ${[...nbmCycles].sort().join(", ") || "none"}; too old: ${[...nbmStale].sort().join(", ") || "none"}\n` +
      (nbmStat.fallback ? `- **FALLBACK reasons:** ${Object.entries(nbmStat.reasons).map(([k, v]) => `${v} × ${k}`).join("; ")}\n` : "")).catch(() => {});
  }
}
if (windOn) {
  out.modelWind = { version: NBM_WIND.version, on: true, source: "NBM 10 m sustained wind, max over lift hours 08-16 local (not a gust, not scored)",
    fileGeneratedAt: windDoc?.generatedAt ?? null, newestCycle: windDoc?.newestCycle ?? null, cyclesUsed: [...windStat.cycles].sort(), resortDaysWithWind: windStat.days, resortDaysWithout: windStat.without };
  log(`model wind: ${windStat.days} resort-days with wind, ${windStat.without} without (no complete NBM cycle); cycles ${[...windStat.cycles].sort().join(", ") || "none"}`);
  if (windStat.without) console.error(`::warning title=blend: model wind missing::${windStat.without} resort-days have no model wind (no complete NBM cycle in the archive)`);
}
await writeFile(`${pub}/blend-forecast.json`, JSON.stringify(out) + "\n");
