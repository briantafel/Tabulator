/* Writes public/terrain3d/weather_today.json for the 3D viewer: hourly weather for today (Mountain time) at Big Sky's
 * mid elevation, with the snow total from our blend. Public data only (Open-Meteo). Failures are loud: a broken fetch
 * exits 1 and leaves the old file (which the viewer then labels stale), never a plausible-looking wrong one.
 *   node scripts/terrain3d/build-weather.js [publicDir] */
import { readFile, writeFile } from "node:fs/promises";
import { MODELS, combineModels, buildDay } from "./lib.js";

const pub = process.argv[2] ?? "public";
const LAT = 45.2775, LON = -111.4506, ELEV = 2736, TZ = "America/Denver";
const url = `https://api.open-meteo.com/v1/forecast?latitude=${LAT}&longitude=${LON}&elevation=${ELEV}` +
  `&hourly=temperature_2m,cloud_cover,wind_speed_10m,wind_direction_10m,snowfall&models=${MODELS.join(",")}` +
  `&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=${encodeURIComponent(TZ)}&past_days=2&forecast_days=2`;

async function getJson(u) {
  let err;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
      if (r.ok) return await r.json();
      err = new Error(`HTTP ${r.status}`);
    } catch (e) { err = e; }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`Open-Meteo fetch failed: ${err.message}`);
}

const resp = await getJson(url);
const series = combineModels(resp);
const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
let blend = null, blendAt = null;
try {
  const b = JSON.parse(await readFile(`${pub}/blend-forecast.json`, "utf8"));
  blendAt = b.generatedAt;
  blend = b.resorts?.["big-sky"]?.days?.find((d) => d.date === today)?.snow ?? null;
} catch (e) { console.error(`blend-forecast.json unreadable: ${e.message}`); }
const day = buildDay(series, today, blend);
const out = {
  ...day, resort: "big-sky", baseElevationM: 2077, tempSourceElevationM: ELEV,
  generatedAt: new Date().toISOString(), blendGeneratedAt: blendAt,
  sources: { models: series.used, note: "Open-Meteo hourly (public); snow total from the Tabulator blend; not bias-corrected" },
};
await writeFile(`${pub}/terrain3d/weather_today.json`, JSON.stringify(out) + "\n");
console.error(`terrain3d weather ${today}: ${out.snowCm} cm (${out.timingKnown ? "timed" : "UNTIMED"}), ${out.lowF}-${out.highF} F, models ${JSON.stringify(series.used.temperature_2m)}${out.degraded.length ? " DEGRADED " + out.degraded : ""}`);
if (series.used.temperature_2m.length < 2) { console.error("fewer than 2 temperature models"); process.exit(1); }
