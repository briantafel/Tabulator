/* Scores the 3D viewer's weather inputs against the Lone Mountain SNOTEL station (nearest US station to Big Sky).
 * Forecasts are read from git history of public/terrain3d/weather_today.json: every commit is one file exactly as issued.
 * Snow: day total vs observed change in snow depth, hit rate / false alarms / CSI at thresholds. Temperature: bias and MAE by lead.
 * Wind is NOT checked (SNOTEL has no wind there); the report says so rather than skipping silently.
 *   node scripts/terrain3d/station-check.js [outFile] [days=21]   Needs git history (fetch-depth: 0). Exits 1 on any failed fetch. */
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dataToRows } from "../archive/snotel.js";
import { buildReport } from "./verify-lib.js";

const out = process.argv[2] ?? "terrain3d-station-check.json";
const DAYS = Number(process.argv[3] ?? 21);
const API = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1";
const BIG_SKY = { id: "big-sky", lat: 45.2775, lon: -111.4506 };

async function getJson(u) {
  let err;
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(u, { signal: AbortSignal.timeout(30000) }); if (r.ok) return await r.json(); err = new Error(`HTTP ${r.status}`); }
    catch (e) { err = e; }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw new Error(`${u.split("?")[0]} failed: ${err.message}`);
}

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 64e6 });
const shas = git("log", `--since=${DAYS} days ago`, "--format=%H", "--", "public/terrain3d/weather_today.json").split("\n").filter(Boolean);
if (!shas.length) throw new Error("no weather_today.json commits in the window: nothing to score");
const issued = [];
for (const sha of shas) {
  try {
    const f = JSON.parse(git("show", `${sha}:public/terrain3d/weather_today.json`));
    if (f.generatedAt && f.hourly && f.date) issued.push(f);
  } catch { /* an old hand-made file without hourly data; skipped, counted below */ }
}
if (!issued.length) throw new Error(`${shas.length} commits found but none has hourly data`);

const stations = await getJson(`${API}/stations?stationTriplets=*:*:SNTL`);
if (!Array.isArray(stations) || stations.length < 100) throw new Error("SNOTEL station list looks wrong");
const km = ([a, b], [c, d]) => { const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2), y = Math.sin(((d - b) * r) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y)); };
const cands = stations.filter((s) => Number.isFinite(s.latitude) && Number.isFinite(s.longitude) && (!s.endDate || Date.parse(s.endDate) > Date.now()))
  .map((s) => ({ station: s, km: Number(km([BIG_SKY.lat, BIG_SKY.lon], [s.latitude, s.longitude]).toFixed(2)) })).filter((x) => x.km <= 30).sort((a, b) => a.km - b.km);
const near = cands.find((p) => /lone\s*mtn|lone\s*mountain/i.test(p.station.name ?? ""));
if (!near) throw new Error(`Lone Mountain SNOTEL not found within 30 km of Big Sky. Candidates: ${cands.slice(0, 8).map((c) => `${c.station.name} ${c.station.stationTriplet} ${c.km} km`).join("; ") || "none"}`);
const st = near.station; const byId = new Map([[st.stationTriplet, st]]);

const now = new Date(), begin = new Date(now - (DAYS + 2) * 86400e3).toISOString().slice(0, 10), end = now.toISOString().slice(0, 10);
const q = (duration, elements) => new URLSearchParams({ stationTriplets: st.stationTriplet, duration, elements, beginDate: duration === "HOURLY" ? `${begin} 00:00` : begin, endDate: duration === "HOURLY" ? `${end} 23:00` : end });
const hourly = dataToRows(await getJson(`${API}/data?${q("HOURLY", "TOBS")}`), { stationsById: byId, duration: "HOURLY", fetchedAt: now.toISOString(), runId: "check" });
const daily = dataToRows(await getJson(`${API}/data?${q("DAILY", "SNWD")}`), { stationsById: byId, duration: "DAILY", fetchedAt: now.toISOString(), runId: "check" });
if (!hourly.length || !daily.length) throw new Error(`SNOTEL returned ${hourly.length} hourly and ${daily.length} daily readings: refusing to score against nothing`);

const obs = { tempC: {}, depthCm: {} };
for (const r of hourly) if (r.variable === "temp") obs.tempC[r.valid_start.slice(0, 13) + ":00:00.000Z"] = r.value;
// AWDB daily values are stamped at the station's local midnight starting that date; key by the station-local date.
for (const r of daily) if (r.variable === "snow_depth") obs.depthCm[new Date(Date.parse(r.valid_start) + (Number(st.dataTimeZone) || 0) * 3600e3).toISOString().slice(0, 10)] = r.value;

const report = { generatedAt: now.toISOString(), station: { id: st.stationTriplet, name: st.name, km: near.km, elevM: Math.round(st.elevation * 0.3048) },
  forecastFiles: issued.length, windowDays: DAYS, paidData: false,
  note: "Lead is 0-24 h only: the file describes today. Numbers with tooFew=true are not enough to judge anything.", ...buildReport(issued, obs) };
await writeFile(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
