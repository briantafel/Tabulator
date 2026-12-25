/* Per model daily water and temperature from the newest archived live pass, every app resort (needs only what the build reads). */
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dailyFromHourly } from "../blend/lib.js";
import { splitModels } from "../archive/om-forecast.js";
const dir = process.argv[2], rs = JSON.parse(readFileSync("src/data/resorts.json")).resorts;
for (const r of rs.filter((x) => !x.archiveOnly)) {
  const f = readdirSync(dir).find((x) => x === `${r.id}.json.gz`);
  if (!f) { console.log("PM missing", r.id); continue; }
  const j = JSON.parse(gunzipSync(readFileSync(`${dir}/${f}`)));
  const o = {};
  for (const [m, s] of Object.entries(splitModels(j))) o[m] = [...dailyFromHourly(j.hourly.time, s, r.tz)].map(([d, v]) => [d.slice(5), +v.water.toFixed(3), +v.t.toFixed(3)]);
  console.log("PM " + r.id + " " + r.region.replace(/ /g, "_") + " " + JSON.stringify(o));
}
