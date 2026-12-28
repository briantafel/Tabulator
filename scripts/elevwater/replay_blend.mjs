/* The shipped public blend, replayed on archived Previous Runs hourly series, for extract.py's guard.csv.
 *
 *   node replay_blend.mjs <job.json> <out.json>
 *
 * job = { leads: [1,2,3,4], resorts: [{ id, region, tz, midM, raw: { model: path to the .json.gz response } }],
 *         nbm: { id: { "<cycle ISO>": [[valid_start, precip, snow_level_min, snow_level_max], ...] } } }
 * job.boardResorts = ids that have low boards.
 * out = { resorts: { id: [{ date, lead, models, water, snow, t, capFar?, snowSrc?, nbmLine? }] }, boardDays: the same for
 *         job.boardResorts with date d = 07:00 d to 07:00 d+1 local, setup: {...} }
 *
 * Every number comes from the live functions (scripts/blend/lib.js, nbm-line.js) with today's public/blend.json, slr.json,
 * blend-factor-overrides.json and flags.json, set up the way build.js does it. Public inputs only: no paid file is read.
 * One difference from live, by necessity: the series of lead L is previous_dayL, not the forecast API's pull of that day.
 */
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { dailyFromHourly, blendDay, snowFrom, chooseParams, factorOneIds, factorOneLeadRules, farRules, withGfsLead, negativeTally,
  CAP_FAR_LEADS } from "../blend/lib.js";
import { nbmDays, nbmDecision, vetoScope } from "../blend/nbm-line.js";
import { slrLineFor } from "../projections/lib.js";
import { parseFlags, resolveFlags } from "../../src/lib/flags.js";

const BOARD_HOUR = 7;
const back = (iso, h) => new Date(Date.parse(iso) - h * 3600e3).toISOString();
const [jobPath, outPath] = process.argv.slice(2);
const root = new URL("../..", import.meta.url).pathname;
const json = async (p) => JSON.parse(await readFile(p, "utf8"));
const pub = (f) => json(`${root}public/${f}`);

const job = await json(jobPath);
const [v1, slr, over, flagsDoc, app] = await Promise.all([pub("blend.json"), pub("slr.json"), pub("blend-factor-overrides.json"),
  pub("flags.json"), json(`${root}src/data/resorts.json`)]);
const flags = resolveFlags(parseFlags(flagsDoc));
if (flags["forecast.blendRefit"] || flags["forecast.blendRefitNear"] || flags["forecast.blendRefitFar"])
  throw new Error("a refit switch is on: the replay is written for the blend-v1 parameters; say which to use before running");
const { params: chosen } = chooseParams({ v1, refit: null, refitOn: false, groupsOn: {} });
const ids = app.resorts.map((r) => r.id);
const one = factorOneIds(over, ids), oneLeads = factorOneLeadRules(over, ids, (f) => flags[f]), far = farRules(over, (f) => flags[f]);
const params = withGfsLead(chosen, far.gfsLead);
const scope = flags["forecast.nbmSnowLine"] === true
  ? vetoScope({ far: flags["forecast.snowLineFar"] === true, wide: flags["forecast.snowLineWide"] === true,
    wideDoc: flags["forecast.snowLineWide"] === true ? await pub("snow-line.json") : null })
  : null;
const capFar = flags["forecast.warmCapFar"] === true;
const r1 = (x) => Math.round(x * 10) / 10;
const neg = negativeTally();
const boardResorts = new Set(job.boardResorts ?? []);
const out = { resorts: {}, boardDays: {}, setup: { version: params.version ?? "blend-v1", gfsFar: !!far.gfsLead, bigDay: !!far.bigDay, capFar, nbmSnowLine: !!scope } };

function replay(r, byModel, line, shiftH) {
  const days = [];
  for (const lead of job.leads) {
    const daily = {};
    for (const [m, h] of Object.entries(byModel)) {
      const times = shiftH ? h.time.map((ts) => back(`${ts}Z`, shiftH).slice(0, 16)) : h.time;
      daily[m] = dailyFromHourly(times, { precipitation: h[`precipitation_previous_day${lead}`], temperature_2m: h[`temperature_2m_previous_day${lead}`] }, r.tz, neg);
    }
    for (const date of [...new Set(Object.values(daily).flatMap((d) => [...d.keys()]))].sort()) {
      const perModel = {};
      for (const [m, d] of Object.entries(daily)) if (d.has(date)) perModel[m] = d.get(date);
      const b = blendDay(perModel, { lead, region: r.region, params, factorOne: one.has(r.id), factorOneLeads: oneLeads.get(r.id), bigDay: far.bigDay });
      if (!b) continue;
      let dec = null;
      const leadSet = scope?.leads.get(r.id);
      if (leadSet) {
        // The NBM run the test uses: 12Z, `lead` days before the day, read three hours after it was issued.
        const cycle = new Date(Date.parse(`${date}T12:00:00Z`) - lead * 864e5).toISOString().replace(".000Z", "Z");
        const blocks = job.nbm?.[r.id]?.[cycle]?.map(([vs, ...v]) => [back(vs, shiftH), ...v]);
        const info = blocks ? nbmDays({ [cycle]: blocks }, r.tz, Date.parse(cycle) + 3 * 3600e3).days.get(date) : undefined;
        dec = nbmDecision(info ?? { missing: "no archived NBM cycle" }, r.midM, lead, { leadSet });
      }
      days.push({ date, lead, models: b.models, water: r1(b.water), snow: r1(dec?.zero ? 0 : snowFrom(b.water, b.t, line, lead, b.shape, { capFar })), t: r1(b.t),
        ...(capFar && CAP_FAR_LEADS.includes(lead) ? { capFar: true } : {}),
        ...(dec ? { snowSrc: dec.src, nbmLine: dec.line == null ? null : Math.round(dec.line) } : {}) });
    }
  }
  return days;
}

for (const r of job.resorts) {
  const byModel = {};
  for (const [model, path] of Object.entries(r.raw)) {
    const doc = JSON.parse(gunzipSync(await readFile(path)).toString("utf8"));
    if (!doc.hourly?.time?.length) throw new Error(`${path}: no hourly.time`);
    for (const v of ["precipitation", "temperature_2m"])
      if (doc.hourly_units?.[`${v}_previous_day1`] !== (v === "precipitation" ? "mm" : "°C")) throw new Error(`${path}: ${v}_previous_day1 missing or in another unit`);
    byModel[model] = doc.hourly;
  }
  const line = slrLineFor(slr, r.id);
  // Calendar days for the SNOTEL guard. For a low board, also its own day, 07:00 to 07:00 local (the hour it is read):
  // every clock is moved back 7 h, so the live functions group the same hours into that day.
  out.resorts[r.id] = replay(r, byModel, line, 0);
  if (boardResorts.has(r.id)) out.boardDays[r.id] = replay(r, byModel, line, BOARD_HOUR);
}
if (neg.broken) throw new Error(`${neg.broken} hourly precipitation values below the negative limit (lowest ${neg.lowest} mm)`);
await writeFile(outPath, JSON.stringify(out));
