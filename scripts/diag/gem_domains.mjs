// One-off, read-only, never merge: what do the single GEM models answer inside and outside their domains?
import { readFile } from "node:fs/promises";
const { resorts } = JSON.parse(await readFile("src/data/resorts.json", "utf8"));
const app = resorts.filter((r) => !r.archiveOnly);
const at = (r) => r.nws ?? r.latlon;
const far = (f) => app.find((r) => f(at(r)));
const pts = [app.find((r) => r.id === "palisades"), far(([a, o]) => a > 40 && o > -10 && o < 30), far(([a, o]) => o > 120), far(([a]) => a < 0)].filter(Boolean);
console.log("points:", pts.map((r) => `${r.id} ${at(r)}`).join(" | "));
const MODELS = ["gem_global", "gem_regional", "gem_hrdps_continental"];
async function ask(label, r, models) {
  const q = new URLSearchParams({ latitude: at(r)[0], longitude: at(r)[1], models: models.join(","), hourly: "precipitation,temperature_2m", forecast_days: "11", timezone: "GMT", timeformat: "iso8601" });
  const res = await fetch("https://api.open-meteo.com/v1/forecast?" + q, { headers: { "User-Agent": "weather-data-check/1.0" } });
  const text = await res.text();
  console.log(`\n${label} ${r.id} [${models}] HTTP ${res.status}`);
  if (!res.ok) return console.log(text.slice(0, 300));
  const j = JSON.parse(text);
  console.log("units", JSON.stringify(j.hourly_units), "lat", j.latitude, "lon", j.longitude, "hours", j.hourly.time.length, j.hourly.time[0]);
  for (const [k, v] of Object.entries(j.hourly)) {
    if (k === "time") continue;
    const idx = v.map((x, i) => (x == null ? -1 : i)).filter((i) => i >= 0);
    console.log(`  ${k}: ${idx.length} values${idx.length ? ` ${j.hourly.time[idx[0]]} .. ${j.hourly.time[idx.at(-1)]}` : ""}`);
  }
  await new Promise((s) => setTimeout(s, 2000));
}
for (const r of pts) await ask("all three", r, MODELS);
await ask("one alone", pts[1], ["gem_regional"]);
await ask("one alone", pts[1], ["gem_hrdps_continental"]);
for (const id of ["cmc_gem_gdps_15km", "cmc_gem_rdps_10km", "cmc_gem_hrdps"]) {
  const m = await (await fetch(`https://api.open-meteo.com/data/${id}/static/meta.json`)).json();
  console.log(id, JSON.stringify(m));
}
