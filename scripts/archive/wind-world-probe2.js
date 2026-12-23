#!/usr/bin/env node
/* Second one-off, read-only probe (2026-12-23): file formats and history routes. Writes nothing. */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { UA, coordsOf, sleep } from "./common.js";

const root = new URL("../..", import.meta.url).pathname;
const resorts = JSON.parse(readFileSync(`${root}src/data/resorts.json`, "utf8")).resorts.filter((r) => r.archiveOnly);
const rad = Math.PI / 180;
const km = ([a, b], [c, d]) => { const x = Math.sin(((c - a) * rad) / 2), y = Math.sin(((d - b) * rad) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * rad) * Math.cos(c * rad) * y * y)); };
const near = (lat, lon) => resorts.map((r) => [r.id, km(coordsOf(r), [lat, lon])]).filter((x) => x[1] <= 40).map((x) => `${x[0]}:${x[1].toFixed(0)}`).join(",");
async function get(url, { bytes = 0, timeout = 90000, method = "GET", body, headers = {} } = {}) {
  const res = await fetch(url, { method, body, headers: { "User-Agent": UA, ...headers, ...(bytes ? { Range: `bytes=0-${bytes}` } : {}) }, signal: AbortSignal.timeout(timeout) });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, text: buf.toString("utf8"), headers: res.headers };
}
async function show(label, url, n = 600, opts) {
  await sleep(1100);
  try { const r = await get(url, opts); console.log(`\n### ${label}\n${url}\nHTTP ${r.status} ${r.headers.get("content-type")} len=${r.headers.get("content-length") ?? r.buf.length}\n${r.text.slice(0, n)}`); return r; }
  catch (e) { console.log(`\n### ${label}\n${url}\nERROR ${e.message} ${e.cause?.code ?? ""}`); return null; }
}
const strip = (h) => h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const sections = {
  async slf() {
    await show("imis csv head", "https://measurement-data.slf.ch/imis/data/by_station/ZER1.csv", 700, { bytes: 1500 });
    const t = await get("https://measurement-data.slf.ch/imis/data/by_station/ZER1.csv", { bytes: 0 });
    const L = t.text.trim().split("\n"); console.log("bytes", t.buf.length, "lines", L.length, "last", L.at(-1));
    await show("imis page", "https://measurement-data.slf.ch/imis/", 1500);
    await show("imis stations.csv", "https://measurement-data.slf.ch/imis/stations.csv", 500);
    await show("imis data dir", "https://measurement-data.slf.ch/imis/data/", 800);
    const r = await get("https://measurement-data.slf.ch/"); console.log(strip(r.text).match(/VW_[\s\S]{0,900}/)?.[0]);
  },
  async mch() {
    const r = await get("https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/ogd-smn_meta_stations.csv");
    const L = r.buf.toString("latin1").split("\n"); console.log(L[0]);
    const H = L[0].trim().split(";"), i = (k) => H.indexOf(k);
    for (const l of L.slice(1)) { const c = l.split(";"); const n = near(Number(c[i("station_coordinates_wgs84_lat")]), Number(c[i("station_coordinates_wgs84_lon")])); if (n) console.log("  st", c[0], c[1], c[i("station_height_masl")], n); }
    await show("mch doc data structure", "https://opendatadocs.meteoswiss.ch/general/download", 100);
    const g = await get("https://opendatadocs.meteoswiss.ch/general/download"); console.log(strip(g.text).match(/.{0,300}(timestamp|time stamp|reference time)[\s\S]{0,500}/i)?.[0]);
    const s = await get("https://opendatadocs.meteoswiss.ch/a-data-groundbased/a1-automatic-weather-stations"); console.log(strip(s.text).match(/.{0,300}(timestamp|time stamp|UTC)[\s\S]{0,700}/i)?.[0]);
    await show("mch h hist size", "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/gue/ogd-smn_gue_h_historical_2020-2029.csv", 100);
  },
  async geosphere() {
    const r = JSON.parse((await get("https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1h/metadata")).text);
    for (const p of r.parameters) if (/^(ff|dd)/i.test(p.name)) console.log(p.name, p.unit, p.long_name, "|", p.description);
    console.log(JSON.stringify(r.code_lists).slice(0, 1500));
    await show("gs hourly with flags", "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1h?parameters=ff,ffx,dd,ff_flag,ffx_flag&station_ids=14308,17320&start=2025-01-10T00:00&end=2025-01-10T02:00", 2500);
    await show("gs 10min valluga", "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-10min?parameters=ff,ffx,dd&station_ids=14308&start=2025-01-10T00:00&end=2025-01-10T01:00", 1500);
    const h = await show("gs headers", "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1h?parameters=ff&station_ids=14308&start=2025-01-10T00:00&end=2025-01-10T00:00", 100);
    if (h) console.log([...h.headers].map((x) => x.join(": ")).join("\n"));
    const d = await get("https://dataset.api.hub.geosphere.at/v1/docs/getting-started.html"); console.log(strip(d.text).match(/.{0,200}(limit|per second|per hour)[\s\S]{0,900}/i)?.[0]);
    await show("gs ratelimit doc", "https://dataset.api.hub.geosphere.at/v1/docs/user-guide/rate-limiting.html", 100);
    await show("gs request size doc", "https://dataset.api.hub.geosphere.at/v1/docs/user-guide/request-limit.html", 100);
  },
  async france() {
    const j = JSON.parse((await get("https://www.data.gouv.fr/api/1/datasets/donnees-climatologiques-de-base-horaires/")).text);
    for (const x of j.resources) if (/descriptif|champs|\.txt|\.csv$|desc/i.test(x.title + x.url) && !/BASE\/HOR\/H_/.test(x.url)) console.log("  doc", x.title, x.url);
    const doc = j.resources.find((x) => /H_descriptif_champs/i.test(x.url + x.title));
    if (doc) { const d = await get(doc.url); console.log(d.text.split("\n").filter((l) => /FF|DD|FXI|AAAAMMJJHH|ALTI|heure|UTC/i.test(l)).join("\n").slice(0, 4000)); }
  },
  async italy() {
    const c = JSON.parse((await get("https://data.civis.bz.it/api/3/action/package_show?id=misure-meteo-e-idrografiche")).text).result;
    console.log("bz licence", c.license_id, c.license_title, JSON.stringify(c.resources?.map((x) => [x.name, x.license_type, x.license, x.url])).slice(0, 1500));
    const q = JSON.parse((await get("https://www.dati.lombardia.it/api/catalog/v1?q=Dati%20sensori%20meteo&domains=www.dati.lombardia.it&search_context=www.dati.lombardia.it&limit=80")).text);
    for (const r of q.results) if (/Dati sensori meteo( |$)(19|20|da)?|sensori meteo 20\d\d|Stazioni Meteorologiche/i.test(r.resource.name) && !/meteo \d{4,6}$/.test(r.resource.name.replace(/ 20\d\d$/, ""))) console.log("  ds", r.resource.id, "|", r.resource.name, "|", r.metadata?.license, "|", r.resource.data_updated_at?.slice(0, 10), r.resource.description?.slice(0, 140));
    for (const id of ["647i-nhxk", "nf78-nj6b"]) { const m = JSON.parse((await get(`https://www.dati.lombardia.it/api/views/${id}.json`)).text); console.log(id, m.name, m.license?.name, m.licenseId, strip(m.description ?? "").slice(0, 600)); }
    await show("lombardy min max", "https://www.dati.lombardia.it/resource/647i-nhxk.json?$select=min(data),max(data),count(*)&idsensore=11814", 300);
    await show("lombardy types", "https://www.dati.lombardia.it/resource/nf78-nj6b.json?$select=tipologia,unit_dimisura,count(*)&$group=tipologia,unit_dimisura", 2000);
    await show("lombardy op", "https://www.dati.lombardia.it/resource/647i-nhxk.json?idsensore=11814&$limit=6&$order=data%20DESC", 900);
    const a = await get("https://presidi2.regione.vda.it/str_dataview_download"); console.log("aosta text", strip(a.text).slice(0, 2000)); console.log([...a.text.matchAll(/(?:src|href|url)\s*[=:]\s*["']([^"']*(?:str_|api|json)[^"']*)["']/g)].map((m) => m[1]).slice(0, 30));
  },
  async jma() {
    const r = await get("https://www.data.jma.go.jp/risk/obsdl/index.php"); console.log("obsdl", r.status, strip(r.text).slice(0, 2500));
    for (const u of ["https://www.data.jma.go.jp/risk/obsdl/top/help.html", "https://www.data.jma.go.jp/risk/obsdl/top/help3.html", "https://www.data.jma.go.jp/stats/etrn/faq.html"]) { await sleep(1500); try { const h = await get(u); console.log(u, h.status, strip(h.text).match(/[\s\S]{0,200}(自動|プログラム|機械|大量|制限|負荷)[\s\S]{0,300}/g)?.join(" || ").slice(0, 2000)); } catch (e) { console.log(u, e.message); } }
    await show("etrn hourly a1", "https://www.data.jma.go.jp/stats/etrn/view/hourly_a1.php?prec_no=48&block_no=0414&year=2025&month=1&day=10&view=", 100);
  },
  async nordic() {
    await show("metno thredds cat", "https://thredds.met.no/thredds/catalog/met.no/observations/stations/catalog.html", 1500);
    await show("metno das", "https://thredds.met.no/thredds/dodsC/met.no/observations/stations/SN54710.nc.das", 3000);
    await show("metno dds", "https://thredds.met.no/thredds/dodsC/met.no/observations/stations/SN54710.nc.dds", 1500);
    await show("smhi 188850 gust", "https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/21/station/188850/period/corrected-archive/data.csv", 1500);
    await show("smhi 188850 months", "https://opendata-download-metobs.smhi.se/api/version/1.0/parameter/4/station/188850/period/latest-months/data.csv", 900);
    await show("smhi terms sv", "https://www.smhi.se/data/om-smhis-data/fragor-och-svar", 100);
  },
  async ghcnh() {
    const r = await show("ghcnh station list", "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/doc/ghcnh-station-list.txt", 300);
    const ids = [];
    if (r?.status === 200) for (const l of r.text.split("\n")) { const id = l.slice(0, 11).trim(), lat = Number(l.slice(12, 20)), lon = Number(l.slice(21, 30)); if (!id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue; const n = near(lat, lon); if (n) { console.log("  gh", l.slice(0, 80).replace(/\s+/g, " "), n); ids.push([id, n]); } }
    console.log("ghcnh near", ids.length);
    for (const [id] of ids.filter(([, n]) => /portillo|hemsedal|bakuriani|tetnuldi|narvik|trysil|are:|las-lenas|gudauri|goderdzi|chillan|corralco/.test(n)).slice(0, 14)) {
      const u = `https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/access/by-year/2026/psv/GHCNh_${id}_2026.psv`;
      await sleep(700); try { const x = await get(u); const L = x.text.trim().split("\n"); const H = L[0].split("|"), i = (k) => H.indexOf(k); const ws = L.slice(1).filter((l) => l.split("|")[i("wind_speed")]); console.log(id, x.status, x.buf.length, "rows", L.length - 1, "wind", ws.length, ws.at(-1)?.split("|").slice(0, 12).join("|")); if (ws.length) { const c = ws.at(-1).split("|"); console.log(H.map((h, k) => [h, c[k]]).filter(([h]) => /^wind|DATE|Year|Month|Day|Hour/i.test(h)).map((x) => x.join("=")).join(" ")); } else console.log(x.text.slice(0, 300)); } catch (e) { console.log(id, e.message); }
    }
    await show("ghcnh by-station", "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/index.html#hourly/access/by-year/2026/psv/", 100);
  },
};
for (const [name, fn] of Object.entries(sections)) {
  console.log(`\n\n=================== ${name} ===================`);
  try { await fn(); } catch (e) { console.log(`SECTION ${name} failed: ${e.stack}`); }
}
