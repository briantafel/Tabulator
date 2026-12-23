/* North America wind station probe (2026-12-23). Actions only, read-only, writes nothing to the archive. Run with
 * wind-hist-probe.yml (input script=wind-na-probe.js). Lists PUBLIC stations near the US and Canadian app resorts that the
 * station list does not hold yet, and checks that they really hold wind: IEM networks (ASOS, DCP/HADS, RWIS), NWS station
 * list for the resorts with no station, CDEC, the BC Wildfire data mart and Alberta Wildfire. NWAC is excluded on purpose
 * (outside access refused): nothing here asks nwac.us, and stations NWS attributes to it are named and left alone. */
import { appendFileSync, readFileSync } from "node:fs";
import { UA, coordsOf, sleep } from "./common.js";

const out = [];
const say = (s = "") => { console.log(s); out.push(s); };
const flush = () => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.splice(0).join("\n") + "\n"); };
let failed = 0;

const resorts = JSON.parse(readFileSync("src/data/resorts.json", "utf8")).resorts.filter((r) => r.nws || r.region === "Canada");
const elev = JSON.parse(readFileSync("src/data/resort-elevations.json", "utf8")).resorts;
const listed = JSON.parse(readFileSync("src/data/wind-stations.json", "utf8")).nws;
const have = new Set(Object.values(listed).flat().map((s) => s.id));
const km = ([a, b], [c, d]) => { const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2), y = Math.sin(((d - b) * r) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y)); };
const near = (lat, lon) => resorts.map((r) => [r.id, Number(km(coordsOf(r), [lat, lon]).toFixed(1))]).filter((x) => x[1] <= 40).sort((a, b) => a[1] - b[1]);
const vsTop = (id, m) => (m == null || elev[id]?.top_m == null ? "?" : String(Math.round(m - elev[id].top_m)));
const where = (n, m) => n.slice(0, 4).map(([id, d]) => `${id} ${d} km (${vsTop(id, m)} m vs top)`).join("; ");

const lastHit = new Map();
async function get(url, { timeout = 90000, gap = 1000, tries = 3 } = {}) {
  const host = new URL(url).host;
  let err = "";
  for (let i = 0; i < tries; i++) {
    const wait = (lastHit.get(host) ?? 0) + (host.includes("mesonet.agron") ? 2500 : gap) - Date.now();
    if (wait > 0) await sleep(wait);
    lastHit.set(host, Date.now());
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeout) });
      const text = await res.text();
      if (res.ok) return { status: res.status, text };
      err = `HTTP ${res.status} ${text.replace(/\s+/g, " ").slice(0, 120)}`;
      if (res.status === 401 || res.status === 403) return { status: res.status, text, err };
      if (res.status < 500 && res.status !== 429) return { status: res.status, text, err };
      console.log(`  wait: ${err} (${host}), try ${i + 1}/${tries}`);
      await sleep(10000 * (i + 1));
    } catch (e) { err = `${e.message} ${e.cause?.code ?? ""}`; }
  }
  return { status: 0, text: "", err };
}
const getJson = async (u, o) => { const r = await get(u, o); if (r.status !== 200) throw new Error(r.err ?? `HTTP ${r.status}`); return JSON.parse(r.text); };
const section = async (name, fn) => { say(`\n## ${name}\n`); try { await fn(); } catch (e) { say(`**FAILED** ${name}: ${e.message}`); failed++; } flush(); };
const csvCells = (l) => (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) ?? []).slice(0, -1).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, ""));

const IEM = "https://mesonet.agron.iastate.edu";
const US = ["CA", "NV", "WA", "OR", "CO", "UT", "WY", "ID", "MT", "NM", "NY", "VT"];
const cand = { DCP: [], RWIS: [], ASOS: [] };
await section("IEM stations within 40 km of a resort, not in the list", async () => {
  const nets = US.flatMap((s) => [`${s}_ASOS`, `${s}_DCP`, `${s}_RWIS`]).concat(["CA_BC_ASOS", "CA_AB_ASOS", "CA_ON_ASOS", "CA_QC_ASOS"]);
  for (const net of nets) {
    const r = await get(`${IEM}/geojson/network/${net}.geojson`);
    if (r.status !== 200) { say(`- ${net}: ${r.err}`); continue; }
    const kind = net.split("_").at(-1);
    let n = 0;
    for (const f of JSON.parse(r.text).features ?? []) {
      const [lon, lat] = f.geometry?.coordinates ?? [], p = f.properties ?? {}, id = f.id ?? p.sid;
      if (lat == null) continue;
      const nr = near(lat, lon);
      if (!nr.length || have.has(id) || have.has(`K${id}`)) continue;
      cand[kind].push({ id, net, name: p.sname, elev: Number(p.elevation), lat, lon, near: nr, online: p.online }); n++;
    }
    say(`- ${net}: ${n} candidates`);
  }
});

const Q = "sts=2025-01-10T00:00Z&ets=2025-01-17T00:00Z";
const report = (rows) => {
  say("| station | net | elev m | speed rows | gust rows | resorts | name |\n|---|---|---:|---:|---:|---|---|");
  for (const s of rows.sort((a, b) => (b.elev ?? 0) - (a.elev ?? 0))) say(`| ${s.id} | ${s.net} | ${Math.round(s.elev)} | ${s.speed} | ${s.gust} | ${where(s.near, s.elev)} | ${String(s.name).replace(/\|/g, "/").slice(0, 60)} |`);
};

await section("HADS wind, week of 2025-01-10 (stations with wind only; units are the DCP's)", async () => {
  const all = cand.DCP, hit = [];
  for (let i = 0; i < all.length; i += 40) {
    const chunk = all.slice(i, i + 40);
    const r = await get(`${IEM}/cgi-bin/request/hads.py?stations=${chunk.map((s) => s.id).join("&stations=")}&${Q}&what=txt&delim=comma`, { timeout: 240000 });
    if (r.status !== 200 || (/^error/i.test(r.text) && !/no results found/i.test(r.text))) { say(`- chunk ${i}: ${r.err ?? r.text.slice(0, 150)}`); failed++; continue; }
    const L = r.text.split("\n").filter((l) => l.trim()), H = (L.shift() ?? "").split(",");
    const us = H.map((h, j) => (h.startsWith("US") ? j : -1)).filter((j) => j >= 0), ug = H.map((h, j) => (/^U[GP]/.test(h) ? j : -1)).filter((j) => j >= 0);
    const by = new Map();
    for (const l of L) { const c = l.split(","); const e = by.get(c[0]) ?? by.set(c[0], [0, 0]).get(c[0]); if (us.some((j) => c[j] !== "" && c[j] !== undefined)) e[0]++; if (ug.some((j) => c[j] !== "" && c[j] !== undefined)) e[1]++; }
    for (const s of chunk) { const e = by.get(s.id); if (e && (e[0] || e[1])) hit.push({ ...s, speed: e[0], gust: e[1] }); }
  }
  say(`${all.length} DCP candidates, ${hit.length} with wind.\n`); report(hit);
});

await section("IEM RWIS wind, week of 2025-01-10", async () => {
  const hit = [];
  for (const net of [...new Set(cand.RWIS.map((s) => s.net))]) {
    const st = cand.RWIS.filter((s) => s.net === net);
    const r = await get(`${IEM}/cgi-bin/request/rwis.py?network=${net}&stations=${st.map((s) => s.id).join("&stations=")}&src=atmos&what=txt&delim=comma&tz=UTC&sts=2025-01-10T00:00&ets=2025-01-17T00:00`, { timeout: 240000 });
    if (r.status !== 200) { say(`- ${net}: ${r.err}`); continue; }
    const L = r.text.split("\n").filter((l) => l.trim()), H = (L.shift() ?? "").split(",").map((h) => h.trim());
    say(`- ${net} header: ${H.join(",").slice(0, 200)}; ${L.length} rows`);
    const a = H.indexOf("sknt"), g = H.indexOf("gust"), by = new Map();
    for (const l of L) { const c = l.split(","); const e = by.get(c[0]) ?? by.set(c[0], [0, 0]).get(c[0]); if (a >= 0 && c[a] && c[a] !== "None" && c[a] !== "M") e[0]++; if (g >= 0 && c[g] && c[g] !== "None" && c[g] !== "M") e[1]++; }
    for (const s of st) { const e = by.get(s.id); if (e && (e[0] || e[1])) hit.push({ ...s, speed: e[0], gust: e[1] }); }
  }
  say(`\n${cand.RWIS.length} RWIS candidates, ${hit.length} with wind.\n`); report(hit);
});

await section("IEM ASOS/AWOS wind, week of 2025-01-10", async () => {
  if (!cand.ASOS.length) return say("no candidates");
  const q = cand.ASOS.map((s) => `station=${s.id}`).join("&");
  const r = await get(`${IEM}/cgi-bin/request/asos.py?${q}&data=sknt&data=gust&sts=2025-01-10T00:00Z&ets=2025-01-17T00:00Z&tz=Etc/UTC&format=onlycomma&report_type=3&report_type=4`, { timeout: 240000 });
  if (r.status !== 200) throw new Error(r.err);
  const L = r.text.split("\n").filter((l) => l.trim() && !l.startsWith("#")), H = L.shift().split(",");
  const by = new Map();
  for (const l of L) { const c = l.split(","); const e = by.get(c[0]) ?? by.set(c[0], [0, 0]).get(c[0]); if (c[H.indexOf("sknt")] !== "M") e[0]++; if (c[H.indexOf("gust")]?.trim() !== "M") e[1]++; }
  const hit = cand.ASOS.map((s) => ({ ...s, speed: by.get(s.id)?.[0] ?? 0, gust: by.get(s.id)?.[1] ?? 0 })).filter((s) => s.speed);
  report(hit);
});

await section("NWS station list for resorts with no station (all properties; who provides each)", async () => {
  for (const r of resorts.filter((x) => x.nws && !listed[x.id])) {
    const p = await getJson(`https://api.weather.gov/points/${r.nws[0]},${r.nws[1]}`);
    const list = await getJson(p.properties.observationStations);
    say(`\n### ${r.id} (top ${elev[r.id]?.top_m ?? "?"} m)\n| id | km | elev m | vs top | provider | wind km/h now | name |\n|---|---:|---:|---:|---|---|---|`);
    for (const f of (list.features ?? []).map((f) => ({ f, d: km(r.nws, [f.geometry.coordinates[1], f.geometry.coordinates[0]]) })).filter((x) => x.d <= 40).sort((a, b) => a.d - b.d)) {
      const q = f.f.properties, m = q.elevation?.value == null ? null : Math.round(q.elevation.value);
      const provider = [q.provider, q.subProvider].filter(Boolean).join("/");
      let w = "-";
      if (/nwac|northwest avalanche/i.test(`${provider} ${q.name}`)) w = "NWAC: not asked";
      else {
        try { const o = await getJson(`https://api.weather.gov/stations/${q.stationIdentifier}/observations?limit=12`); const x = (o.features ?? []).find((z) => z.properties.windSpeed?.value != null); if (x) w = `${x.properties.windSpeed.value.toFixed(0)} @ ${x.properties.timestamp.slice(0, 10)}`; } catch (e) { w = `error ${e.message.slice(0, 40)}`; }
      }
      say(`| ${q.stationIdentifier} | ${f.d.toFixed(1)} | ${m ?? "?"} | ${vsTop(r.id, m)} | ${provider || "?"} | ${w} | ${q.name} |`);
    }
  }
});

await section("CDEC (California) stations with wind near a resort", async () => {
  const rb = await get("https://cdec.water.ca.gov/robots.txt");
  say(`robots.txt: ${rb.status} ${rb.text.replace(/\s+/g, " ").slice(0, 300)}`);
  const found = new Map();
  for (const sensor of [9, 77]) {
    const r = await get(`https://cdec.water.ca.gov/dynamicapp/staSearch?sta=&sensor_chk=on&sensor=${sensor}&collect=NONE+SPECIFIED&dur=&active_chk=on&active=Y&loc_chk=off&lon1=&lon2=&lat1=&lat2=&elev1=-5&elev2=99000&nearby=&basin_chk=off&hydro=NONE+SPECIFIED&basin=NONE+SPECIFIED&county=NONE+SPECIFIED&agency_num=NONE+SPECIFIED&display=sta`, { timeout: 120000 });
    if (r.status !== 200) throw new Error(r.err);
    const trs = r.text.split(/<tr[^>]*>/i).map((t) => [...t.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1].replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").trim()));
    if (sensor === 9) say(`first row cells: ${JSON.stringify(trs.find((c) => c.length > 6))}`);
    for (const c of trs) {
      const i = c.findIndex((x) => /^-1\d\d\.\d+$/.test(x));
      if (i < 2) continue;
      const lon = Number(c[i]), lat = Number(c[i - 1]), ft = Number(c[i - 2]?.replace(/,/g, "")) ;
      const nr = near(lat, lon);
      if (!nr.length) continue;
      const e = found.get(c[0]) ?? { id: c[0], name: c[1], lat, lon, elev: Number.isFinite(ft) ? ft * 0.3048 : NaN, near: nr, sensors: [], net: "CDEC" };
      e.sensors.push(sensor); found.set(c[0], e);
    }
  }
  say(`${found.size} CDEC wind stations within 40 km (elevation read from the column left of latitude, in feet).`);
  const hit = [];
  for (const s of found.values()) {
    const r = await get(`https://cdec.water.ca.gov/dynamicapp/req/JSONDataServlet?Stations=${s.id}&SensorNums=9,10,77&dur_code=H&Start=2025-01-10&End=2025-01-16`);
    let j = [];
    try { j = JSON.parse(r.text); } catch { say(`- ${s.id}: ${r.err ?? r.text.slice(0, 80)}`); }
    const ok = (n) => j.filter((x) => x.SENSOR_NUM === n && x.value > -9000).length;
    if (j.length && !hit.length) say(`sample: ${JSON.stringify(j.find((x) => x.value > -9000))}`);
    hit.push({ ...s, speed: ok(9), gust: ok(77) });
  }
  report(hit.filter((s) => s.speed || s.gust));
});

await section("BC Wildfire Service data mart", async () => {
  for (const u of ["https://catalogue.data.gov.bc.ca/api/3/action/package_search?q=wildfire+weather+station&rows=10"]) {
    const j = await getJson(u);
    for (const p of j.result.results) say(`- ${p.name}: licence "${p.license_title}"; resources ${(p.resources ?? []).slice(0, 3).map((x) => x.url).join(" ")}`);
  }
  const base = "https://www.for.gov.bc.ca/ftp/HPR/external/!publish/BCWS_DATA_MART/";
  const rb = await get("https://www.for.gov.bc.ca/robots.txt");
  say(`robots.txt: ${rb.status} ${rb.text.replace(/\s+/g, " ").slice(0, 300)}`);
  const list = async (u) => { const r = await get(u); if (r.status !== 200) throw new Error(`${u}: ${r.err}`); return [...r.text.matchAll(/href="([^"]+)"/gi)].map((m) => m[1]); };
  const top = await list(base);
  say(`listing: ${top.join(" ")}`);
  for (const y of ["2024/", "2026/"]) {
    const l = await list(base + y);
    say(`${y}: ${l.length} entries; ${l.slice(0, 6).join(" ")} ... ${l.slice(-6).join(" ")}`);
  }
  for (const doc of top.filter((h) => /\.(txt|md|pdf)$|readme|licen|terms/i.test(h))) {
    const r = await get(new URL(doc, base).href);
    say(`--- ${doc}: ${r.text.replace(/\s+/g, " ").slice(0, 1500)}`);
  }
  const l24 = await list(base + "2024/");
  for (const f of [l24.find((h) => /2024-01-10\.csv/.test(h)), l24.find((h) => /STATION/i.test(h))].filter(Boolean)) {
    const r = await get(new URL(f, base + "2024/").href, { timeout: 120000 });
    const L = r.text.split("\n");
    say(`--- ${f}: HTTP ${r.status}, ${L.length} lines, ${r.text.length} chars\n\`\`\`\n${L.slice(0, 4).join("\n")}\n\`\`\``);
    if (/STATION/i.test(f)) {
      const H = csvCells(L[0].trim()), ix = (re) => H.findIndex((h) => re.test(h));
      const [iid, inm, ila, ilo, iel] = [ix(/STATION_CODE/i), ix(/STATION_NAME/i), ix(/LAT/i), ix(/LONG/i), ix(/ELEV/i)];
      say("| code | name | elev m | resorts |\n|---|---|---:|---|");
      for (const l of L.slice(1).filter((x) => x.trim())) { const c = csvCells(l.trim()); const nr = near(Number(c[ila]), Number(c[ilo])); if (nr.length) say(`| ${c[iid]} | ${c[inm]} | ${c[iel]} | ${where(nr, Number(c[iel]))} |`); }
    }
  }
});

await section("Alberta Wildfire hourly weather layer (OGL-Alberta)", async () => {
  const base = "https://geospatial.alberta.ca/mimas/rest/services/wildfire/weather_station_reading/MapServer/9";
  const q = (o) => `${base}/query?${new URLSearchParams({ f: "json", ...o })}`;
  const stats = await getJson(q({ where: "1=1", outStatistics: JSON.stringify([{ statisticType: "min", onStatisticField: "WEATHER_DATE", outStatisticFieldName: "mn" }, { statisticType: "max", onStatisticField: "WEATHER_DATE", outStatisticFieldName: "mx" }, { statisticType: "count", onStatisticField: "OBJECTID", outStatisticFieldName: "n" }]) }));
  say(`stats: ${JSON.stringify(stats.features?.[0]?.attributes ?? stats)}`);
  const j = await getJson(q({ where: "1=1", outFields: "*", returnGeometry: "false", resultRecordCount: "100000" }));
  say(`sample: ${JSON.stringify(j.features?.[0]?.attributes)}`);
  const seen = new Set();
  say("| id | name | elev | resorts |\n|---|---|---:|---|");
  for (const { attributes: a } of j.features ?? []) { if (seen.has(a.STATION_ID)) continue; seen.add(a.STATION_ID); const nr = near(a.LATITUDE, a.LONGITUDE); if (nr.length) say(`| ${a.STATION_ID} | ${a.STATION_NAME} | ${a.ELEVATION} | ${where(nr, a.ELEVATION)} |`); }
});

await section("Quebec open data: station wind datasets", async () => {
  for (const q of ["vent station météo horaire", "SOPFEU météo", "stations météoroutières"]) {
    const j = await getJson(`https://www.donneesquebec.ca/recherche/api/3/action/package_search?q=${encodeURIComponent(q)}&rows=6`);
    say(`- "${q}": ${j.result.count} hits`);
    for (const p of j.result.results) say(`  - ${p.title} [${p.license_title}] ${p.resources?.[0]?.url ?? ""}`);
  }
});

flush();
if (failed) { console.error(`${failed} probe step(s) failed`); process.exit(1); }
