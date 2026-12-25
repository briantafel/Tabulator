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
import { resortDays, localDate, chooseParams, negativeTally, NEGATIVE_LIMIT_MM, REFIT_GROUPS, CAP_FAR_LEADS, factorOneIds, factorOneLeadRules, farRules, withGfsLead } from "./lib.js";
import { NBM_LINE, vetoScope, nbmDays } from "./nbm-line.js";
import { ensCheck } from "./ens-check.js";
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
   and fresh; otherwise v1, with the reason printed as a workflow warning. Split by lead 2026-12-22: one switch and one gate per
   lead group (lib.js REFIT_GROUPS); forecast.blendRefit stays as the old all-leads switch. */
const resolved = resolveFlags(parseFlags(await readJson(`${pub}/flags.json`, null)));
const refitOn = resolved["forecast.blendRefit"] === true;
const groupsOn = Object.fromEntries(Object.entries(REFIT_GROUPS).map(([g, { flag }]) => [g, resolved[flag] === true]));
const refit = refitOn || Object.values(groupsOn).includes(true) ? await readJson(`${pub}/blend-refit.json`, null) : null;
const { params: chosen, used, note, refitLeads = null } = chooseParams({ v1, refit, refitOn, groupsOn });
const usesRefit = used === "blend-v1-refit" || refitLeads !== null;
if (note) console.error(`::warning title=blend: refit not used::${note}`);
log(`blend parameters: ${used}${usesRefit ? ` (refit fit through ${refit.cutoff})` : ""}`);
const manifest = await readJson(`${outDir}/manifest.json`, {});
const fetchedAt = manifest.fetchedAt ?? new Date().toISOString();

const { resorts } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
const app = resorts.filter((r) => !r.archiveOnly);
/* Resorts that skip the region water factor (2026-12-23). Missing or bad file: nothing is built, rather than the old factors
   coming back unnoticed. */
let factorOne, factorOneLeads, far, params;
try {
  const doc = JSON.parse(await readFile(`${pub}/blend-factor-overrides.json`, "utf8")), ids = resorts.map((r) => r.id);
  factorOne = factorOneIds(doc, ids);
  factorOneLeads = factorOneLeadRules(doc, ids, (flag) => resolved[flag]);   // some leads only, each rule behind its own switch
  if (resolved["forecast.northeastFactorOne"] && !doc.leadRules?.some((r) => r.flag === "forecast.northeastFactorOne"))
    throw new Error("forecast.northeastFactorOne is on but leadRules has no rule for it");
  far = farRules(doc, (flag) => resolved[flag]);   // 2026-12-25: GFS factor at leads 5-7, and the limit on very wet days
  params = withGfsLead(chosen, far.gfsLead);
}
catch (e) { log(`✗ public/blend-factor-overrides.json: ${e.message} — nothing built`); process.exit(1); }
if (factorOne.size) log(`water factor 1.0 (blend-factor-overrides.json): ${[...factorOne].join(", ")}`);
if (factorOneLeads.size) log(`water factor 1.0 at some leads (blend-factor-overrides.json leadRules): ${[...factorOneLeads].map(([id, l]) => `${id} ${[...l].join("/")}`).join(", ")}`);
if (far.gfsLead) log(`GFS water factor at leads ${far.gfsLead.leads.join("/")}: each region's lead-${far.gfsLead.useLead} factor (forecast.gfsFarFactor on)`);
if (far.bigDay) log(`water factors act on the first ${far.bigDay.mm} mm of a day at leads ${[...far.bigDay.leads].join("/")} (forecast.bigDayFactorLimit on)`);
const out = { generatedAt: new Date().toISOString(), fetchedAt, version: params.version ?? "blend-v1", refitCutoff: usesRefit ? refit.cutoff : null, ...(refitLeads ? { refitLeads } : {}), slr: slr.version,
  bands: bands ? bands.version : null,
  modelRuns: await readJson(`${outDir}/model-runs.json`, null),   // each model's run time when this was built (model-runs.js)
  models: Object.keys(params.weights[Object.keys(params.weights)[0]] ?? {}),
  note: "Our forecast: blend-v1 water (ECMWF, GFS, GEM; corrected, lead-weighted) × our snow-to-liquid ratio. cm.",
  // farRules in the issued file: which far-lead rules made these numbers (factor_overrides.py checks them against the scoring dates).
  ...(far.gfsLead || far.bigDay ? { farRules: { ...(far.gfsLead ? { gfsLead: far.gfsLead } : {}), ...(far.bigDay ? { bigDay: { leads: [...far.bigDay.leads], mm: far.bigDay.mm } } : {}) } } : {}),
  resorts: {} };
/* NBM's own snow level as the rain/snow line for the Cascades, the Coast Mountains and Tahoe (2026-12-07, flag
   forecast.nbmSnowLine, file-only; scripts/blend/nbm-line.js says what it does). Off or anything but "on": nothing here runs and
   the output is today's, byte for byte. On: a missing or stale NBM line falls back to the 2 °C rule for that resort-day and is
   counted, logged and written into the file's meta.nbmSnowLine; it never stops the blend and never counts as zero. */
const nbmOn = resolved["forecast.nbmSnowLine"] === true;
/* Wider scope (2026-12-22, file-only, both off): forecast.snowLineFar and forecast.snowLineWide (public/snow-line.json). flags.js
   makes them off whenever forecast.nbmSnowLine is off. */
const farOn = resolved["forecast.snowLineFar"] === true;
const wideOn = resolved["forecast.snowLineWide"] === true;
const scope = nbmOn ? vetoScope({ far: farOn, wide: wideOn, wideDoc: wideOn ? await readJson(`${pub}/snow-line.json`, null) : null }) : null;
for (const why of scope?.problems ?? []) console.error(`::warning title=blend: snow-line.json::${why}`);
const nbmIds = new Set(scope?.leads.keys() ?? []);
/* Warm cap at leads 4-6 (forecast.warmCapFar, file-only, off). Needs slr.json's warm table. */
const capAsked = resolved["forecast.warmCapFar"] === true;
const capWhy = capAsked && !(slr.warm?.t?.length >= 2 && slr.warm?.r?.length >= 2) ? "slr.json has no warm table with two or more points" : null;
if (capWhy) console.error(`::warning title=blend: warm cap leads 4-6 not applied::forecast.warmCapFar is on but ${capWhy}`);
const capFar = capAsked && !capWhy;
let capChanged = 0;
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
/** One resort out of an NBM file → { days: Map(date → info), none, got }. got is null when the resort has no cycles to read. */
function readNbm(doc, fileName, id, tz) {
  let got = null, bad = null;
  try { got = doc?.resorts?.[id] ? nbmDays(doc.resorts[id], tz, nbmNowMs) : null; }
  catch (e) { bad = `the NBM file for this resort could not be read (${e.message})`; }
  const why = bad ?? (!doc ? `${fileName} was not written or not readable` : !got ? "this resort is not in the NBM file"
    : got.days.size ? null : got.staleCycles.length ? `newest cycle ${[...got.staleCycles].sort().at(-1)} is older than ${NBM_LINE.maxAgeH} h`
    : "the NBM file has no 00z/12z cycle for this resort");
  return { got, days: got?.days ?? new Map(), none: { missing: why ?? "no NBM cycle within the age limit reaches this day" }, missing: why };
}
const midHeights = nbmOn ? await readJson(`${root}src/data/sf-elevations.json`, {}) : {};
const missed = [];
const neg = negativeTally();
for (const r of app) {
  const p = `${outDir}/raw/open-meteo-forecast/${r.id}.json.gz`;
  if (!(await exists(p))) { missed.push(r.id); continue; }
  try {
    const json = JSON.parse(gunzipSync(await readFile(p)).toString("utf8"));
    let nbm = null;
    if (nbmIds.has(r.id)) {
      const read = readNbm(nbmDoc, "nbm-snowlevel.json", r.id, r.tz);
      if (read.got) { for (const c of read.got.usedCycles) nbmCycles.add(c); for (const c of read.got.staleCycles) nbmStale.add(c); }
      nbm = { midM: midHeights[r.id], days: read.days, none: read.none, leadSet: scope.leads.get(r.id) };
    }
    const days = resortDays({ time: json.hourly.time, byModel: splitModels(json), tz: r.tz, region: r.region,
      issueDate: localDate(Date.parse(fetchedAt), r.tz), params, slr, resortId: r.id, bands, nbm, neg, capFar, factorOne: factorOne.has(r.id), factorOneLeads: factorOneLeads.get(r.id), bigDay: far.bigDay });
    capChanged += days.filter((d) => d.capFar && d.snow !== d.snowNoCap).length;
    if (nbm) for (const d of days) tally(r.id, d);
    // waterFactor: 1 records, in the issued file, that this resort's days did not get the region factor; waterFactorOneLeads: the
    // fitted leads where they did not (days past lead 7 follow lead 7).
    if (days.length) out.resorts[r.id] = { ...(factorOne.has(r.id) ? { waterFactor: 1 } : {}), ...(factorOneLeads.has(r.id) ? { waterFactorOneLeads: [...factorOneLeads.get(r.id)] } : {}), days };
    else missed.push(`${r.id} (no complete days)`);
  } catch (e) { missed.push(`${r.id} (${e.message})`); }
}
log(`negative precipitation: ${neg.floored} hourly value(s) set to 0, ${neg.broken} below ${NEGATIVE_LIMIT_MM} mm; lowest ${neg.lowest} mm`);
if (neg.broken) {
  console.error(`::error title=blend: negative precipitation::${neg.broken} hourly value(s) below ${NEGATIVE_LIMIT_MM} mm (lowest ${neg.lowest}) — not written`);
  process.exit(1);
}
const n = Object.keys(out.resorts).length;
log(`blend-forecast: ${n}/${app.length} resorts${missed.length ? `; missing: ${missed.join(", ")}` : ""}`);
if (n < 0.9 * app.length) { log("✗ coverage under 90 % — not written"); process.exit(1); }
if (nbmOn) {
  const inScope = nbmStat.applied + nbmStat.fallback;
  out.nbmSnowLine = { version: NBM_LINE.version, on: true, leads: NBM_LINE.leads, maxAgeH: NBM_LINE.maxAgeH, resorts: nbmIds.size,
    fileGeneratedAt: nbmDoc?.generatedAt ?? null, fileSource: nbmDoc?.source ?? null, cyclesUsed: [...nbmCycles].sort(), cyclesTooOld: [...nbmStale].sort(),
    resortDaysInScope: inScope, applied: nbmStat.applied, vetoed: nbmStat.vetoed, fallback: nbmStat.fallback,
    fallbackReasons: nbmStat.reasons, fallbackDays: nbmStat.fallbackDays,
    ...(farOn ? { far: true } : {}), ...(scope.used.length ? { wide: scope.used } : {}) };
  // With a wider scope on, name the real leads of each set of resorts; with it off the sentence is the old one.
  let which = `lead-${NBM_LINE.leads[0]}-${NBM_LINE.leads[1]} resort-days`;
  if (farOn || scope.used.length) {
    const sets = new Map();
    for (const set of scope.leads.values()) {
      const k = [...set].sort((x, y) => x - y).join(",");
      sets.set(k, (sets.get(k) ?? 0) + 1);
    }
    which = `resort-days (${[...sets].map(([k, c]) => `${c} resorts at leads ${k}`).join("; ")}${scope.used.length ? `; added by snow-line.json: ${scope.used.join(", ")}` : ""})`;
  }
  const head = `NBM snow line (forecast.nbmSnowLine on): ${nbmStat.applied}/${inScope} ${which} used NBM's line` +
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
/* Record only (2026-12-22): NBM's day line at the resorts the veto does not cover, from a SECOND read
   (nbm-snowlevel-record.json), so a failure there cannot touch the live one. It changes no number and adds no key to any day.
   It is a convenience: NBM is archived at every resort and lead, so this can be rebuilt. It never stops the blend. */
if (nbmOn) {
  const version = "nbm-line-record-1";
  let record;
  try {
    const file = `${outDir}/nbm-snowlevel-record.json`;
    let doc = null, why = null;
    try { doc = JSON.parse(await readFile(file, "utf8")); }
    catch (e) { why = e.code === "ENOENT" ? "nbm-snowlevel-record.json was not written" : `nbm-snowlevel-record.json could not be read (${e.message})`; }
    if (!why && !(doc?.resorts && typeof doc.resorts === "object")) why = "nbm-snowlevel-record.json has no resorts";
    if (why) record = { version, missing: why };
    else {
      const rows = {};
      for (const r of app) {
        if (nbmIds.has(r.id) || !out.resorts[r.id]) continue;
        const read = readNbm(doc, "nbm-snowlevel-record.json", r.id, r.tz);
        rows[r.id] = read.missing ? { missing: read.missing } : out.resorts[r.id].days.map((d) => {
          const info = read.days.get(d.date) ?? read.none;
          return Number.isFinite(info.line) ? [d.date, Math.round(info.line), info.cycle] : [d.date, null, info.missing];
        });
      }
      const cycles = [...new Set(Object.values(rows).flatMap((v) => (Array.isArray(v) ? v.filter((x) => x[1] !== null).map((x) => x[2]) : [])))].sort();
      for (const v of Object.values(rows)) if (Array.isArray(v)) for (const x of v) if (x[1] !== null) x[2] = cycles.indexOf(x[2]);
      record = { version, use: "record only; changes no number", maxAgeH: NBM_LINE.maxAgeH, cycles, resorts: rows };
    }
  } catch (e) { record = { version, missing: `the record could not be built (${e.message})` }; }
  out.nbmLineRecord = record;
  if (record.missing) console.error(`::warning title=blend: NBM line not recorded::${record.missing}; no number is affected`);
  else {
    const all = Object.values(record.resorts);
    log(`nbmLineRecord: ${all.filter(Array.isArray).length}/${all.length} resorts recorded, ${all.filter((v) => !Array.isArray(v)).length} with no line (record only)`);
  }
}
if (capAsked) {
  out.warmCapFar = capFar ? { on: true, leads: CAP_FAR_LEADS, changed: capChanged } : { on: false, why: capWhy };
  if (capFar) log(`warm cap at leads ${CAP_FAR_LEADS.join(", ")} (forecast.warmCapFar on): ${capChanged} resort-days changed`);
}
/* Ensemble warning (2026-12-23, forecast.ensembleWarning; ens-check.js). Built server-side, so "preview" writes the fields too: a phone
   can then choose to see them. Off (or forecast.snowfall off) adds nothing. It reads what projections-dyn.yml committed and pulls
   nothing; an unusable file means "unchecked" with a warning, and the blend is still published. */
const modes = parseFlags(await readJson(`${pub}/flags.json`, null));
if (modes["forecast.ensembleWarning"] !== "off" && modes["forecast.snowfall"] !== "off") {
  try {
    const res = ensCheck(out, await readJson(`${pub}/projections-dyn.json`, null), await readJson(`${pub}/forecast.json`, null), Date.parse(fetchedAt));
    out.ensCheck = res.ensCheck;
    const c = res.ensCheck;
    log(`ensemble check: ${c.status}; ${c.checked} resort-days checked, ${c.over} above every member, ${c.missing} unchecked; run ${c.init ?? "unknown"}`);
    if (c.missing) {
      const why = Object.entries(res.reasons).map(([k, v]) => `${v} × ${k}`).join("; ");
      log(`✗ ENSEMBLE CHECK: ${c.missing} resort-days not checked. ${why}`);
      console.error(`::warning title=blend: ensemble check incomplete::${c.missing} resort-days not checked (${why})`);
    }
  } catch (e) {
    // Valid JSON of the wrong shape must not stop the blend: drop what was half written and call the whole file unchecked.
    for (const r of Object.values(out.resorts)) for (const d of r.days) delete d.ens;
    out.ensCheck = { status: "unchecked", init: null, checked: 0, over: 0, missing: null };
    log(`✗ ENSEMBLE CHECK FAILED, nothing checked: ${e.message}`);
    console.error(`::warning title=blend: ensemble check failed::nothing checked; projections-dyn.json or forecast.json has an unexpected shape (${e.message})`);
  }
}
await writeFile(`${pub}/blend-forecast.json`, JSON.stringify(out) + "\n");
