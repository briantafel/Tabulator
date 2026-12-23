// Read-only, temporary: raw (no factor) model water per local day at Cypress and Whistler, from the archived raw Open-Meteo files.
import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { dailyFromHourly } from "../blend/lib.js";
import { coordsOf } from "../archive/common.js";
import { splitModels, MODELS } from "../archive/om-forecast.js";

const dir = process.argv[2];
const J = (p) => JSON.parse(readFileSync(p, "utf8"));
const resorts = J("src/data/resorts.json").resorts;
const elev = J("src/data/sf-elevations.json");
const DAYS = [23, 24, 25, 26, 27, 28, 29].map((d) => `2026-12-${d}`);
for (const run of readdirSync(dir).sort()) {
  let meta = null;
  try { meta = J(`${dir}/${run}/run.json`); } catch (e) { console.log(`run ${run}: no runs/ record read (${e.message})`); }
  console.log(`\n===== file raw/source=open-meteo-forecast/date=${run.slice(0, 10)}/${run}.tar =====`);
  console.log(`issue (fetch) time: ${meta?.fetchedAt ?? "UNKNOWN"}; stored in R2: ${readFileSync(`${dir}/${run}/lastmodified`, "utf8").trim()}`);
  for (const id of ["cypress", "whistler"]) {
    const r = resorts.find((x) => x.id === id);
    let json;
    try { json = JSON.parse(gunzipSync(readFileSync(`${dir}/${run}/${id}.json.gz`)).toString("utf8")); }
    catch (e) { console.log(`${id}: MISSING from this file (${e.message})`); process.exitCode = 1; continue; }
    console.log(`${id}: requested lat,lon=${coordsOf(r).join(",")} elevation=${elev[id]} m; returned grid point ${json.latitude},${json.longitude} elevation=${json.elevation} m`);
    console.log(`  water mm per local day (${r.tz}), no factor`);
    console.log("  model".padEnd(20) + DAYS.map((d) => d.slice(5)).join("   ") + "   total");
    for (const [m, s] of Object.entries(splitModels(json, MODELS))) {
      const days = dailyFromHourly(json.hourly.time, s, r.tz);
      let tot = 0, n = 0;
      const cells = DAYS.map((d) => { const v = days.get(d); if (!v) return "  -  "; tot += v.water; n++; return v.water.toFixed(1).padStart(5); });
      console.log("  " + m.padEnd(18) + cells.join("   ") + `   ${tot.toFixed(1)} (${n}/${DAYS.length} days)`);
    }
  }
}
