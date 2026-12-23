/* One-off, read-only: which Canadian app resorts have an ECCC climate station with hourly data since 2023-10, and how high. */
import { readFileSync } from "node:fs";
import { UA, sleep, coordsOf } from "./common.js";
const R = JSON.parse(readFileSync("src/data/resorts.json", "utf8")).resorts.filter((x) => x.region === "Canada");
const top = new Map(JSON.parse(readFileSync("public/forecast.json", "utf8")).resorts.map((r) => [r.id, r.elevation?.top]));
const dist = ([a, b], [c, d]) => { const p = Math.PI / 180; return 12742 * Math.asin(Math.sqrt(Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2)); };
for (const r of R) {
  const c = coordsOf(r), d = 0.45;
  if (!c) { console.log(`EC ${r.id} NO COORDS keys=${Object.keys(r).join(",")}`); continue; }
  const res = await fetch(`https://api.weather.gc.ca/collections/climate-stations/items?f=json&limit=300&bbox=${[c[1] - d, c[0] - d, c[1] + d, c[0] + d]}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`${r.id}: HTTP ${res.status}`);
  const s = (await res.json()).features.map((f) => ({ p: f.properties, km: dist(c, [f.geometry.coordinates[1], f.geometry.coordinates[0]]) }))
    .filter((x) => x.km <= 40 && x.p.HLY_LAST_DATE >= "2023-10-01").sort((a, b) => a.km - b.km);
  console.log(`EC ${r.id} top=${top.get(r.id)} n=${s.length} ${s.map((x) => `${x.p.CLIMATE_IDENTIFIER}:${x.km.toFixed(1)}km:${Math.round(Number(x.p.ELEVATION))}m`).join(" ")}`);
  await sleep(500);
}
