#!/usr/bin/env node
/* Third one-off, read-only probe (2026-12-23): GHCNh coverage near the resorts, Lombardy history, South Tyrol depth. */
import { readFileSync } from "node:fs";
import { UA, coordsOf, sleep } from "./common.js";

const root = new URL("../..", import.meta.url).pathname;
const resorts = JSON.parse(readFileSync(`${root}src/data/resorts.json`, "utf8")).resorts.filter((r) => r.archiveOnly);
const rad = Math.PI / 180;
const km = ([a, b], [c, d]) => { const x = Math.sin(((c - a) * rad) / 2), y = Math.sin(((d - b) * rad) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * rad) * Math.cos(c * rad) * y * y)); };
const near = (lat, lon) => resorts.map((r) => [r.id, km(coordsOf(r), [lat, lon])]).filter((x) => x[1] <= 40).map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",");
async function get(url, { timeout = 120000, method = "GET" } = {}) {
  const res = await fetch(url, { method, headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeout) });
  const text = method === "HEAD" ? "" : await res.text();
  return { status: res.status, text, headers: res.headers };
}
const GH = "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly";
const list = (await get(`${GH}/doc/ghcnh-station-list.txt`)).text.split("\n");
const ids = new Map();
for (const l of list) { const id = l.slice(0, 11).trim(), lat = Number(l.slice(12, 20)), lon = Number(l.slice(21, 30)); if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue; const n = near(lat, lon); if (n) ids.set(id, { n, elev: l.slice(31, 37).trim(), name: l.slice(41, 71).trim() }); }
console.log("near", ids.size);
for (const f of ["doc/ghcnh-inventory.txt", "doc/ghcnh_inventory.txt", "doc/ghcnh-inventory.csv"]) {
  const r = await get(`${GH}/${f}`).catch((e) => ({ status: e.message, text: "" }));
  console.log("inventory", f, r.status, r.text.length, r.text.slice(0, 400));
  if (r.status === 200) {
    const by = new Map();
    for (const l of r.text.split("\n")) { const c = l.trim().split(/\s+/); if (!ids.has(c[0])) continue; const y = c[1]; if (y >= "2020") (by.get(c[0]) ?? by.set(c[0], []).get(c[0])).push(`${y}:${c.slice(2).reduce((a, b) => a + (Number(b) || 0), 0)}`); }
    for (const [id, e] of ids) if (by.has(id)) console.log("  inv", id, e.name, e.elev, by.get(id).join(" "), e.n);
    break;
  }
}
// Which near stations have a 2025 file, and how many wind and gust values it holds (2025 = last full year).
let n404 = 0;
for (const [id, e] of ids) {
  await sleep(150);
  try {
    const r = await get(`${GH}/access/by-year/2025/psv/GHCNh_${id}_2025.psv`);
    if (r.status !== 200) { n404++; continue; }
    const L = r.text.trim().split("\n"), H = L[0].split("|"), ws = H.indexOf("wind_speed"), wg = H.indexOf("wind_gust"), dt = H.indexOf("DATE"), src = H.indexOf("wind_speed_Source_Code"), rt = H.indexOf("wind_speed_Report_Type");
    let w = 0, g = 0, first = "", last = ""; const srcs = new Set();
    for (const l of L.slice(1)) { const c = l.split("|"); if (c[ws]) { w++; first ||= c[dt]; last = c[dt]; srcs.add(`${c[src]}/${c[rt]}`); } if (c[wg]) g++; }
    console.log("  y25", id, e.name, e.elev, `bytes=${r.text.length} wind=${w} gust=${g} ${first.slice(0, 10)}..${last.slice(0, 10)} src=${[...srcs].slice(0, 4)}`, e.n);
  } catch (err) { console.log("  y25", id, "ERR", err.message); }
}
console.log("2025: no file for", n404);
for (const u of ["https://www.dati.lombardia.it/resource/i95f-5avh.json?$select=min(data),max(data),count(*)&idsensore=11814",
  "https://www.dati.lombardia.it/resource/nf78-nj6b.json?$where=nomestazione%20like%20%27Livigno%25%27",
  "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=06040WS&sensor_code=WG.BOE&date_from=20201001&date_to=20201004",
  "https://geoservices.buergernetz.bz.it/services/meteo/v1/sensors?station_code=06040WS",
  "https://measurement-data.slf.ch/imis/data/by_station/GOR1.csv.gz",
]) { await sleep(1100); try { const r = await get(u); console.log("\n###", u, r.status, r.text.length, "\n" + r.text.slice(0, 1200)); } catch (e) { console.log(u, e.message); } }
const c = JSON.parse((await get("https://www.dati.lombardia.it/api/catalog/v1?q=meteo%202021%202022%202023%202024%20sensori&domains=www.dati.lombardia.it&search_context=www.dati.lombardia.it&limit=60")).text);
for (const r of c.results) if (/20[12]\d/.test(r.resource.name)) console.log("  ds", r.resource.id, r.resource.name, r.resource.data_updated_at?.slice(0, 10));
const h = await get("https://measurement-data.slf.ch/imis/data/by_station/ZER1.csv", { method: "HEAD" });
console.log([...h.headers].map((x) => x.join(": ")).join("\n"));
const m = (await get("https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/gor/ogd-smn_gor_h_historical_2020-2029.csv")).text.split("\n"); const H = m[0].trim().split(";");
for (const k of ["fkl010h0", "fkl010h1", "fkl010h3", "dkl010h0"]) { const i = H.indexOf(k); console.log("GOR", k, m.slice(1).filter((l) => l.split(";")[i]?.trim()).length, "of", m.length - 1); }
