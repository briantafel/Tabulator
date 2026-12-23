#!/usr/bin/env node
/* One-off, read-only probe of the overseas wind sources (2026-12-23). Prints what each answers; writes nothing anywhere.
 * Run through the wind-hist-probe workflow: gh workflow run wind-hist-probe.yml --ref <branch> -f script=wind-world-probe.js */
import { readFileSync } from "node:fs";
import { UA, coordsOf, sleep } from "./common.js";

const root = new URL("../..", import.meta.url).pathname;
const resorts = JSON.parse(readFileSync(`${root}src/data/resorts.json`, "utf8")).resorts.filter((r) => r.archiveOnly);
const rad = Math.PI / 180;
const km = ([a, b], [c, d]) => { const x = Math.sin(((c - a) * rad) / 2), y = Math.sin(((d - b) * rad) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * rad) * Math.cos(c * rad) * y * y)); };
const nearest = (lat, lon) => resorts.map((r) => [r.id, km(coordsOf(r), [lat, lon])]).filter((x) => x[1] <= 40);

async function get(url, { head = false, bytes = 0, timeout = 90000, headers = {} } = {}) {
  const res = await fetch(url, { method: head ? "HEAD" : "GET", headers: { "User-Agent": UA, ...headers, ...(bytes ? { Range: `bytes=0-${bytes}` } : {}) }, signal: AbortSignal.timeout(timeout) });
  const buf = head ? Buffer.alloc(0) : Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, text: buf.toString("utf8"), len: res.headers.get("content-length"), type: res.headers.get("content-type"), headers: res.headers };
}
async function show(label, url, n = 600, opts) {
  await sleep(1100);
  try { const r = await get(url, opts); console.log(`\n### ${label}\n${url}\nHTTP ${r.status} ${r.type} len=${r.len ?? r.buf.length}\n${r.text.slice(0, n)}`); return r; }
  catch (e) { console.log(`\n### ${label}\n${url}\nERROR ${e.message} ${e.cause?.code ?? ""}`); return null; }
}
const sections = {
  async slf() {
    const s = await show("slf imis stations", "https://measurement-api.slf.ch/public/api/imis/stations", 400);
    if (s?.status === 200) for (const x of JSON.parse(s.text)) if (nearest(x.lat, x.lon).length && x.type === "WIND") console.log("  wind", x.code, x.elevation, nearest(x.lat, x.lon).map((n) => `${n[0]}:${n[1].toFixed(0)}`).join(","));
    for (const u of ["https://measurement-data.slf.ch/", "https://measurement-data.slf.ch/imis/", "https://measurement-data.slf.ch/imis/data.html", "https://measurement-data.slf.ch/imis/data/by_station/", "https://measurement-data.slf.ch/imis/stations.csv"]) await show("slf files", u, 1500);
    await show("slf api 30d", "https://measurement-api.slf.ch/public/api/imis/station/WFJ1/measurements?period_in_days=30", 300);
  },
  async mch() {
    await show("mch collection", "https://data.geo.admin.ch/api/stac/v1/collections/ch.meteoschweiz.ogd-smn", 3000);
    const it = await show("mch item", "https://data.geo.admin.ch/api/stac/v1/collections/ch.meteoschweiz.ogd-smn/items?limit=1", 200);
    if (it?.status === 200) { const j = JSON.parse(it.text); console.log(Object.keys(j.features[0].assets).join("\n")); }
    const base = "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn";
    await show("mch stations", `${base}/ogd-smn_meta_stations.csv`, 1500);
    const p = await show("mch params", `${base}/ogd-smn_meta_parameters.csv`, 300);
    if (p) console.log(p.buf.toString("latin1").split("\n").filter((l) => /wind|fkl|fu3|dkl|fve/i.test(l)).join("\n").slice(0, 4000));
    await show("mch h hist", `${base}/gue/ogd-smn_gue_h_historical_2020-2029.csv`, 900, { bytes: 3000 });
    await show("mch h recent", `${base}/gue/ogd-smn_gue_h_recent.csv`, 900, { bytes: 3000 });
    await show("mch h now", `${base}/gue/ogd-smn_gue_h_now.csv`, 900, { bytes: 3000 });
    for (const c of ["ch.meteoschweiz.ogd-smn-tower", "ch.meteoschweiz.ogd-smn-precip"]) await show(c, `https://data.geo.admin.ch/api/stac/v1/collections/${c}`, 500);
  },
  async geosphere() {
    for (const ds of ["station/historical/klima-v2-1h", "station/historical/tawes-v1-10min", "station/current/tawes-v1-10min", "station/historical/klima-v2-10min"]) {
      const r = await show(`geosphere ${ds}`, `https://dataset.api.hub.geosphere.at/v1/${ds}/metadata`, 300);
      if (r?.status === 200) {
        const j = JSON.parse(r.text);
        console.log("keys", Object.keys(j).join(","), "freq", j.frequency, "start", j.start_time, "end", j.end_time, "resp", j.response_formats?.join());
        console.log("wind params", JSON.stringify((j.parameters ?? []).filter((p) => /wind|^ff|^dd|^vv|wg|fk/i.test(p.name) || /wind|wind speed|gust/i.test(p.long_name))));
        console.log("station sample", JSON.stringify(j.stations?.[0]), "n", j.stations?.length);
        if (ds.endsWith("klima-v2-1h")) for (const s of j.stations ?? []) { const n = nearest(Number(s.lat), Number(s.lon)); if (n.length) console.log("  st", s.id, s.name, s.altitude, s.valid_from?.slice(0, 10), s.valid_to?.slice(0, 10), s.is_active, n.map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",")); }
      }
    }
    await show("gs data", "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1h?parameters=ff,ffx,dd&station_ids=5904&start=2025-01-10T00:00&end=2025-01-10T03:00", 1500);
    await show("gs tawes data", "https://dataset.api.hub.geosphere.at/v1/station/current/tawes-v1-10min?parameters=FF,FFX,DD&station_ids=11035", 1500);
  },
  async france() {
    for (const slug of ["donnees-climatologiques-de-base-horaires", "donnees-climatologiques-de-base-horaires-stations-complementaires"]) {
      const r = await show(slug, `https://www.data.gouv.fr/api/1/datasets/${slug}/`, 200);
      if (r?.status !== 200) continue;
      const j = JSON.parse(r.text);
      console.log("license", j.license, "resources", j.resources.length);
      for (const x of j.resources) if (/(_|\b)(05|38|73|74)(_|\b)/.test(x.title) && /2020|latest|previous|202[4-6]/.test(x.title)) console.log("  res", x.title, x.filesize, x.last_modified?.slice(0, 16), x.url);
      const one = j.resources.find((x) => /73.*(latest|2025)/i.test(x.title) || /H_73_latest/.test(x.url));
      if (one) {
        await sleep(1000);
        const d = await get(one.url);
        const { gunzipSync } = await import("node:zlib");
        const lines = gunzipSync(d.buf).toString("utf8").split("\n");
        console.log(one.url, d.status, d.buf.length, "lines", lines.length, "\n" + lines.slice(0, 3).join("\n") + "\n" + lines.at(-2));
        const H = lines[0].split(";"), ix = (k) => H.indexOf(k), st = new Map();
        for (const l of lines.slice(1)) { const c = l.split(";"); if (!c[1]) continue; const e = st.get(c[0]) ?? { name: c[1], lat: c[2], lon: c[3], alt: c[4], ff: 0, fxi: 0, n: 0, last: "" }; e.n++; if (c[ix("FF")]?.trim()) e.ff++; if (c[ix("FXI")]?.trim()) e.fxi++; e.last = c[5]; st.set(c[0], e); }
        for (const [id, e] of st) { const nn = nearest(Number(e.lat), Number(e.lon)); if (nn.length) console.log("  st", id, e.name, e.alt, `n=${e.n} ff=${e.ff} fxi=${e.fxi} last=${e.last}`, nn.map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",")); }
      }
    }
  },
  async italy() {
    const s = await show("bz stations", "https://geoservices.buergernetz.bz.it/services/meteo/v1/stations?coord_sys=EPSG:4326", 700);
    if (s?.status === 200) { const j = JSON.parse(s.text); for (const f of j.features ?? j) { const p = f.properties ?? f; const g = f.geometry?.coordinates; if (g && nearest(g[1], g[0]).length) console.log("  st", p.SCODE, p.NAME_D, p.ALT, nearest(g[1], g[0]).map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",")); } }
    await show("bz sensors", "https://geoservices.buergernetz.bz.it/services/meteo/v1/sensors?station_code=83200MS", 1200);
    await show("bz ts old", "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=83200MS&sensor_code=WG.BOE&date_from=20201001&date_to=20201101", 400);
    await show("bz ts long", "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=83200MS&sensor_code=WG&date_from=20250101&date_to=20250201", 400);
    await show("bz catalogue", "https://data.civis.bz.it/api/3/action/package_show?id=misure-meteo-e-idrografiche", 2500);
    await show("lombardy stations", "https://www.dati.lombardia.it/resource/nf78-nj6b.json?$where=provincia='SO'%20AND%20(tipologia='Velocit%C3%A0%20Vento'%20OR%20tipologia='Direzione%20Vento')&$limit=100", 6000);
    await show("lombardy live", "https://www.dati.lombardia.it/resource/647i-nhxk.json?$limit=3&$order=data%20DESC", 700);
    await show("lombardy datasets", "https://www.dati.lombardia.it/api/catalog/v1?q=Dati%20sensori%20meteo&domains=www.dati.lombardia.it&limit=30", 100);
    const c = await get("https://www.dati.lombardia.it/api/catalog/v1?q=sensori%20meteo&domains=www.dati.lombardia.it&limit=40").catch(() => null);
    if (c?.status === 200) for (const r of JSON.parse(c.text).results) console.log("  ds", r.resource.id, r.resource.name);
    await show("aosta home", "https://presidi2.regione.vda.it/str_dataview_download", 1500);
    await show("aosta cf", "https://cf.regione.vda.it/", 600);
  },
  async japan() {
    const t = await show("amedas table", "https://www.jma.go.jp/bosai/amedas/const/amedastable.json", 300);
    const table = JSON.parse(t.text), now = new Date(Date.now() + 9 * 3600e3 - 3600e3);
    const d = now.toISOString().slice(0, 10).replace(/-/g, ""), h = String(now.getUTCHours()).padStart(2, "0");
    const m = await show("amedas map", `https://www.jma.go.jp/bosai/amedas/data/map/${d}${h}0000.json`, 300);
    const map = m?.status === 200 ? JSON.parse(m.text) : {};
    for (const [id, s] of Object.entries(table)) { const lat = s.lat[0] + s.lat[1] / 60, lon = s.lon[0] + s.lon[1] / 60, n = nearest(lat, lon); if (n.length) console.log("  st", id, s.enName, s.alt, s.elems, map[id]?.wind ? "wind" : "-", n.map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",")); }
    console.log("map sample", JSON.stringify(map["14163"]));
    const b = `${String(Math.floor(now.getUTCHours() / 3) * 3).padStart(2, "0")}`;
    const p = await show("amedas point", `https://www.jma.go.jp/bosai/amedas/data/point/14163/${d}_${b}.json`, 200);
    if (p?.status === 200) console.log(JSON.stringify(Object.entries(JSON.parse(p.text)).at(-1)));
    for (const back of [7, 10, 12]) { const x = new Date(Date.now() - back * 86400e3).toISOString().slice(0, 10).replace(/-/g, ""); await show(`amedas ${back}d`, `https://www.jma.go.jp/bosai/amedas/data/map/${x}000000.json`, 80); }
    await show("jma data robots", "https://www.data.jma.go.jp/robots.txt", 1500);
    await show("jma robots", "https://www.jma.go.jp/robots.txt", 600);
    await show("jma etrn notice", "https://www.data.jma.go.jp/stats/etrn/index.php", 300);
  },
  async nordic() {
    for (const p of [4, 3, 21]) {
      const r = await show(`smhi param ${p}`, `https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/${p}.json`, 500);
      if (r?.status === 200) { const j = JSON.parse(r.text); console.log(j.title, j.summary, j.unit); for (const s of j.station) { const n = nearest(s.latitude, s.longitude); if (n.length) console.log("  st", s.key, s.name, s.height, s.active, new Date(s.from).toISOString().slice(0, 10), new Date(s.to).toISOString().slice(0, 10), n.map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",")); } }
    }
    await show("smhi archive", "https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/21/station/134110/period/corrected-archive/data.csv", 1500, { bytes: 3000 });
    await show("smhi months", "https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/4/station/134110/period/latest-months/data.csv", 900);
    await show("smhi terms", "https://www.smhi.se/en/services/open-data/conditions-of-use-1.33347", 300);
    await show("frost no id", "https://frost.met.no/sources/v0.jsonld?types=SensorSystem&country=NO", 500);
  },
  async south() {
    for (const d of [2, 400, 1500, 2250]) { const x = new Date(Date.now() - d * 86400e3).toISOString().slice(0, 10).replace(/-/g, ""); await show(`smn ${d}d ago`, `https://ssl.smn.gob.ar/dpd/descarga_opendata.php?file=observaciones/datohorario${x}.txt`, 500); }
    await show("smn stations", "https://ssl.smn.gob.ar/dpd/zipopendata.php?dato=estaciones", 100);
    await show("smn terms page", "https://www.smn.gob.ar/descarga-de-datos", 400);
    await show("dmc no token", "https://climatologia.meteochile.gob.cl/application/servicios/getDatosRecientesRedEma", 800);
    await show("dmc stations", "https://climatologia.meteochile.gob.cl/application/servicios/getEstacionesRedEma", 800);
    await show("dmc catastro", "https://climatologia.meteochile.gob.cl/application/productos/estacionesRedNacional", 300);
  },
  async world() {
    const r = await show("isd history", "https://www.ncei.noaa.gov/pub/data/noaa/isd-history.csv", 200);
    if (r?.status === 200) for (const l of r.text.split("\n").slice(1)) {
      const c = l.split('","').map((x) => x.replace(/"/g, "").trim()); if (c.length < 11) continue;
      const lat = Number(c[6]), lon = Number(c[7]); if (!lat && !lon) continue;
      const n = nearest(lat, lon); if (n.length && c[10] >= "20241001") console.log("  isd", c[0] + c[1], c[2], c[3], c[4], c[8], c[9], c[10], n.map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(","));
    }
    await show("isd access", "https://www.ncei.noaa.gov/data/global-hourly/access/2025/16052099999.csv", 700, { bytes: 3000 });
    for (const net of ["CH", "AT", "FR", "IT", "JP", "NO", "SE", "CL", "AR", "GE"]) {
      const x = await show(`iem ${net}`, `https://mesonet.agron.iastate.edu/geojson/network/${net}__ASOS.geojson`, 60);
      if (x?.status === 200) for (const f of JSON.parse(x.text).features) { const g = f.geometry.coordinates, n = nearest(g[1], g[0]); if (n.length) console.log("  iem", f.properties.sid, f.properties.sname, f.properties.elevation, f.properties.online, n.map((y) => `${y[0]}:${y[1].toFixed(0)}`).join(",")); }
    }
  },
};
const want = (process.env.PROBE ?? "").split(",").filter(Boolean);
for (const [name, fn] of Object.entries(sections)) {
  if (want.length && !want.includes(name)) continue;
  console.log(`\n\n=================== ${name} ===================`);
  try { await fn(); } catch (e) { console.log(`SECTION ${name} failed: ${e.stack}`); }
}
