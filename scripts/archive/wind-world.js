/* ------------------------------------------------------------------ *
 * Wind observations outside North America, for the 51 archiveOnly resorts (2026-12-23). Networks, parsers, station
 * discovery and station choice. The runner (live + history backfill) is wind-world-run.js; the chosen stations are
 * committed in wind-world-stations.json (rebuild with WW_MODE=stations).
 *
 * Rows go into source=wind-obs with the same names as wind-obs.js / wind-backfill.js: wind_speed_mean, wind_gust_max,
 * wind_dir_mean, km/h and degrees FROM, elevation_m of the STATION. Missing is no row, never 0. All times UTC,
 * valid_end = end of the averaging period. period_label says how long the period is, so definitions do not mix:
 * a "30min" mean (SLF), a "1h" mean (MeteoSwiss, GeoSphere) and a "10min" mean are different things.
 *
 *   net     licence / attribution                     key  history   live
 *   mch     MeteoSwiss SwissMetNet, CC BY 4.0         no   yes       yes (10-min file updates)
 *   slf     SLF IMIS, CC BY 4.0 (www.slf.ch)          no   yes       yes (API, last 7 days)
 *   gsa     GeoSphere Austria klima-v2-1h, CC BY 4.0  no   yes       yes
 *   mf      Météo-France base horaire, Licence Ouverte no  yes       yes (files updated daily)
 *   bz      South Tyrol meteo, CC0                    no   yes       yes
 *   lomb    ARPA Lombardia open data, CC0             no   since May 2026 only   yes
 *   jma     JMA AMeDAS page JSON, PDL 1.0 (cite JMA)  no   about 9 days only     yes (no gust)
 *   smhi    SMHI metobs, CC BY 4.0                    no   yes       yes
 *   iem     IEM ASOS/METAR (airports, summits)        no   yes       yes
 *   ghcnh   NOAA GHCN-hourly                          no   yes       no (yearly files, days behind)
 *   frost   MET Norway Frost, CC BY 4.0               FROST_CLIENT_ID  yes  yes
 * ------------------------------------------------------------------ */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { createGunzip, gzipSync } from "node:zlib";
import { UA, coordsOf, sleep } from "./common.js";
import { km } from "./wind-obs.js";
import { RADIUS_KM, deadSensor, parseIemAsos, speedToKmh } from "./wind-backfill.js";

export const PARSER_VERSION = "wind-world-1";
export const PER_RESORT = 12;   // stations kept per resort, best height match first
export const NEAR_KM = 5;       // every station this close is kept as well
export const DUP_KM = 1.5;      // a METAR / GHCNh station this close to a national-network station is the same site: dropped
const root = new URL("../..", import.meta.url).pathname;
const HOUR = 3600e3, DAY = 864e5;
const MAX_KMH = 400;

export const worldResorts = () => JSON.parse(readFileSync(`${root}src/data/resorts.json`, "utf8")).resorts.filter((r) => r.archiveOnly && coordsOf(r));
export const topHeights = () => Object.fromEntries(Object.entries(JSON.parse(readFileSync(`${root}src/data/resort-elevations.json`, "utf8")).resorts).map(([id, e]) => [id, e.top_m ?? null]));

// ---- rows ---------------------------------------------------------------------------------------------------------

const num = (v) => (v === null || v === undefined || String(v).trim() === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const r2 = (x) => Number(x.toFixed(2));
const iso = (t) => new Date(t).toISOString();

/** Collects rows for one station. Out-of-range values are counted in `rejected`, never written. Calm has no direction.
 *  A gust of exactly 0 writes no row (same rule as wind-backfill.js). */
export function collector(st, { fetchedAt, runId, model, fromMs = -Infinity, toMs = Infinity }, rows = [], rejected = []) {
  const base = { source: "wind-obs", kind: "observation", resort_id: null, tier: null, station_id: st.station_id, lat: st.lat ?? null, lon: st.lon ?? null,
    elevation_m: st.elev != null ? Math.round(st.elev) : null, fetched_at: fetchedAt, model, value_text: st.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  const push = (variable, value, unit, t, seconds, label) => rows.push({ ...base, valid_start: iso(t - seconds * 1000), valid_end: iso(t), period_label: label, variable, value, unit });
  const ok = (v, t) => (v >= 0 && v <= MAX_KMH ? true : (rejected.push(`${st.station_id} ${iso(t)} ${v} km/h`), false));
  return {
    rows, rejected,
    /** t = end of the period (ms). speed and gust in `unit`. period: [seconds, label] */
    add(t, { speed = null, gust = null, dir = null, unit = "m/s", period, gustPeriod = period, gustVar = "wind_gust_max" }) {
      if (!Number.isFinite(t)) throw new Error(`bad timestamp at ${st.station_id}`);
      if (t <= fromMs || t > toMs) return;
      const s = speed === null ? null : r2(speedToKmh(speed, unit)), g = gust === null ? null : r2(speedToKmh(gust, unit));
      if (s !== null && ok(s, t)) push("wind_speed_mean", s, "km/h", t, ...period);
      if (g !== null && g > 0 && ok(g, t)) push(gustVar, g, "km/h", t, ...gustPeriod);
      if (dir !== null && dir >= 0 && dir <= 360 && s !== null && s > 0) push("wind_dir_mean", dir === 0 ? 360 : dir, "deg", t, ...period);
    },
  };
}
const P10 = [600, "10min"], P30 = [1800, "30min"], P1H = [3600, "1h"];

// a month of nothing but zeros and no gust is a dead anemometer: the same rule as the North American backfill
export { deadSensor };
/** A station-month in which more than MAX_REJECT of the speed and gust readings are out of range is failed, not loaded. */
export const MAX_REJECT = 0.05;
/** The calendar month (UTC) a period ENDING at `end` belongs to: midnight on the 1st closes the month before. */
export const monthOf = (end) => new Date(Date.parse(end) - 1).toISOString().slice(0, 7);
export function rejectShare(rows, rejected, stationId_, month) {
  const bad = rejected.filter((x) => { const [id, t] = x.split(" "); return id === stationId_ && monthOf(t) === month; }).length;
  const good = rows.filter((r) => r.station_id === stationId_ && /^wind_(speed|gust)/.test(r.variable) && monthOf(r.valid_end) === month).length;
  return bad ? bad / (bad + good) : 0;
}

// ---- parsers (pure; unit-tested in test/wind-world.test.js) ---------------------------------------------------------

/** SLF IMIS by_station CSV (measurement-data.slf.ch): m/s, half hourly, measure_date is UTC. */
export function parseSlfCsv(text, st, ctx) {
  const L = text.split("\n");
  const H = L[0].trim().split(",");
  const [it, is, ig, id] = ["measure_date", "VW_30MIN_MEAN", "VW_30MIN_MAX", "DW_30MIN_MEAN"].map((k) => H.indexOf(k));
  if (it < 0 || is < 0) throw new Error(`SLF CSV header unexpected: ${L[0].slice(0, 160)}`);
  const out = collector(st, { ...ctx, model: "slf-imis" });
  const lo = Number.isFinite(ctx.fromMs) ? iso(ctx.fromMs).slice(0, 10) : "", hi = Number.isFinite(ctx.toMs) ? iso(ctx.toMs + DAY).slice(0, 10) : "9";
  for (let i = 1; i < L.length; i++) {
    const c = L[i].split(",");
    if (!c[it]) continue;
    const day = c[it].slice(0, 10);
    if (day < lo || day > hi) continue;
    out.add(Date.parse(c[it].replace(" ", "T")), { speed: num(c[is]), gust: ig < 0 ? null : num(c[ig]), dir: id < 0 ? null : num(c[id]), period: P30 });
  }
  return out;
}
/** SLF measurement API (live, last 1/3/7 days): same fields as the CSV. */
export function slfApiRows(list, st, ctx) {
  const out = collector(st, { ...ctx, model: "slf-imis" });
  for (const m of list) out.add(Date.parse(m.measure_date), { speed: num(m.VW_30MIN_MEAN), gust: num(m.VW_30MIN_MAX), dir: num(m.DW_30MIN_MEAN), period: P30 });
  return out;
}

const mchTime = (s) => { const m = /^(\d\d)\.(\d\d)\.(\d{4}) (\d\d):(\d\d)$/.exec(s); if (!m) throw new Error(`bad MeteoSwiss timestamp "${s}"`); return Date.UTC(+m[3], m[2] - 1, +m[1], +m[4], +m[5]); };
/** MeteoSwiss hourly CSV. reference_timestamp is UTC and marks the END of the hour (opendatadocs "Time stamps").
 *  fkl010h0 = hourly mean m/s, dkl010h0 = mean direction, fkl010h3 = 3-second gust (the WMO gust, so wind_gust_max),
 *  fkl010h1 = 1-second gust (higher by definition: its own variable, wind_gust_1s). */
export function parseMchCsv(text, st, ctx) {
  const L = text.replace(/\r/g, "").split("\n");
  const H = L[0].split(";");
  const [it, is, id, g3, g1] = ["reference_timestamp", "fkl010h0", "dkl010h0", "fkl010h3", "fkl010h1"].map((k) => H.indexOf(k));
  if (it < 0 || is < 0) throw new Error(`MeteoSwiss CSV header unexpected: ${L[0].slice(0, 160)}`);
  const out = collector(st, { ...ctx, model: "meteoswiss-smn" });
  for (let i = 1; i < L.length; i++) {
    if (!L[i]) continue;
    const c = L[i].split(";"), t = mchTime(c[it]);
    out.add(t, { speed: num(c[is]), gust: g3 < 0 ? null : num(c[g3]), dir: id < 0 ? null : num(c[id]), period: P1H });
    if (g1 >= 0) out.add(t, { gust: num(c[g1]), period: P1H, gustVar: "wind_gust_1s" });
  }
  return out;
}

/** GeoSphere klima-v2-1h GeoJSON: ff (vector hourly mean), ffx (hourly maximum gust), dd; timestamps are UTC and mark the END
 *  of the hour (checked 2026-12-23: the 01:00 hourly gust at station 14308 is the maximum of the 00:10..01:00 ten-minute gusts). */
export function gsaRows(json, stations, ctx) {
  const byId = new Map(stations.map((s) => [String(s.id), s]));
  const rows = [], rejected = [];
  const times = (json.timestamps ?? []).map((t) => Date.parse(t));
  for (const f of json.features ?? []) {
    const st = byId.get(String(f.properties?.station));
    if (!st) throw new Error(`GeoSphere answered for station ${f.properties?.station}, which was not asked for`);
    const p = f.properties.parameters ?? {};
    for (const k of ["ff", "ffx"]) if (p[k] && p[k].unit !== "m/s") throw new Error(`GeoSphere ${k} unit is "${p[k].unit}", expected m/s`);
    const out = collector(st, { ...ctx, model: "geosphere-klima-1h" }, rows, rejected);
    times.forEach((t, i) => out.add(t, { speed: num(p.ff?.data?.[i]), gust: num(p.ffx?.data?.[i]), dir: num(p.dd?.data?.[i]), period: P1H }));
  }
  return { rows, rejected };
}

/** Lines of a gzipped text without holding the whole text (the Météo-France files are hundreds of MB unpacked). */
export async function* gzLines(buf) {
  yield* createInterface({ input: Readable.from(buf).pipe(createGunzip()), crlfDelay: Infinity });
}
/** Météo-France hourly department CSV. AAAAMMJJHH is UTC; FF = 10-minute mean at that hour (m/s), DD its direction,
 *  FXI = strongest instantaneous gust in the hour (m/s). Quality code 2 = "doubtful": dropped. */
export async function parseMfCsv(lines, stations, ctx, keep = null) {
  const rows = [], rejected = [];
  const sinks = new Map(stations.map((s) => [String(s.id), collector(s, { ...ctx, model: "meteofrance-hor" }, rows, rejected)]));
  let H = null, ix = null;
  for await (const line of lines) {
    if (!H) {
      H = line.split(";");
      ix = Object.fromEntries(["NUM_POSTE", "AAAAMMJJHH", "FF", "QFF", "DD", "QDD", "FXI", "QFXI"].map((k) => [k, H.indexOf(k)]));
      if (ix.NUM_POSTE < 0 || ix.AAAAMMJJHH < 0 || ix.FF < 0) throw new Error(`Météo-France header unexpected: ${line.slice(0, 160)}`);
      keep?.push(line);
      continue;
    }
    const sink = sinks.get(line.slice(0, line.indexOf(";")).trim());
    if (!sink) continue;
    const c = line.split(";"), d = c[ix.AAAAMMJJHH];
    const t = Date.UTC(+d.slice(0, 4), d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(8, 10));
    if (keep && (t <= (ctx.fromMs ?? -Infinity) || t > (ctx.toMs ?? Infinity))) continue;
    keep?.push(line);
    const v = (k, q) => (ix[k] < 0 || c[ix[q]]?.trim() === "2" ? null : num(c[ix[k]]));
    sink.add(t, { speed: v("FF", "QFF"), gust: v("FXI", "QFXI"), dir: v("DD", "QDD"), period: P10, gustPeriod: P1H });
  }
  return { rows, rejected };
}

const BZ_OFF = { CET: 1, CEST: 2 };
export function bzTime(s) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(CEST|CET)$/.exec(String(s));
  if (!m) throw new Error(`bad South Tyrol timestamp "${s}"`);
  return Date.parse(`${m[1]}Z`) - BZ_OFF[m[2]] * HOUR;
}
/** South Tyrol timeseries: one list per sensor (WG mean m/s, WG.BOE gust m/s, WR degrees), ten minutes. */
export function bzRows({ WG = [], "WG.BOE": BOE = [], WR = [] }, st, ctx) {
  const at = new Map();
  for (const [k, list] of [["speed", WG], ["gust", BOE], ["dir", WR]]) for (const x of list) {
    const t = bzTime(x.DATE);
    (at.get(t) ?? at.set(t, {}).get(t))[k] = num(x.VALUE);
  }
  const out = collector(st, { ...ctx, model: "bz-meteo" });
  for (const [t, v] of [...at].sort((a, b) => a[0] - b[0])) out.add(t, { ...v, period: P10 });
  return out;
}

/** Lombardy open data: `data` is "ora solare" (UTC+1 all year) and marks the END of the period; idoperatore 1 = mean,
 *  3 = maximum. valore -9999 = no value; stato "NA" (not validated) is dropped. */
export function lombRows(list, st, ctx) {
  const at = new Map();
  for (const x of list) {
    const v = num(x.valore);
    if (v === null || v <= -9999 || x.stato === "NA") continue;
    const key = String(x.idsensore) === String(st.speedSensor) ? (x.idoperatore === "3" ? "gust" : x.idoperatore === "1" ? "speed" : null) : String(x.idsensore) === String(st.dirSensor) && x.idoperatore === "1" ? "dir" : null;
    if (!key) continue;
    const t = Date.parse(`${x.data.slice(0, 19)}Z`) - HOUR;
    (at.get(t) ?? at.set(t, {}).get(t))[key] = v;
  }
  const out = collector(st, { ...ctx, model: "arpa-lombardia" });
  for (const [t, v] of [...at].sort((a, b) => a[0] - b[0])) out.add(t, { ...v, period: P10 });
  return out;
}

/** JMA codes wind direction 1..16 clockwise from NNE (16 = N); 0 = calm. */
export const jmaDir = (code) => (code >= 1 && code <= 16 ? code * 22.5 : null);
/** One AMeDAS map snapshot: ten-minute mean (m/s) and 16-point direction. Only quality flag 0. No gust in this file. */
export function jmaRows(map, stations, at, ctx) {
  const rows = [], rejected = [];
  const val = (v) => (Array.isArray(v) && v[1] === 0 ? num(v[0]) : null);
  for (const st of stations) {
    const o = map[st.id];
    if (!o) continue;
    collector(st, { ...ctx, model: "jma-amedas" }, rows, rejected).add(at, { speed: val(o.wind), dir: jmaDir(val(o.windDirection)), period: P10 });
  }
  return { rows, rejected };
}

/** SMHI CSV (one parameter per file): data lines "yyyy-mm-dd;hh:mm:ss;value;quality" (UTC). Returns Map(ms -> value).
 *  Quality G (checked) and Y (suspect or unchecked real-time) are SMHI's two codes; both are kept. */
export function parseSmhiCsv(text) {
  const out = new Map();
  let started = false;
  for (const line of text.split("\n")) {
    if (!started) { started = line.startsWith("Datum;Tid"); continue; }
    const [d, t, v] = line.split(";");
    if (!/^\d{4}-\d\d-\d\d$/.test(d)) continue;
    const x = num(v);
    if (x !== null) out.set(Date.parse(`${d}T${t}Z`), x);
  }
  if (!started) throw new Error(`SMHI CSV has no "Datum;Tid" header: ${text.slice(0, 120)}`);
  return out;
}
/** speed = parameter 4 (10-minute mean sampled hourly), dir = 3, gust = 21 (hourly maximum). */
export function smhiRows({ speed, dir, gust }, st, ctx) {
  const out = collector(st, { ...ctx, model: "smhi-metobs" });
  const times = [...new Set([...speed.keys(), ...gust.keys()])].sort((a, b) => a - b);
  for (const t of times) out.add(t, { speed: speed.get(t) ?? null, dir: dir.get(t) ?? null, gust: gust.get(t) ?? null, period: P10, gustPeriod: P1H });
  return out;
}

/** GHCN-hourly station-year PSV: DATE is UTC, wind_speed and wind_gust in m/s, wind_direction in degrees (999 = variable).
 *  ISD-style quality codes 2, 3 (suspect, erroneous) and 6, 7 (the same from the data source) are dropped. */
export function parseGhcnh(text, st, ctx) {
  const L = text.split("\n");
  const H = L[0].trim().split("|");
  const ix = Object.fromEntries(["DATE", "wind_speed", "wind_gust", "wind_direction", "wind_speed_Quality_Code", "wind_gust_Quality_Code", "wind_direction_Quality_Code", "wind_speed_Report_Type"].map((k) => [k, H.indexOf(k)]));
  if (ix.DATE < 0 || ix.wind_speed < 0) throw new Error(`GHCNh header unexpected: ${L[0].slice(0, 160)}`);
  const out = collector(st, { ...ctx, model: "noaa-ghcnh" });
  const BAD = new Set(["2", "3", "6", "7"]);
  const seen = new Set();
  for (let i = 1; i < L.length; i++) {
    const c = L[i].split("|");
    if (!c[ix.DATE]) continue;
    const v = (k) => (BAD.has(c[ix[`${k}_Quality_Code`]]) ? null : num(c[ix[k]]));
    const speed = v("wind_speed"), gust = v("wind_gust");
    let dir = v("wind_direction");
    if (speed === null && gust === null) continue;
    const t = Date.parse(`${c[ix.DATE].trim()}Z`);
    if (seen.has(t)) continue;   // two report types at one time: the first is kept, never both
    seen.add(t);
    if (dir !== null && dir > 360) dir = null;
    out.add(t, { speed, gust, dir, period: P10 });
  }
  return out;
}

/** MET Norway Frost observations/v0 JSON. */
export function frostRows(json, st, ctx) {
  const out = collector(st, { ...ctx, model: "metno-frost" });
  for (const d of json.data ?? []) {
    const v = {};
    for (const o of d.observations ?? []) {
      const key = o.elementId === "wind_speed" ? "speed" : o.elementId === "wind_from_direction" ? "dir" : /^max\(wind_speed_of_gust/.test(o.elementId) ? "gust" : null;
      if (!key || v[key] !== undefined) continue;
      if (key !== "dir" && o.unit !== "m/s") throw new Error(`Frost unit "${o.unit}" at ${st.id}, expected m/s`);
      v[key] = num(o.value);
    }
    out.add(Date.parse(d.referenceTime), { ...v, period: P10, gustPeriod: P1H });
  }
  return out;
}

const JMA_WINDS = "北 北北東 北東 東北東 東 東南東 南東 南南東 南 南南西 南西 西南西 西 西北西 北西 北北西".split(" ");
/** JMA download-page CSV (decoded from Shift_JIS), hourly wind. Five header lines; each station has its own block of columns,
 *  found from the label rows: value 風速(m/s), its quality, 風向, its quality. Times are JST. The hourly value is the ten-minute
 *  mean at that hour. Quality 8 (complete) and 5 (at least 80 %) are kept; anything else is dropped. There is no hourly gust. */
export function parseJmaCsv(text, stations, ctx) {
  const L = text.replace(/\r/g, "").split("\n");
  const h = L.findIndex((l) => l.startsWith("年月日時"));
  if (h < 1) throw new Error(`JMA CSV has no 年月日時 header: ${text.slice(0, 200)}`);
  const names = L[h - 1].split(","), labels = L[h].split(","), subs = L[h + 1].split(","), infos = L[h + 2].split(",");
  const cols = [];
  for (let i = 1; i < labels.length; i++) {
    if (labels[i] !== "風速(m/s)" || subs[i] || infos[i]) continue;
    const c = { name: names[i], speed: i, speedQ: null, dir: null, dirQ: null };
    for (let j = i + 1; j < labels.length && names[j] === names[i] && !(labels[j] === "風速(m/s)" && !subs[j] && !infos[j]); j++) {
      if (subs[j] === "風向" && !infos[j]) c.dir = j;
      else if (infos[j] === "品質情報") { if (subs[j] === "風向") c.dirQ = j; else c.speedQ = j; }
    }
    if (c.speedQ === null) throw new Error("JMA CSV: a wind column has no quality column");
    cols.push(c);
  }
  if (cols.length !== stations.length) throw new Error(`JMA CSV has ${cols.length} station blocks, ${stations.length} stations were asked for`);
  const rows = [], rejected = [];
  cols.forEach((c, k) => {
    const st = stations[k];   // blocks come in the order asked; the name check makes sure of it
    if (st.jaName && c.name !== st.jaName) throw new Error(`JMA CSV block ${k + 1} is ${c.name}, expected ${st.jaName}`);
    const out = collector(st, { ...ctx, model: "jma-obsdl" }, rows, rejected);
    for (let i = h + 3; i < L.length; i++) {
      const v = L[i].split(",");
      const m = /^(\d{4})\/(\d+)\/(\d+) (\d+):/.exec(v[0]);
      if (!m) continue;
      const good = (q) => q !== null && (v[q] === "8" || v[q] === "5");
      if (!good(c.speedQ)) continue;
      const d = c.dir !== null && good(c.dirQ) ? JMA_WINDS.indexOf(v[c.dir]) : -1;
      out.add(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4]) - 9 * HOUR, { speed: num(v[c.speed]), dir: d < 0 ? null : d === 0 ? 360 : d * 22.5, period: P10 });
    }
  });
  return { rows, rejected };
}

// ---- station choice -----------------------------------------------------------------------------------------------

/** Priority when two networks list the same site: the first wins. Only networks WITH history suppress a METAR/GHCNh twin. */
export const PRIORITY = ["mch", "slf", "gsa", "mf", "bz", "smhi", "frost", "lomb", "jma", "iem", "ghcnh"];
const SUPPRESSES = new Set(["mch", "slf", "gsa", "mf", "bz", "smhi", "jma", "iem"]);
/** JMA has no gust, so it drops only NOAA's copy of its own stations, never an airport's METARs (which have gusts). */
const suppresses = (keeper, net) => SUPPRESSES.has(keeper) && !(keeper === "jma" && net === "iem");

/** Listed heights known to be wrong: the height is treated as unknown (ranked last, elevation_m empty).
 *  UGMS Mestia is listed at 2700 m by IEM and GHCNh; the ground at its coordinates is about 1480 m (2026-12-23). */
export const ELEV_UNKNOWN = new Set(["iem:UGMS", "ghcnh:GGI0000UGMS"]);
/** GeoSphere lists many sites under two ids. All 31 same-position pairs near a resort were compared hour by hour (2026-12-23,
 *  Jan 2022 and Nov 2026): speed identical wherever both ids had data. dropped id -> kept id (the five-digit one, except
 *  where that one holds less: 126, 146, 171). */
export const GSA_SAME_SITE = {
  ...Object.fromEntries(["28:17002", "38:14513", "47:15105", "50:14403", "66:17301", "82:15321", "83:12302", "85:12311", "113:12323", "118:12203", "119:14302", "121:17102", "129:9211", "133:11106", "136:14631",
    "138:14521", "142:9016", "172:11203", "173:11301", "174:11311", "176:12215", "178:12351", "181:14103", "184:17315", "195:12231", "210:14622", "214:9019", "220:16906"].map((p) => p.split(":"))),
  14604: "126", 11403: "146", 11114: "171",
};
/** candidates: [{net, id, name, lat, lon, elev}] -> the chosen ones, each with resorts: [[resortId, km, station minus top m]].
 *  Per resort: within RADIUS_KM, ranked by |station height - resort top| (unknown height last), then distance; the best
 *  PER_RESORT plus everything within NEAR_KM. */
export function selectStations(candidates, resorts, tops, { perResort = PER_RESORT, nearKm = NEAR_KM, radiusKm = RADIUS_KM } = {}) {
  const ids = new Set(candidates.filter((s) => s.net === "gsa").map((s) => s.id));
  const sorted = candidates.filter((s) => !(s.net === "gsa" && ids.has(GSA_SAME_SITE[s.id]))).map((s) => (ELEV_UNKNOWN.has(`${s.net}:${s.id}`) ? { ...s, elev: null } : s)).filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon)).sort((a, b) => PRIORITY.indexOf(a.net) - PRIORITY.indexOf(b.net));
  const unique = [];
  for (const s of sorted) {
    if (s.net === "iem" || s.net === "ghcnh") {
      const twin = unique.find((u) => u.net !== s.net && suppresses(u.net, s.net) && km([u.lat, u.lon], [s.lat, s.lon]) <= DUP_KM);
      if (twin) {
        // the dropped twin is a second, independent listing of the same site: keep what it says about the position
        twin.check ??= { by: `${s.net}:${s.id}`, km: Number(km([twin.lat, twin.lon], [s.lat, s.lon]).toFixed(2)), dElev: s.elev != null && twin.elev != null ? Math.round(s.elev - twin.elev) : null };
        continue;
      }
    }
    unique.push({ ...s });
  }
  const chosen = new Map();
  for (const r of resorts) {
    const c = coordsOf(r), top = tops[r.id];
    const near = unique.map((s) => ({ s, d: km(c, [s.lat, s.lon]), dz: s.elev != null && top != null ? Math.round(s.elev - top) : null }))
      .filter((x) => x.d <= radiusKm)
      .sort((a, b) => (a.dz === null ? 1e9 : Math.abs(a.dz)) - (b.dz === null ? 1e9 : Math.abs(b.dz)) || a.d - b.d);
    near.forEach((x, i) => {
      if (i >= perResort && x.d > nearKm) return;
      const key = `${x.s.net}:${x.s.id}`;
      const e = chosen.get(key) ?? { ...x.s, resorts: [] };
      e.resorts.push([r.id, Number(x.d.toFixed(1)), x.dz]);
      chosen.set(key, e);
    });
  }
  return [...chosen.values()].sort((a, b) => PRIORITY.indexOf(a.net) - PRIORITY.indexOf(b.net) || String(a.id).localeCompare(String(b.id)));
}
/** Archive station id. SLF keeps the "imis:" prefix the live slf rows already use. */
export const stationId = (s) => `${{ slf: "imis", ghcnh: "ghcnh" }[s.net] ?? s.net}:${s.id}`;
export const stationKey = (s) => `${s.net}-${String(s.id).replace(/[^A-Za-z0-9_.-]/g, "_")}`;
export const listHash = (list) => createHash("sha1").update(JSON.stringify(list.map((s) => [s.net, s.id, s.resorts]))).digest("hex").slice(0, 10);

// ---- HTTP ---------------------------------------------------------------------------------------------------------

export class Refused extends Error {}
/** Polite GET: a minimum gap per host, visible retries with backoff, Retry-After honoured. 401/403 throws Refused and is
 *  never retried. `okMissing` statuses return null (the source's way of saying "no data"). Returns a Buffer.
 *  cache: kept on disk for this run, so a file needed for several winters is downloaded once.
 *  Each downloaded body is also saved, gzipped as received, under ctx.rawDir (the archive's raw copy). */
export function makeHttp({ cacheDir = null, rawDir = null, log = console.error, fetchImpl = fetch, sleepFn = sleep, tries = 4 } = {}) {
  const last = new Map(), mem = new Map(), stats = { requests: 0, retries: 0, bytes: 0 };
  async function get(url, { headers = {}, gapMs = 500, okMissing = [404], cache = false, timeoutMs = 180000, saveRawCopy = true, form = null } = {}) {
    const name = createHash("sha1").update(form ? `${url}\n${new URLSearchParams(form)}` : url).digest("hex").slice(0, 16);
    const cached = cache && cacheDir ? join(cacheDir, name) : null;
    if (mem.has(name)) return mem.get(name);
    if (cached && existsSync(cached)) return readFileSync(cached);
    const host = new URL(url).host;
    let err = "";
    for (let i = 1; i <= tries; i++) {
      const wait = (last.get(host) ?? 0) + gapMs - Date.now();
      if (wait > 0) await sleepFn(wait);
      last.set(host, Date.now());
      stats.requests++;
      let retryAfter = 0;
      try {
        const res = await fetchImpl(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(timeoutMs), ...(form ? { method: "POST", body: new URLSearchParams(form) } : {}) });
        if (res.status === 401 || res.status === 403) throw new Refused(`${url} -> HTTP ${res.status}: access refused, not retried`);
        if (okMissing.includes(res.status)) { if (cache) mem.set(name, null); return null; }
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          stats.bytes += buf.length;
          if (rawDir && saveRawCopy) {
            mkdirSync(rawDir, { recursive: true });
            const slug = url.replace(/^https?:\/\//, "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(-110);
            const gz = buf[0] === 0x1f && buf[1] === 0x8b ? buf : gzipSync(buf);
            writeFileSync(join(rawDir, `${slug}-${name}.gz`), gz);
          }
          if (cached) { mkdirSync(cacheDir, { recursive: true }); writeFileSync(`${cached}.part`, buf); renameSync(`${cached}.part`, cached); }
          return buf;
        }
        err = `HTTP ${res.status}`;
        retryAfter = Number(res.headers.get("retry-after") ?? res.headers.get("ratelimit-reset")) || 0;
        if (res.status < 500 && res.status !== 429 && res.status !== 408) break;
      } catch (e) {
        if (e instanceof Refused) throw e;
        err = `${e.message}${e.cause?.code ? ` (${e.cause.code})` : ""}`;
      }
      if (i === tries) break;
      const pause = Math.max(retryAfter * 1000, 5000 * 2 ** (i - 1));
      stats.retries++;
      log(`  . retry ${i}/${tries - 1} in ${Math.round(pause / 1000)} s: ${url.slice(0, 140)} -> ${err}`);
      await sleepFn(pause);
    }
    throw new Error(`${url.slice(0, 200)} -> ${err}`);
  }
  const text = async (url, o = {}) => { const b = await get(url, o); return b === null ? null : new TextDecoder(o.encoding === "latin1" ? "windows-1252" : o.encoding ?? "utf-8").decode(b); };
  const json = async (url, o = {}) => { const t = await text(url, o); return t === null ? null : JSON.parse(t); };
  /** A raw copy made from selected lines of a large download. */
  function keep(label, lines) {
    if (!rawDir || lines.length < 2) return;
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, `${label.replace(/[^A-Za-z0-9._-]+/g, "_")}-${createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 8)}.csv.gz`), gzipSync(lines.join("\n")));
  }
  return { get, text, json, keep, stats };
}

// ---- networks -----------------------------------------------------------------------------------------------------

const MCH = "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn";
const SLF_API = "https://measurement-api.slf.ch/public/api";
const SLF_FILES = "https://measurement-data.slf.ch/imis";
const GSA = "https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1h";
const MF_API = "https://www.data.gouv.fr/api/1/datasets/donnees-climatologiques-de-base-horaires/";
const MF_DEPTS = ["04", "05", "06", "38", "73", "74"];
const BZ = "https://geoservices.buergernetz.bz.it/services/meteo/v1";
const LOMB = "https://www.dati.lombardia.it/resource";
const JMA = "https://www.jma.go.jp/bosai/amedas";
const OBSDL = "https://www.data.jma.go.jp/risk/obsdl";
/** The download page's prefecture numbers (Hokkaido 11-24, the rest 31-57). */
const JMA_PREFS = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 31, 32, 33, 34, 35, 36, 40, 41, 42, 43, 44, 45, 46, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57];
const SMHI = "https://opendata-download-metobs.smhi.se/api/version/1.0/parameter";
const IEM = "https://mesonet.agron.iastate.edu";
const GHCNH = "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly";
const FROST = "https://frost.met.no";
const COUNTRIES = ["CH", "AT", "FR", "IT", "JP", "NO", "SE", "CL", "AR", "GE"];
export const HISTORY_FROM = Date.parse("2020-10-01T00:00:00Z");

/** One whole-Japan file per hour, on the hour. JMA keeps about nine days of them. */
async function jmaRecent(group, ctx) {
  const rows = [], rejected = [];
  const first = Math.floor(Math.max(ctx.fromMs, ctx.now - 9 * DAY) / HOUR) * HOUR + HOUR, lastAt = Math.min(ctx.toMs, ctx.now - 40 * 60e3);
  let asked = 0, got = 0;
  for (let at = first; at <= lastAt; at += HOUR) {
    const j = new Date(at + 9 * HOUR).toISOString();
    asked++;
    const map = await ctx.http.json(`${JMA}/data/map/${j.slice(0, 10).replace(/-/g, "")}${j.slice(11, 13)}0000.json`, { gapMs: 500 });
    if (map === null) continue;
    got++;
    const o = jmaRows(map, group, at, ctx);
    for (const r of o.rows) rows.push(r);
    rejected.push(...o.rejected);
  }
  // the oldest hours of a nine-day request may already be gone; more than a day missing is a fault
  if (got < asked - 24 || (asked && !got)) throw new Error(`JMA: only ${got} of ${asked} hourly snapshots were there`);
  return { rows, rejected };
}

const nearAny = (resorts, lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && resorts.some((r) => km(coordsOf(r), [lat, lon]) <= RADIUS_KM);
const csvRows = (text, sep) => { const L = text.replace(/\r/g, "").split("\n").filter(Boolean); const H = L[0].split(sep); return L.slice(1).map((l) => Object.fromEntries(l.split(sep).map((v, i) => [H[i], v]))); };
const ymd = (t) => iso(t).slice(0, 10);
const yearsOf = (fromMs, toMs) => { const out = []; for (let y = new Date(fromMs).getUTCFullYear(); y <= new Date(toMs).getUTCFullYear(); y++) out.push(y); return out; };
const one = (s) => [s];
const each = (list) => list.map(one);

async function mfResources(http) {
  const j = await http.json(MF_API, { saveRawCopy: false, cache: true });
  const out = [];
  for (const x of j.resources ?? []) {
    const m = /BASE\/HOR\/H_(\d\d)_(?:previous|latest)-(\d{4})-(\d{4})\.csv\.gz$/.exec(x.url ?? "");
    if (m && MF_DEPTS.includes(m[1])) out.push({ dept: m[1], y0: Number(m[2]), y1: Number(m[3]), url: x.url, modified: x.last_modified });
  }
  if (!out.length) throw new Error("Météo-France: no hourly department files listed on data.gouv.fr (names changed?)");
  return out;
}

export const NETWORKS = {
  mch: {
    history: true, live: true, groups: each,
    async discover({ http, resorts }) {
      const meta = csvRows(await http.text(`${MCH}/ogd-smn_meta_stations.csv`, { encoding: "latin1" }), ";");
      const out = [];
      for (const s of meta) {
        const lat = num(s.station_coordinates_wgs84_lat), lon = num(s.station_coordinates_wgs84_lon);
        if (!nearAny(resorts, lat, lon)) continue;
        const code = s.station_abbr.toLowerCase();
        const t = await http.text(`${MCH}/${code}/ogd-smn_${code}_h_recent.csv`, { encoding: "latin1", saveRawCopy: false });
        if (t === null) continue;
        const L = t.split("\n"), i = L[0].trim().split(";").indexOf("fkl010h0");
        if (i < 0 || !L.slice(1).some((l) => l.split(";")[i]?.trim())) continue;   // no anemometer
        out.push({ net: "mch", id: code, name: s.station_name, lat, lon, elev: num(s.station_height_masl) });
      }
      return out;
    },
    async fetch([st], ctx) {
      const code = st.id, url = (kind) => `${MCH}/${code}/ogd-smn_${code}_h_${kind}.csv`;
      const jan1 = Date.UTC(new Date(ctx.now).getUTCFullYear(), 0, 1);
      const files = [];
      if (ctx.fromMs < jan1) files.push(url("historical_2020-2029"));
      if (ctx.toMs > jan1 && ctx.fromMs < ctx.now - 36 * HOUR) files.push(url("recent"));
      if (ctx.toMs > ctx.now - 48 * HOUR) files.push(url("now"));
      const rows = [], rejected = [], seen = new Set();
      for (const f of files) {
        const t = await ctx.http.text(f, { encoding: "latin1", cache: true, gapMs: 300 });
        if (t === null) throw new Error(`MeteoSwiss file is missing: ${f}`);
        const o = parseMchCsv(t, st, ctx);
        for (const r of o.rows) { const k = `${r.variable}|${r.valid_end}`; if (!seen.has(k)) { seen.add(k); rows.push(r); } }
        rejected.push(...o.rejected);
      }
      return { rows, rejected };
    },
  },
  slf: {
    history: true, live: true, groups: each,
    async discover({ http, resorts }) {
      return csvRows(await http.text(`${SLF_FILES}/stations.csv`), ",")
        .filter((s) => ["WIND", "SNOW_FLAT"].includes(s.station_type) && s.active === "True" && nearAny(resorts, Number(s.lat), Number(s.lon)))
        .map((s) => ({ net: "slf", id: s.station_code, name: `${s.label} (${s.station_type})`, lat: Number(s.lat), lon: Number(s.lon), elev: num(s.elevation) }));
    },
    /** Some snow-field stations have no anemometer: a chosen station is kept only if the last week has wind. */
    async verify(s, { http }) {
      const t = await http.text(`${SLF_API}/imis/station/${s.id}/measurements?period_in_days=7`, { saveRawCopy: false, gapMs: 1000 });
      return t !== null && JSON.parse(t).some((m) => num(m.VW_30MIN_MEAN) !== null);
    },
    async fetch([st], ctx) {
      if (ctx.fromMs >= ctx.now - 6.5 * DAY) {
        const days = ctx.fromMs >= ctx.now - 0.9 * DAY ? 1 : ctx.fromMs >= ctx.now - 2.9 * DAY ? 3 : 7;
        const t = await ctx.http.text(`${SLF_API}/imis/station/${st.id}/measurements?period_in_days=${days}`, { okMissing: [404] });
        return t === null ? { rows: [], rejected: [] } : slfApiRows(JSON.parse(t), st, ctx);
      }
      const t = await ctx.http.text(`${SLF_FILES}/data/by_station/${st.id}.csv`, { cache: true, gapMs: 1000 });
      if (t === null) throw new Error(`SLF has no history file for ${st.id}`);
      return parseSlfCsv(t, st, ctx);
    },
  },
  gsa: {
    history: true, live: true,
    groups: (list) => Array.from({ length: Math.ceil(list.length / 10) }, (_, i) => list.slice(i * 10, i * 10 + 10)),
    async discover({ http, resorts }) {
      const meta = await http.json(`${GSA}/metadata`);
      const near = (meta.stations ?? []).filter((s) => s.is_active && nearAny(resorts, Number(s.lat), Number(s.lon)));
      const windy = new Set();
      // many climate stations have no anemometer: ask for one past week and keep those that answer with wind
      for (let i = 0; i < near.length; i += 20) {
        const j = await http.json(`${GSA}?parameters=ff&station_ids=${near.slice(i, i + 20).map((s) => s.id).join(",")}&start=2026-01-10T00:00&end=2026-01-17T00:00`, { gapMs: 2000 });
        for (const f of j.features ?? []) if (f.properties.parameters.ff?.data?.some((v) => v !== null)) windy.add(String(f.properties.station));
      }
      return near.filter((s) => windy.has(String(s.id))).map((s) => ({ net: "gsa", id: String(s.id), name: s.name, lat: Number(s.lat), lon: Number(s.lon), elev: num(s.altitude) }));
    },
    async fetch(group, ctx) {
      // 240 requests an hour and 5 a second are the published limits
      const t = (ms) => iso(ms).slice(0, 16);
      const j = await ctx.http.json(`${GSA}?parameters=ff,ffx,dd&station_ids=${group.map((s) => s.id).join(",")}&start=${t(ctx.fromMs)}&end=${t(ctx.toMs)}`, { gapMs: 2000 });
      return gsaRows(j, group, ctx);
    },
  },
  mf: {
    history: true, live: true,
    /** The files change once a day: a live run with the same stamp as the last one has nothing to fetch. */
    async stamp(group, ctx) {
      const dept = String(group[0].id).slice(0, 2), year = new Date(ctx.now).getUTCFullYear();
      return (await mfResources(ctx.http)).filter((r) => r.dept === dept && r.y1 >= year).map((r) => r.modified).join(",");
    },
    groups: (list) => Object.values(Object.groupBy(list, (s) => String(s.id).slice(0, 2))),
    async discover({ http, resorts }) {
      const out = [];
      for (const r of (await mfResources(http)).filter((x) => x.y1 >= new Date().getUTCFullYear())) {
        const buf = await http.get(r.url, { cache: true, saveRawCopy: false });
        const st = new Map();
        let H = null, iff = -1;
        for await (const line of gzLines(buf)) {
          const c = line.split(";");
          if (!H) { H = c; iff = H.indexOf("FF"); continue; }
          const e = st.get(c[0]) ?? st.set(c[0], { net: "mf", id: c[0].trim(), name: c[1], lat: Number(c[2]), lon: Number(c[3]), elev: num(c[4]), n: 0 }).get(c[0]);
          if (c[iff]?.trim()) e.n++;
        }
        for (const { n, ...s } of st.values()) // manual observer posts report wind once or twice a day: only stations that report it through the day
          if (n >= 2000 && nearAny(resorts, s.lat, s.lon)) out.push(s);
      }
      return out;
    },
    async fetch(group, ctx) {
      const dept = String(group[0].id).slice(0, 2);
      const files = (await mfResources(ctx.http)).filter((r) => r.dept === dept && r.y1 >= new Date(ctx.fromMs).getUTCFullYear() && r.y0 <= new Date(ctx.toMs).getUTCFullYear());
      if (!files.length) throw new Error(`Météo-France: no file for department ${dept} covering ${ymd(ctx.fromMs)}..${ymd(ctx.toMs)}`);
      const rows = [], rejected = [];
      for (const f of files) {
        // the files are tens of MB and mostly other stations: the raw copy is the header and our stations' lines, as received
        const lines = gzLines(await ctx.http.get(f.url, { cache: true, gapMs: 2000, saveRawCopy: false }));
        const kept = [];
        const o = await parseMfCsv(lines, group, ctx, kept);
        ctx.http.keep(`mf-${f.dept}-${f.y0}-${f.y1}-${ymd(ctx.fromMs)}`, kept);
        for (const r of o.rows) rows.push(r);
        rejected.push(...o.rejected);
      }
      return { rows, rejected };
    },
  },
  bz: {
    history: true, live: true, groups: each,
    async discover({ http, resorts }) {
      const j = await http.json(`${BZ}/stations?coord_sys=EPSG:4326`);
      const out = [];
      for (const f of j.features ?? []) {
        const [lon, lat] = f.geometry.coordinates, p = f.properties;
        // river gauges (PG) and town gauges (GW) carry no useful wind; asked only for stations that list a wind sensor
        if (!nearAny(resorts, lat, lon) || /(PG|GW|SE)$/.test(p.SCODE)) continue;
        const sensors = await http.json(`${BZ}/sensors?station_code=${p.SCODE}`, { gapMs: 1000, saveRawCopy: false });
        const wind = (sensors ?? []).filter((s) => ["WG", "WG.BOE", "WR"].includes(s.TYPE));
        for (const s of wind) if (s.TYPE !== "WR" && s.UNIT.trim() !== "m/s") throw new Error(`South Tyrol ${p.SCODE} ${s.TYPE} unit is "${s.UNIT}", expected m/s`);
        if (wind.some((s) => s.TYPE === "WG")) out.push({ net: "bz", id: p.SCODE, name: p.NAME_D, lat, lon, elev: num(p.ALT), sensors: wind.map((s) => s.TYPE) });
      }
      return out;
    },
    async fetch([st], ctx) {
      const d = (ms) => ymd(ms).replace(/-/g, "");
      const lists = {};
      for (const code of st.sensors) lists[code] = await ctx.http.json(`${BZ}/timeseries?station_code=${st.id}&sensor_code=${code}&date_from=${d(ctx.fromMs - DAY)}&date_to=${d(ctx.toMs + DAY)}`, { gapMs: 1000, okMissing: [] });
      return bzRows(lists, st, ctx);
    },
  },
  lomb: {
    history: true, live: true, groups: each, historyFrom: Date.parse("2026-06-01T00:00:00Z"),
    async discover({ http, resorts }) {
      const list = await http.json(`${LOMB}/nf78-nj6b.json?$limit=5000&$where=${encodeURIComponent("storico='N' AND (tipologia='Velocità Vento' OR tipologia='Direzione Vento')")}`);
      const st = new Map();
      for (const s of list) {
        const lat = Number(s.lat), lon = Number(s.lng);
        if (!nearAny(resorts, lat, lon)) continue;
        const e = st.get(s.idstazione) ?? st.set(s.idstazione, { net: "lomb", id: s.idstazione, name: s.nomestazione, lat, lon, elev: num(s.quota) }).get(s.idstazione);
        if (s.tipologia === "Velocità Vento") { if (s.unit_dimisura !== "m/s") throw new Error(`Lombardy unit ${s.unit_dimisura}`); e.speedSensor = s.idsensore; } else e.dirSensor = s.idsensore;
      }
      return [...st.values()].filter((s) => s.speedSensor);
    },
    async fetch([st], ctx) {
      const local = (ms) => iso(ms + HOUR).slice(0, 19);
      const ids = [st.speedSensor, st.dirSensor].filter(Boolean).map((x) => `'${x}'`).join(",");
      const all = [];
      for (let off = 0; ; off += 50000) {
        const page = await ctx.http.json(`${LOMB}/647i-nhxk.json?$where=${encodeURIComponent(`idsensore in(${ids}) AND data > '${local(ctx.fromMs)}' AND data <= '${local(ctx.toMs)}'`)}&$order=data,idsensore,idoperatore&$limit=50000&$offset=${off}`, { gapMs: 1000 });
        all.push(...page);
        if (page.length < 50000) break;
      }
      return lombRows(all, st, ctx);
    },
  },
  jma: {
    history: true, live: true, retentionH: 9 * 24, firstH: 9 * 24,
    // live: one file holds all of Japan. History: a few stations per request keeps each download small and resumable.
    groups: (list, mode) => (mode === "live" ? [list] : Array.from({ length: Math.ceil(list.length / 4) }, (_, i) => list.slice(i * 4, i * 4 + 4))),
    async discover({ http, resorts, log }) {
      const table = await http.json(`${JMA}/const/amedastable.json`);
      const t = new Date(Date.now() - 2 * HOUR + 9 * HOUR).toISOString();
      const map = await http.json(`${JMA}/data/map/${t.slice(0, 10).replace(/-/g, "")}${t.slice(11, 13)}0000.json`);
      const deg = (v) => v[0] + v[1] / 60;
      const near = Object.entries(table).filter(([id, s]) => map[id]?.wind && nearAny(resorts, deg(s.lat), deg(s.lon)))
        .map(([id, s]) => ({ net: "jma", id, name: s.enName, jaName: s.kjName, lat: Number(deg(s.lat).toFixed(4)), lon: Number(deg(s.lon).toFixed(4)), elev: num(s.alt) }));
      // the download page has its own station codes ("a0393"): read its station maps and match by position
      const codes = [];
      for (const pd of JMA_PREFS) {
        const page = await http.text(`${OBSDL}/top/station`, { form: { pd: String(pd) }, gapMs: 2000, saveRawCopy: false });
        for (const m of JSON.parse(page).markers ?? []) {
          const p = /北緯：(\d+)度([\d.]+)分\n東経：(\d+)度([\d.]+)分/.exec(m.title ?? "");
          if (p && !m.ended) codes.push({ stid: m.stid, jaName: m.stname, lat: +p[1] + +p[2] / 60, lon: +p[3] + +p[4] / 60 });
        }
      }
      for (const s of near) {
        const hit = codes.map((c) => ({ c, d: km([s.lat, s.lon], [c.lat, c.lon]) })).sort((a, b) => a.d - b.d)[0];
        if (hit && hit.d <= 1 && hit.c.jaName === s.jaName) s.stid = hit.c.stid;
        else log(`  note: jma ${s.id} ${s.name} has no matching download-page code: live only`);
      }
      return near;
    },
    async fetch(group, ctx) {
      if (ctx.fromMs >= ctx.now - 9 * DAY) return jmaRecent(group, ctx);
      const coded = group.filter((s) => s.stid);
      const rows = [], rejected = [];
      // a station with no download-page code must not be marked done with nothing
      if (coded.length !== group.length) throw new Error(`JMA: no download-page code for ${group.filter((s) => !s.stid).map((s) => s.id).join(",")}: history not available`);
      // dates on the page are Japanese days; ask a day either side and let the window trim
      for (let a = ctx.fromMs; a < ctx.toMs; a += 122 * DAY) {
        const b = Math.min(a + 122 * DAY, ctx.toMs);
        const first = new Date(a), last = new Date(Math.min(b + 9 * HOUR, ctx.now + 9 * HOUR - DAY));
        if (last < first) continue;
        const ymdList = [first.getUTCFullYear(), last.getUTCFullYear(), first.getUTCMonth() + 1, last.getUTCMonth() + 1, first.getUTCDate(), last.getUTCDate()].map(String);
        const form = { stationNumList: JSON.stringify(coded.map((s) => s.stid)), aggrgPeriod: "9", elementNumList: '[["301",""]]', interAnnualType: "1", ymdList: JSON.stringify(ymdList), option: "[]", downloadFlag: "true",
          rmkFlag: "1", disconnectFlag: "1", youbiFlag: "0", fukenFlag: "0", kijiFlag: "0", csvFlag: "1", jikantaiFlag: "0", jikantaiList: "[]", ymdLiteral: "1" };
        const text = await ctx.http.text(`${OBSDL}/show/table`, { form, gapMs: 3000, encoding: "shift_jis" });
        const o = parseJmaCsv(text, coded, { ...ctx, fromMs: a, toMs: b });
        for (const r of o.rows) rows.push(r);
        rejected.push(...o.rejected);
      }
      return { rows, rejected };
    },
  },
  smhi: {
    history: true, live: true, groups: each,
    async discover({ http, resorts }) {
      const out = [];
      for (const p of [4, 21]) {
        const j = await http.json(`${SMHI}/${p}.json`);
        for (const s of j.station) if (nearAny(resorts, s.latitude, s.longitude) && s.to > HISTORY_FROM) {
          const e = out.find((x) => x.id === s.key);
          if (e) e.gust = e.gust || p === 21; else out.push({ net: "smhi", id: s.key, name: s.name, lat: s.latitude, lon: s.longitude, elev: s.height, gust: p === 21 });
        }
      }
      return out;
    },
    async fetch([st], ctx) {
      const got = {};
      for (const [name, p] of [["speed", 4], ["dir", 3], ["gust", 21]]) {
        got[name] = new Map();
        if (name === "gust" && !st.gust) continue;
        const periods = ctx.fromMs >= ctx.now - 20 * HOUR ? ["latest-day"] : ctx.fromMs >= ctx.now - 90 * DAY ? ["latest-months"] : ["corrected-archive", "latest-months"];
        for (const period of periods) {
          const url = `${SMHI}/${p}/station/${st.id}/period/${period}/${period === "latest-day" ? "data.json" : "data.csv"}`;
          const t = await ctx.http.text(url, { cache: true, gapMs: 500 });
          if (t === null) continue;
          const m = period === "latest-day" ? new Map((JSON.parse(t).value ?? []).filter((v) => num(v.value) !== null).map((v) => [v.date, num(v.value)])) : parseSmhiCsv(t);
          for (const [k, v] of m) if (!got[name].has(k)) got[name].set(k, v);   // the corrected archive wins over real time
        }
      }
      return smhiRows(got, st, ctx);
    },
  },
  iem: {
    history: true, live: true, groups: each,
    async discover({ http, resorts }) {
      const out = [];
      for (const cc of COUNTRIES) {
        const j = await http.json(`${IEM}/geojson/network/${cc}__ASOS.geojson`, { gapMs: 1000, timeoutMs: 60000 });
        for (const f of j.features) {
          const [lon, lat] = f.geometry.coordinates;
          if (f.properties.online && nearAny(resorts, lat, lon)) out.push({ net: "iem", id: f.properties.sid, name: f.properties.sname, lat, lon, elev: num(f.properties.elevation) });
        }
      }
      return out;
    },
    async fetch([st], ctx) {
      const a = new Date(ctx.fromMs), b = new Date(ctx.toMs + DAY);
      const q = new URLSearchParams({ station: st.id, year1: a.getUTCFullYear(), month1: a.getUTCMonth() + 1, day1: a.getUTCDate(), year2: b.getUTCFullYear(), month2: b.getUTCMonth() + 1, day2: b.getUTCDate(), tz: "Etc/UTC", format: "onlycomma", latlon: "no", missing: "M", trace: "T", direct: "no" });
      for (const d of ["sknt", "gust", "drct"]) q.append("data", d);
      for (const t of ["3", "4"]) q.append("report_type", t);
      // IEM answered 429 to requests 1.5 s apart (2026-12-23)
      const text = await ctx.http.text(`${IEM}/cgi-bin/request/asos.py?${q}`, { gapMs: 5000, timeoutMs: 60000 });
      const r = parseIemAsos(text, st, { fetchedAt: ctx.fetchedAt, runId: ctx.runId, fromMs: ctx.fromMs + 1, toMs: ctx.toMs + 1 });
      // the shared parser keys on "iem:<id>" and labels rows with the wind-backfill parser version
      return { rows: r.rows.map((x) => ({ ...x, parser_version: PARSER_VERSION })), rejected: r.rejected };
    },
  },
  ghcnh: {
    history: true, live: false, groups: each, settleDays: 60,   // the yearly files fill in late
    async discover({ http, resorts }) {
      const near = new Map();
      for (const l of (await http.text(`${GHCNH}/doc/ghcnh-station-list.txt`)).split("\n")) {
        const id = l.slice(0, 11).trim(), lat = Number(l.slice(12, 20)), lon = Number(l.slice(21, 30)), elev = num(l.slice(31, 37));
        if (id && nearAny(resorts, lat, lon)) near.set(id, { net: "ghcnh", id, name: l.slice(41, 71).trim(), lat, lon, elev: elev === null || elev <= -999 ? null : elev });
      }
      const years = new Map();
      for (const l of (await http.text(`${GHCNH}/doc/ghcnh-inventory.txt`, { saveRawCopy: false })).split("\n")) {
        const c = l.trim().split(/\s+/);
        if (!near.has(c[0]) || Number(c[1]) < 2021) continue;
        const n = c.slice(2).reduce((a, b) => a + (Number(b) || 0), 0);
        if (n >= 500) (years.get(c[0]) ?? years.set(c[0], []).get(c[0])).push(Number(c[1]));
      }
      return [...years].map(([id, ys]) => ({ ...near.get(id), years: ys }));
    },
    /** The inventory counts observations, not wind: a chosen station is kept only if a recent file really has wind (runStations). */
    async verify(s, { http }) {
      const y = Math.max(...s.years.filter((x) => x < new Date().getUTCFullYear()), Math.min(...s.years));
      const t = await http.text(`${GHCNH}/access/by-year/${y}/psv/GHCNh_${s.id}_${y}.psv`, { gapMs: 300, saveRawCopy: false, timeoutMs: 420000 });
      if (t === null) return false;
      const rows = parseGhcnh(t, { ...s, station_id: `ghcnh:${s.id}` }, { fetchedAt: iso(Date.now()), runId: "discover" }).rows;
      return rows.filter((r) => r.variable === "wind_speed_mean").length >= 500;
    },
    async fetch([st], ctx) {
      const rows = [], rejected = [];
      for (const y of yearsOf(ctx.fromMs, ctx.toMs)) {
        const t = await ctx.http.text(`${GHCNH}/access/by-year/${y}/psv/GHCNh_${st.id}_${y}.psv`, { cache: true, gapMs: 300 });
        if (t === null) continue;
        const o = parseGhcnh(t, st, ctx);
        for (const r of o.rows) rows.push(r);
        rejected.push(...o.rejected);
      }
      return { rows, rejected };
    },
  },
  frost: {
    history: true, live: true, groups: each, key: "FROST_CLIENT_ID",
    async discover({ http, resorts }) {
      const j = await http.json(`${FROST}/sources/v0.jsonld?types=SensorSystem&country=NO&elements=wind_speed`, { headers: frostAuth() });
      return (j.data ?? []).filter((s) => s.geometry && nearAny(resorts, s.geometry.coordinates[1], s.geometry.coordinates[0]))
        .map((s) => ({ net: "frost", id: s.id, name: s.name, lat: s.geometry.coordinates[1], lon: s.geometry.coordinates[0], elev: num(s.masl) }));
    },
    async fetch([st], ctx) {
      const rows = [], rejected = [];
      for (let a = ctx.fromMs; a < ctx.toMs; a += 31 * DAY) {
        const b = Math.min(a + 31 * DAY, ctx.toMs);
        const q = new URLSearchParams({ sources: `${st.id}:0`, referencetime: `${iso(a)}/${iso(b)}`, elements: "wind_speed,wind_from_direction,max(wind_speed_of_gust PT1H)" });
        // 412 and 404 are Frost's answers for "no data for this query"
        const t = await ctx.http.text(`${FROST}/observations/v0.jsonld?${q}`, { headers: frostAuth(), gapMs: 1100, okMissing: [404, 412] });
        if (t === null) continue;
        const o = frostRows(JSON.parse(t), st, ctx);
        for (const r of o.rows) rows.push(r);
        rejected.push(...o.rejected);
      }
      return { rows, rejected };
    },
  },
};
function frostAuth() {
  const id = process.env.FROST_CLIENT_ID;
  if (!id) throw new Error("frost needs FROST_CLIENT_ID (a GitHub secret)");
  return { Authorization: `Basic ${Buffer.from(`${id}:`).toString("base64")}` };
}

/** The committed station list, with archive ids added. */
export function loadStations(path = `${root}scripts/archive/wind-world-stations.json`) {
  const j = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(j.stations) || !j.stations.length) throw new Error(`${path} has no stations`);
  return j.stations.map((s) => ({ ...s, station_id: stationId(s) }));
}
