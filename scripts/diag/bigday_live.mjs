/* What the limit would do to the forecast now in the app: node scripts/diag/bigday_live.mjs <raw dir of that pass>. Read-only, no scores. */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dailyFromHourly, blendDay } from "../blend/lib.js";
import { splitModels } from "../archive/om-forecast.js";
const J = (p) => JSON.parse(readFileSync(p)), params = J("public/blend.json"), issued = J("public/blend-forecast.json"), one = new Set(J("public/blend-factor-overrides.json").waterFactorOne);
console.log("issued file fetched", issued.fetchedAt);
let acts = 0, bad = 0;
for (const r of J("src/data/resorts.json").resorts.filter((x) => !x.archiveOnly)) {
  const j = JSON.parse(gunzipSync(readFileSync(`${process.argv[2]}/${r.id}.json.gz`))), by = {};
  for (const [m, s] of Object.entries(splitModels(j))) by[m] = dailyFromHourly(j.hourly.time, s, r.tz);
  for (const d of issued.resorts[r.id].days.filter((x) => x.lead >= 1 && x.lead <= 4)) {
    const pm = Object.fromEntries(Object.entries(by).filter(([, v]) => v.has(d.date)).map(([m, v]) => [m, v.get(d.date)]));
    const o = { lead: d.lead, region: r.region, params, factorOne: one.has(r.id) }, lim = { mm: 25, leads: new Set([1, 2, 3, 4]) };
    const v1 = blendDay(pm, o).water, L = blendDay(pm, { ...o, bigDay: lim }).water;
    if (Math.abs((d.lead === 4 ? L : v1) - d.water) > 0.06 && !(d.lead === 4 && r.region.match(/Vermont|New York/))) { bad++; console.log("MISMATCH", r.id, d.date, v1, L, d.water); }
    if (d.lead <= 3 && Math.abs(v1 - L) > 0.05) acts++;
    if (["palisades", "sugar-bowl", "bear-valley", "mammoth"].includes(r.id) || (d.lead <= 3 && Math.abs(v1 - L) >= 1)) {
      const snow = d.snow * (L / (d.lead === 4 ? L : v1));
      console.log(`${r.id} ${d.date} lead ${d.lead}: ${Object.entries(pm).map(([m, v]) => `${m} ${v.water.toFixed(1)}`).join(", ")} mm; factored ${v1.toFixed(1)}, limited ${L.toFixed(1)}; issued ${d.water} mm ${d.snow} cm (${(d.snow / 2.54).toFixed(1)} in), limited ${snow.toFixed(1)} cm (${(snow / 2.54).toFixed(1)} in); top member ${d.ens?.max} mm`);
    }
  }
}
console.log(`resort-days at leads 1-3 the limit changes: ${acts}; rebuilt numbers that do not match the issued file: ${bad}`);
