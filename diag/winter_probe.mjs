/* Dates-only probe (2026-12-29): which local days of January-April 2024 does Open-Meteo Previous Runs hold, per blend
 * model and lead? Prints dates and counts only. No forecast value is printed or saved, no height is asked or printed.
 * A day counts as held when the live dailyFromHourly would build it (the replay's own rule). */
import { readFile } from "node:fs/promises";
import { dailyFromHourly, negativeTally } from "../scripts/blend/lib.js";

const MODELS = { ecmwf_ifs025: ["ecmwf_ifs025"], gfs_seamless: ["gfs_seamless"], gem_seamless: ["gem_seamless", "cmc_gem_seamless"] };
const LEADS = [1, 2, 3, 4, 5, 6, 7];
const POINTS = ["palisades", "mt-rose", "mt-baker", "mt-bachelor", "telluride", "snowbird", "jackson-hole", "sun-valley", "big-sky", "taos"];
const VARS = ["precipitation", "temperature_2m"];
const FIRST = "2024-01-01", LAST = "2024-04-30";
const all = [];
for (let d = Date.parse(FIRST); d <= Date.parse(LAST); d += 864e5) all.push(new Date(d).toISOString().slice(0, 10));
const resorts = JSON.parse(await readFile("src/data/resorts.json", "utf8")).resorts;
const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
const ranges = (days) => {
  const out = [];
  for (const d of days) {
    const last = out.at(-1);
    if (last && Date.parse(d) - Date.parse(last[1]) === 864e5) last[1] = d; else out.push([d, d]);
  }
  return out.map(([a, b]) => (a === b ? a : `${a}..${b}`)).join(", ") || "none";
};
let failed = 0;
const held = {}; // model|lead -> resort -> Set(dates)
for (const [model, ids] of Object.entries(MODELS)) {
  for (const id of POINTS) {
    const r = resorts.find((x) => x.id === id);
    const [lat, lon] = r.nws ?? r.latlon;
    let doc = null, why = "";
    for (const mid of ids) {
      const q = new URLSearchParams({ latitude: lat, longitude: lon, models: mid, timezone: "GMT", start_date: "2023-12-31", end_date: "2024-05-01",
        hourly: VARS.flatMap((v) => LEADS.map((l) => `${v}_previous_day${l}`)).join(",") });
      for (let a = 0; a < 3 && !doc; a++) {
        try {
          const res = await fetch(`https://previous-runs-api.open-meteo.com/v1/forecast?${q}`, { headers: { "User-Agent": "coverage-probe" }, signal: AbortSignal.timeout(60000) });
          const text = await res.text();
          if (res.ok) { doc = JSON.parse(text); break; }
          why = `HTTP ${res.status}: ${text.slice(0, 200)}`;
          console.log(`  retry note ${model} ${id}: ${why}`);
          if (res.status === 429) await sleep(65000); else if (res.status >= 500) await sleep(15000); else break;
        } catch (e) { why = `${e.name}: ${e.cause?.code ?? e.message}`; console.log(`  retry note ${model} ${id}: ${why}`); await sleep(15000); }
      }
      if (doc) break;
    }
    if (!doc) { failed++; console.log(`::error::${model} ${id}: no reply (${why})`); continue; }
    const h = doc.hourly;
    for (const lead of LEADS) {
      const p = h[`precipitation_previous_day${lead}`], t = h[`temperature_2m_previous_day${lead}`];
      const days = p && t ? dailyFromHourly(h.time, { precipitation: p, temperature_2m: t }, r.tz, negativeTally()) : new Map();
      (held[`${model}|${lead}`] ??= {})[id] = new Set(all.filter((d) => days.has(d)));
    }
    await sleep(6000);
  }
}
console.log(`\nLocal days ${FIRST}..${LAST} (${all.length}), ${POINTS.length} points, complete = the replay's own day rule (rain and temperature).`);
console.log("model lead | points answered | first held (earliest..latest point) | last held (earliest..latest) | days held at every point | days missing at any point");
for (const [key, byPoint] of Object.entries(held)) {
  const sets = Object.values(byPoint);
  const firsts = sets.map((s) => [...s][0] ?? "none").sort(), lasts = sets.map((s) => [...s].at(-1) ?? "none").sort();
  const every = all.filter((d) => sets.every((s) => s.has(d)));
  const miss = all.filter((d) => !every.includes(d));
  console.log(`${key.replace("|", " lead ")} | ${sets.length} | ${firsts[0]}..${firsts.at(-1)} | ${lasts[0]}..${lasts.at(-1)} | ${every.length} | ${ranges(miss)}`);
  const counts = Object.entries(byPoint).map(([p, s]) => `${p}=${s.size}`);
  if (new Set(sets.map((s) => s.size)).size > 1) console.log(`    per point: ${counts.join(" ")}`);
}
console.log("\nDays held by ALL THREE models at every point, per lead:");
for (const lead of LEADS) {
  const keys = Object.keys(MODELS).map((m) => held[`${m}|${lead}`]);
  const ok = all.filter((d) => keys.every((k) => k && Object.keys(k).length === POINTS.length && Object.values(k).every((s) => s.has(d))));
  console.log(`lead ${lead}: ${ok.length} of ${all.length}; missing ${ranges(all.filter((d) => !ok.includes(d)))}`);
}
if (failed) { console.log(`::error::${failed} request(s) failed, so the answer is not complete`); process.exit(1); }
