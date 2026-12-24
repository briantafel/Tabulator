/* Throwaway, never merged: the ten Vermont and New York resorts through the real blend, with today's factors and with 1.0 at leads 4-7. */
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { collect as fetchAll, splitModels } from "./om-forecast.js";
import { resortDays, localDate, dailyFromHourly } from "../blend/lib.js";

export async function collect(o) {
  const root = new URL("../..", import.meta.url).pathname;
  const j = async (p) => JSON.parse(await readFile(root + p, "utf8"));
  const elevations = await j("src/data/sf-elevations.json"), params = await j("public/blend.json"), slr = await j("public/slr.json");
  const pub = await j("public/blend-forecast.json");
  const resorts = o.resorts.filter((r) => ["Vermont", "New York"].includes(r.region));
  const res = await fetchAll({ ...o, resorts, elevations });
  for (const r of resorts) {
    try {
      const json = JSON.parse(gunzipSync(await readFile(`${o.rawDir}/${r.id}.json.gz`)).toString());
      const byModel = splitModels(json);
      const run = (leads) => resortDays({ time: json.hourly.time, byModel, tz: r.tz, region: r.region, issueDate: localDate(Date.parse(o.fetchedAt), r.tz),
        params, slr, resortId: r.id, factorOneLeads: leads });
      const a = run(null), b = run(new Set([4, 5, 6, 7]));
      const water = Object.fromEntries(Object.entries(byModel).map(([m, s]) => [m, dailyFromHourly(json.hourly.time, s, r.tz)]));
      a.forEach((d, i) => console.log("NE " + JSON.stringify({ id: r.id, date: d.date, lead: d.lead, before: d.snow, after: b[i].snow, w0: d.water, w1: b[i].water, t: d.t,
        sheet: pub.resorts[r.id]?.days.find((x) => x.date === d.date)?.snow ?? null,
        raw: Object.fromEntries(Object.entries(water).map(([m, x]) => [m, x.has(d.date) ? Math.round(x.get(d.date).water * 10) / 10 : null])) })));
    } catch (e) { console.log(`NE-FAIL ${r.id} ${e.message}`); }
  }
  return res;
}
