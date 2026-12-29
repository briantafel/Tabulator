/* Which summit stations can join the live-season wind test (scripts/wind/live-prereg.json)? Station positions and USGS ground
 * heights only: it asks for no reading and no forecast, and prints none. By hand, on GitHub's runners:
 *   "Try one archive source (no upload)", module wind-live-heights
 *
 * COMMITTED BEFORE IT WAS RUN (2026-12-29). Run once; the result is final either way. A stop is not a result.
 *
 * A station of src/data/wind-stations.json "nws" joins when all of these hold. The Colorado four have their own group.
 *   1. Feed:     in the count-only columns of the probe of 2026-12-23 (run 51420693987) it sent at least one report with a gust
 *                per hour, and a gust in at least 10% of its reports. Not in that probe = out. Counts of reports, no wind value.
 *   2. Height:   its listed height is no more than 150 m below the lift top of the nearest app resort (resort-elevations.json).
 *   3. Position: USGS ground at the Weather Service's position is within 15 m of the listed height (the past test's limit).
 *   4. Exposure: at least 80% of the ground within 500 m (40 m grid) is lower than the ground at the station.
 *   5. One station per HRRR grid cell: the highest listed one. This script does not check it. It was checked by hand from the
 *      printed positions with cell() of scripts/wind/terrain_search.py: no two share a cell. (Header corrected after the run;
 *      the code is as it was run.)
 * No second radius, tolerance or list is tried. */
import { readFile } from "node:fs/promises";
import { sleep } from "./common.js";

export const FEED = {   // id: [reports, reports with a gust, hours spanned], run 51420693987
  AMB: [119, 60, 168], ALT: [118, 57, 168], CLN: [113, 0, 167], HDP: [500, 344, 142], IFF: [500, 274, 105], PKC: [147, 72, 168],
  PCT: [149, 60, 167], PCLML: [150, 77, 168], PCM05: [148, 73, 168], PCM06: [153, 76, 168], PC056: [500, 245, 134],
  BRW: [433, 259, 168], EMPUT: [500, 279, 44], MBY: [500, 294, 44], DVP: [500, 268, 45], DVO: [500, 0, 52], SB2: [500, 280, 142],
  OGP: [500, 287, 142], SBBWK: [500, 289, 138], SBT15: [147, 72, 168], SNI: [500, 281, 143], UTPW3: [500, 233, 96],
  UTPWD: [500, 285, 45], UTPOW: [500, 259, 92], JHS: [500, 300, 152], JHR: [500, 315, 150], JHBRG: [500, 296, 153],
  GTFM: [500, 291, 154], BIGMS: [131, 82, 167], SIBSV: [500, 248, 152], SUMAM: [500, 256, 153], BMTSV: [500, 266, 146],
  SCTAM: [500, 275, 159], RHTAM: [500, 260, 151], MTH01: [500, 250, 46], MTH02: [500, 110, 52], MTH03: [500, 252, 45],
  MTH07: [500, 95, 55], MTH08: [500, 274, 47], MTH11: [500, 245, 46], MTH12: [500, 285, 47], MTH16: [500, 94, 58],
  MTH20: [500, 253, 46], PG959: [500, 234, 96], SLIDE: [378, 266, 167], STORM: [500, 247, 45], HMDC1: [142, 80, 167],
  CPLC1: [429, 0, 168],
};
export const RULE = { belowTopM: 150, groundM: 15, radiusM: 500, stepM: 40, lowerShare: 0.8, gustsPerHour: 1, gustShare: 0.1 };
const R_EARTH = 6371000, SAMPLES = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples";

/** Rules 1 and 2, from files alone: [{id, name, elev, resort, km, top}] and what was left out and why. */
export function shortlist(nws, tops) {
  const near = new Map();
  for (const [resort, list] of Object.entries(nws)) for (const s of list) {
    const old = near.get(s.id);
    if (!old || s.km < old.km) near.set(s.id, { id: s.id, name: s.name, elev: s.elev, resort, km: s.km, top: tops[resort]?.top_m });
  }
  const kept = [], out = [];
  for (const id of Object.keys(FEED)) {
    const s = near.get(id), [n, gusts, hours] = FEED[id];
    const why = !s ? "not collected live" : gusts / hours < RULE.gustsPerHour || gusts / n < RULE.gustShare ? `feed: ${gusts} gust reports in ${hours} h`
      : !(s.elev >= s.top - RULE.belowTopM) ? `height: ${s.elev} m, lift top of ${s.resort} ${s.top} m` : null;
    (why ? out : kept).push(why ? { id, why } : s);
  }
  return { kept, out };
}

/** The 40 m grid within 500 m, the station first. */
export function circle(lat, lon) {
  const n = Math.floor(RULE.radiusM / RULE.stepM), pts = [[lat, lon]];
  for (let j = -n; j <= n; j++) for (let i = -n; i <= n; i++) {
    const e = i * RULE.stepM, u = j * RULE.stepM;
    if ((i || j) && Math.hypot(e, u) <= RULE.radiusM) pts.push([lat + (u / R_EARTH) * (180 / Math.PI), lon + (e / (R_EARTH * Math.cos((lat * Math.PI) / 180))) * (180 / Math.PI)]);
  }
  return pts;
}

/** Rules 3 and 4 from the heights of circle(): the first is the station's own. */
export function judge(elev, hs) {
  const [own, ...round] = hs, lower = round.filter((h) => h < own).length / round.length;
  return { ground: own, lower, position: Math.abs(own - elev) <= RULE.groundM, exposed: lower >= RULE.lowerShare };
}

async function ask(url, body, tries = 5) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { method: body ? "POST" : "GET", body, headers: { "User-Agent": "station-metadata-check/1.0", Accept: "application/json, application/geo+json" }, signal: AbortSignal.timeout(90e3) });
      if (r.ok) return await r.json();
      err = `HTTP ${r.status}`;
    } catch (e) { err = e.message; }
    await sleep(8000 * (i + 1));
  }
  throw new Error(`STOPPED, not a result: ${err} from ${url.split("?")[0]}`);
}

async function heights(pts) {
  const geometry = JSON.stringify({ points: pts.map(([la, lo]) => [lo, la]), spatialReference: { wkid: 4326 } });
  const d = await ask(SAMPLES, new URLSearchParams({ geometry, geometryType: "esriGeometryMultipoint", returnFirstValueOnly: "true", interpolation: "RSP_BilinearInterpolation", f: "json" }));
  const got = new Map((d.samples ?? []).map((s) => [Number(s.locationId), Number(s.value)]));
  const hs = pts.map((_, i) => got.get(i));
  if (!hs.every((h) => h > -500 && h < 9000)) throw new Error(`STOPPED, not a result: ${got.size} usable heights for ${pts.length} points`);
  return hs;
}

export async function collect({ log }) {
  const root = new URL("../..", import.meta.url).pathname, read = async (p) => JSON.parse(await readFile(`${root}${p}`, "utf8"));
  const { kept, out } = shortlist((await read("src/data/wind-stations.json")).nws, (await read("src/data/resort-elevations.json")).resorts);
  for (const o of out) log(`OUT  ${o.id}: ${o.why}`);
  for (const s of kept) {
    const meta = await ask(`https://api.weather.gov/stations/${s.id}`), [lon, lat] = meta.geometry.coordinates;
    const r = judge(s.elev, await heights(circle(lat, lon)));
    log(`${r.position && r.exposed ? "IN  " : "OUT "} ${s.id} | ${s.name} | ${lat}, ${lon} | listed ${s.elev} m, ground ${r.ground.toFixed(1)} m (${(r.ground - s.elev).toFixed(1)}) ${r.position ? "ok" : "FAILS"} | ${(100 * r.lower).toFixed(0)}% of the ground around is lower ${r.exposed ? "ok" : "FAILS"} | ${s.resort} ${s.km} km, lift top ${s.top} m | ${meta.properties?.timeZone}`);
    await sleep(500);
  }
  return { ok: true, rows: 0 };
}
