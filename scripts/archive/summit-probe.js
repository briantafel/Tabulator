/* Summit-station census probe, 2026-12-23 (read-only, Actions; writes nothing). Asks api.weather.gov by ID for ridge
 * stations that the nearby-station list omits, lists each state's stations to find others close to a resort and high
 * up, and asks the Iowa Mesonet whether it holds history for each. NWAC ids are left out: NWAC declined access. */
import { readFileSync } from "node:fs";
import { UA, sleep } from "./common.js";

const NWS = "https://api.weather.gov";
const IDS = (process.env.IDS || "AMB JHS JHRV JHR SIBSV SUMAM MTH11 MTH23 KWSIX OGP GTFM CAABT CABP6 CAGDH CAHPK CAVPQ CAVLP CASCP CAWCP KCCU KCPW PKC BRW SOLSM UTPW3 HMDC1 KC07 SLIDE STORM CLN HDP HP ATB SNI HID MAN CDYBK BSKY PSUM MTMTX KMMH").split(/\s+/).filter(Boolean);
const SKIP = /^(MHM|TIM|GVT|CMT69|MTB50|STS54)/; // NWAC
let failed = 0, asked = 0;

const meta = JSON.parse(readFileSync("src/data/resorts.json", "utf8")).resorts.filter((r) => !r.archiveOnly);
const tops = JSON.parse(readFileSync("src/data/resort-elevations.json", "utf8")).resorts;
const extraTop = { homewood: 2404, "mt-hood-meadows": 2220, timberline: 2600, "mt-hood-skibowl": 1555 }; // approximate
const resorts = meta.map((r) => ({ id: r.id, p: r.nws ?? r.latlon, top: tops[r.id]?.top_m ?? extraTop[r.id], ca: r.region === "Canada" }));
resorts.push({ id: "bear-valley", p: [38.49, -120.04], top: 2590 }, { id: "june-mountain", p: [37.767, -119.09], top: 3090 });
const rad = Math.PI / 180;
const km = ([a, b], [c, d]) => { const x = Math.sin(((c - a) * rad) / 2), y = Math.sin(((d - b) * rad) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * rad) * Math.cos(c * rad) * y * y)); };

async function get(url) {
  let err = "";
  for (let i = 1; i <= 4; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/geo+json, application/json" }, signal: AbortSignal.timeout(45000) });
      if (r.status === 404) return { status: 404 };
      if (r.ok) return { status: r.status, json: await r.json() };
      err = `HTTP ${r.status}`;
      if (r.status === 401 || r.status === 403) break;
    } catch (e) { err = e.cause?.code ?? e.message; }
    console.log(`  wait ${10 * i} s: ${err} (try ${i}/4) ${url}`);
    await sleep(10000 * i);
  }
  failed++;
  console.log(`FAILED ${url}: ${err}`);
  return { status: 0, err };
}

function near(lat, lon) {
  let best = null;
  for (const r of resorts) { const d = km(r.p, [lat, lon]); if (!best || d < best.d) best = { r, d }; }
  return best;
}

async function look(id, how) {
  if (SKIP.test(id)) return console.log(`SKIP ${id} (NWAC)`);
  asked++;
  const s = await get(`${NWS}/stations/${id}`);
  if (!s.json) return console.log(`S ${JSON.stringify({ id, how, status: s.status })}`);
  const p = s.json.properties, [lon, lat] = s.json.geometry.coordinates;
  if (/NWAC|Northwest Avalanche/i.test(`${p.provider} ${p.name}`)) return console.log(`SKIP ${id} (provider NWAC)`);
  const n = near(lat, lon), elev = p.elevation?.value ?? null;
  const o = await get(`${NWS}/stations/${id}/observations?limit=72`);
  const f = o.json?.features ?? [];
  const has = (k) => f.filter((x) => x.properties[k]?.value != null);
  const w = has("windSpeed"), g = has("windGust");
  console.log(`S ${JSON.stringify({ id, how, status: s.status, name: p.name, provider: p.provider ?? null, sub: p.subProvider ?? null, lat: +lat.toFixed(4), lon: +lon.toFixed(4), elev: elev && Math.round(elev),
    resort: n.r.id, km: +n.d.toFixed(1), top: n.r.top, n: f.length, wind: w.length, gust: g.length, maxKmh: Math.max(0, ...w.map((x) => x.properties.windSpeed.value)),
    windAt: w[0]?.properties.timestamp ?? null, latest: f[0]?.properties.timestamp ?? null, oldest: f.at(-1)?.properties.timestamp ?? null, ageMin: w[0] ? Math.round((Date.now() - Date.parse(w[0].properties.timestamp)) / 60000) : null })}`);
  const i = await get(`https://mesonet.agron.iastate.edu/api/1/station/${id}.json`);
  console.log(`I ${id} ${i.status} ${JSON.stringify((i.json?.data ?? []).map((x) => [x.network, x.archive_begin, x.archive_end, +x.latitude?.toFixed(3), +x.longitude?.toFixed(3)]))}`);
  await sleep(250);
}

console.log(`run at ${new Date().toISOString()}; ${IDS.length} named ids`);
for (const id of IDS) await look(id, "named");

// Every station NWS lists for a resort state: keep the close, high ones the named list did not cover.
const found = new Map();
for (const st of (process.env.STATES || "CA NV WA OR CO UT WY ID MT NM NY VT").split(" ").filter(Boolean)) {
  let url = `${NWS}/stations?state=${st}&limit=500`, pages = 0, total = 0;
  while (url && pages < 40) {
    const r = await get(url);
    if (!r.json) break;
    pages++;
    const fs = r.json.features ?? [];
    total += fs.length;
    for (const f of fs) {
      const [lon, lat] = f.geometry.coordinates, p = f.properties, elev = p.elevation?.value;
      const n = near(lat, lon);
      if (n.d <= 6 && elev != null && elev >= n.r.top - 450) found.set(p.stationIdentifier, { n, elev });
    }
    url = fs.length ? r.json.pagination?.next : null;
    await sleep(200);
  }
  console.log(`STATE ${st}: ${total} stations on ${pages} pages${url && pages >= 40 ? " (PAGE CAP HIT, list incomplete)" : ""}`);
}
console.log(`state lists: ${found.size} stations within 6 km and no more than 450 m under a resort top`);
for (const id of found.keys()) if (!IDS.includes(id)) await look(id, "state-list");
console.log(`done: ${asked} ids asked, ${failed} requests failed`);
if (failed) process.exitCode = 1;
