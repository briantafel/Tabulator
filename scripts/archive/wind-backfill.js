#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * Wind W2 backfill: public HISTORICAL wind observations into the archive as source=wind-obs, so the wind
 * veto model can be scored this season (claude/wind-model-plan-2026-11-23.md, W2).
 *
 *   node scripts/archive/wind-backfill.js <workDir>          (env: WB_SOURCE, WB_START, WB_END, WB_DRY, WB_STATION, WB_REFETCH_MONTHS)
 *   WB_SOURCE=report node scripts/archive/wind-backfill.js <workDir>   (reads the done markers, prints the table)
 *
 * Sources (WB_SOURCE):
 *   iem-asos     Iowa Environmental Mesonet ASOS/AWOS METARs for the K-stations of src/data/wind-stations.json
 *                (its "history_only" list: stations near no resort, loaded only when WB_STATION names them)
 *   iem-hads     IEM HADS (RAWS and other data-collection platforms) for the other stations of that file
 *   iem-rwis     IEM RWIS (state highway weather stations) for the stations of that file that are road stations
 *   eccc-hourly  ECCC climate-hourly, climate stations within 40 km of each Canadian app resort
 *   eccc-daily   ECCC climate-daily SPEED_MAX_GUST (own rows, period_label "daily", never mixed with hourly)
 *   snotel       NRCS AWDB hourly wind (WSPDV, WSPDX, WDIRV), stations within 40 km of US app resorts
 *
 * HELD FOR THE WIND TESTS: the stations of HELD_FOR_WIND_TEST (the past-winter test's pool, held-out and excluded ones, and
 * the new summits of wind-live-season, scripts/wind/live-prereg.json) are refused, dry or real, because this script prints
 * readings and counts and the tests' rules forbid looking. Naming one in WB_STATION stops the run; an unfiltered run leaves
 * them out and says so; the report leaves them out. All stay held until wind-live-season has its final verdicts.
 * The live collector (wind-obs.js) is not affected.
 *
 * Rows are the same shape and names as the live wind-obs (wind-obs.js): wind_speed_mean, wind_gust_max, wind_dir_mean,
 * km/h and degrees (FROM), elevation_m of the STATION. Missing is no row, never 0. A blank METAR gust is not calm:
 * no gust row. Units are converted explicitly and an unknown unit is a loud error.
 *
 * RESUMABLE. The unit of record is one station for one UTC month. Each finished station-month gets a marker
 * backfill/done/wind-<source>-<yyyy-mm>-<station>.json in the bucket; a rerun skips those and retries the rest. A month
 * that has not ended (plus SETTLE_DAYS), or was only partly asked for, is uploaded WITHOUT a marker. One request covers
 * up to spanMonths pending months of a station. Rows go up in batches (at least every 10 minutes), one parquet per month
 * and batch: archive/source=wind-obs/month=<yyyy-mm>/<runId>-b<n>.parquet, runId = wind-hist-<source>-<yyyy-mm>-<github run>-<attempt>.
 * The run id ends <github run>-<attempt>. A real run takes whole finished months only; a dry run takes the range as asked.
 * A failed station-month is printed, left without a marker, and the run ends red; the others stay uploaded.
 * WB_DRY=1 fetches and parses and writes the parquet locally but uploads and marks nothing.
 * ------------------------------------------------------------------ */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UA, coordsOf, rowSink, saveRaw, sleep } from "./common.js";

export const PARSER_VERSION = "wind-backfill-1";
export const RADIUS_KM = 40;
const root = new URL("../..", import.meta.url).pathname;

// held until wind-live-season has its final verdicts: the past-winter test's stations (scripts/wind/prereg.json,
// station_pool), then the new summits of wind-live-season (live-prereg.json, groups.new_summits)
export const HELD_FOR_WIND_TEST = ["KCPW", "KCCU", "K0CO", "KC99", "KMYP", "KC07", "KLXV", "CO057", "CO070", "CAPC2", "HTDC2",
  "HDP", "SB2", "UTPW3", "UTPWD", "JHS", "GTFM", "SIBSV", "SUMAM", "SCTAM", "MTH03", "STORM"];
/** Whether a name stands for a held station: the id or, for a K id, its IEM code (without the K), with or without a prefix. */
export function heldForTest(name) {
  const s = String(name ?? "").trim().toUpperCase().split(":").pop();
  return HELD_FOR_WIND_TEST.some((id) => s === id || (id.startsWith("K") && s === id.slice(1)));
}
const HELD_NOTE = `held for the wind tests until wind-live-season has its final verdicts: ${HELD_FOR_WIND_TEST.join(", ")}`;

// ---- pure helpers (unit-tested in test/wind-backfill.test.js) --------------------------------------------------

export const KMH_PER = { "km/h": 1, kph: 1, kmh: 1, "m/s": 3.6, mps: 3.6, kt: 1.852, kts: 1.852, knot: 1.852, knots: 1.852, mph: 1.609344, "mi/h": 1.609344 };
/** Speed to km/h from a named unit. An unknown unit is an error, never a guess. */
export function speedToKmh(v, unit) {
  const f = KMH_PER[String(unit ?? "").toLowerCase().replace(/\s/g, "")];
  if (f === undefined) throw new Error(`unknown wind unit "${unit}"`);
  return v * f;
}
const r2 = (x) => Number(x.toFixed(2));
const MAX_KMH = 400;

/** [{month:"2024-01", from:"2024-01-01", to:"2024-02-01"}], `to` exclusive, clipped to the inclusive start..end days. */
export function monthWindows(start, end) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) throw new Error(`bad date range ${start}..${end}`);
  const out = [];
  const stop = new Date(Date.parse(`${end}T00:00:00Z`) + 864e5);
  for (let d = new Date(`${start.slice(0, 7)}-01T00:00:00Z`); d < stop; d.setUTCMonth(d.getUTCMonth() + 1)) {
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    const from = new Date(Math.max(d.getTime(), Date.parse(`${start}T00:00:00Z`)));
    const to = new Date(Math.min(next.getTime(), stop.getTime()));
    out.push({ month: d.toISOString().slice(0, 7), from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) });
  }
  return out;
}
/** Oct-Sep winter label: 2023-10 .. 2024-09 is "2023-24". */
export const winterOf = (month) => { const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)), s = m >= 10 ? y : y - 1; return `${s}-${String((s + 1) % 100).padStart(2, "0")}`; };

const num = (v) => (v === null || v === undefined || v === "" || v === "M" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const utc = (s) => { // "2025-01-10 07:00:00" or "2025-01-10T07:00:00Z" as UTC
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(" ", "T") : `${String(s).trim().replace(" ", "T")}Z`);
  if (Number.isNaN(t)) throw new Error(`bad timestamp "${s}"`);
  return t;
};

/** Row builder shared by every source. Out-of-range values are rejected (counted by the caller), never written. */
function makeRow(base, variable, value, unit, tStart, tEnd, period) {
  return { source: "wind-obs", kind: "observation", resort_id: null, tier: null, ...base, valid_start: new Date(tStart).toISOString(), valid_end: new Date(tEnd).toISOString(), period_label: period, variable, value, unit };
}
/** Pushes the speed, gust and direction rows of one reading. Calm has no direction; a missing value is no row. */
function pushReading(rows, rej, base, t, { speedKmh, gustKmh, dir }, period = "obs", tStart = t, gustPeriod = period) {
  const ok = (v) => (v > MAX_KMH || v < 0 ? (rej.push(`${base.station_id} ${new Date(t).toISOString()} ${v}`), false) : true);
  if (speedKmh != null && ok(speedKmh)) rows.push(makeRow(base, "wind_speed_mean", r2(speedKmh), "km/h", tStart, t, period));
  if (gustKmh != null && gustKmh > 0 && ok(gustKmh)) rows.push(makeRow(base, "wind_gust_max", r2(gustKmh), "km/h", gustPeriod === "1h" ? t - 3600e3 : tStart, t, gustPeriod));
  if (dir != null && dir >= 1 && dir <= 360 && speedKmh != null && speedKmh > 0) rows.push(makeRow(base, "wind_dir_mean", dir, "deg", tStart, t, period));
}

const splitCsv = (text) => text.replace(/\r/g, "").split("\n").filter((l) => l.trim());

/** IEM asos.py `format=onlycomma` with data=sknt,gust,drct (knots, knots, degrees). "M" = missing. A METAR with no gust group has
 *  gust "M": that is NOT calm and writes no gust row. station is {id, lat, lon, elev, name}; window clips to [fromMs, toMs). */
export function parseIemAsos(text, station, { fetchedAt, runId, fromMs = -Infinity, toMs = Infinity }) {
  const L = splitCsv(text);
  const H = (L.shift() ?? "").split(",");
  const ix = Object.fromEntries(["station", "valid", "sknt", "gust", "drct"].map((k) => [k, H.indexOf(k)]));
  if (Object.values(ix).some((i) => i < 0)) throw new Error(`IEM asos header unexpected: ${H.join(",").slice(0, 120)} / ${L[0] ?? ""}`.slice(0, 300));
  const base = { station_id: `iem:${station.id}`, lat: station.lat ?? null, lon: station.lon ?? null, elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, model: "iem-asos", value_text: station.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  const rows = [], rej = [];
  let n = 0;
  for (const line of L) {
    const c = line.split(",");
    const t = utc(c[ix.valid]);
    if (t < fromMs || t >= toMs) continue;
    n++;
    const sk = num(c[ix.sknt]), g = num(c[ix.gust]), d = num(c[ix.drct]);
    pushReading(rows, rej, base, t, {
      speedKmh: sk == null ? null : speedToKmh(sk, "kt"), gustKmh: g == null ? null : speedToKmh(g, "kt"), dir: d,
    });
  }
  return { rows, rejected: rej, records: n };
}

/** IEM rwis.py (road weather stations), vars=sknt,gust,drct: station,obtime,drct,sknt,gust in any order, knots and degrees as
 *  the column names say. Empty or "None" = missing. A road sensor is near the ground: its wind is stored as published. */
export function parseIemRwis(text, station, { fetchedAt, runId, fromMs = -Infinity, toMs = Infinity }) {
  const L = splitCsv(text);
  if (/^sorry, ?no results found/i.test(L[0] ?? "")) return { rows: [], rejected: [], records: 0, empty: true };
  const H = (L.shift() ?? "").split(",").map((h) => h.trim());
  const ix = Object.fromEntries(["station", "obtime", "sknt", "gust", "drct"].map((k) => [k, H.indexOf(k)]));
  if (Object.values(ix).some((i) => i < 0)) throw new Error(`IEM rwis header unexpected: ${H.join(",").slice(0, 200)}`);
  const base = { station_id: `rwis:${station.id}`, lat: station.lat ?? null, lon: station.lon ?? null, elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, model: "iem-rwis", value_text: station.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  const val = (v) => (v === "None" ? null : num(v));
  const rows = [], rej = [];
  let n = 0;
  for (const line of L) {
    const c = line.split(",");
    const t = utc(c[ix.obtime].replace(/(\.\d+)?\+00(:00)?$/, ""));
    if (t < fromMs || t >= toMs) continue;
    n++;
    const sk = val(c[ix.sknt]), g = val(c[ix.gust]);
    pushReading(rows, rej, base, t, { speedKmh: sk == null ? null : speedToKmh(sk, "kt"), gustKmh: g == null ? null : speedToKmh(g, "kt"), dir: val(c[ix.drct]) });
  }
  return { rows, rejected: rej, records: n };
}

/** IEM hads.py `what=txt&delim=comma`: station,valid,<SHEF columns>. US* = wind speed, UD* = direction, UG* = gust, UP* = peak wind.
 *  Returns the RAW readings (speed in the DCP's own unit, to be converted once the unit has been checked). Where a prefix has
 *  several columns the one with the most values wins. Values <= -999 are SHEF "missing". */
export function parseHadsRaw(text) {
  const L = splitCsv(text);
  if (!L.length) return { records: [], cols: {} };
  // hads.py answers HTTP 200 with a text body for both "nothing in the database" and real errors. Only the first is an empty answer.
  if (/^error, no results found/i.test(L[0])) return { records: [], cols: {}, empty: true };
  if (/^(error|oops|can not)/i.test(L[0])) throw new Error(`IEM hads error body: ${L[0].slice(0, 160)}`);
  const H = L.shift().split(",");
  const iv = H.findIndex((h) => /valid/i.test(h));
  if (iv < 0) throw new Error(`IEM hads header unexpected: ${H.join(",").slice(0, 160)}`);
  const body = L.map((l) => l.split(","));
  const pick = (pre) => {
    const idx = H.map((h, i) => (h.startsWith(pre) ? i : -1)).filter((i) => i >= 0);
    let best = -1, bn = 0;
    for (const i of idx) { const k = body.filter((c) => num(c[i]) !== null && num(c[i]) > -999).length; if (k > bn) { best = i; bn = k; } }
    return best;
  };
  const col = { speed: pick("US"), dir: pick("UD"), gust: pick("UG"), peak: pick("UP") };
  const val = (c, i) => { if (i < 0) return null; const v = num(c[i]); return v === null || v <= -999 ? null : v; };
  const records = body.map((c) => ({ t: utc(c[iv]), speed: val(c, col.speed), dir: val(c, col.dir), gust: val(c, col.gust), peak: val(c, col.peak) }));
  return { records, cols: Object.fromEntries(Object.entries(col).map(([k, i]) => [k, i < 0 ? null : H[i]])) };
}
/** Raw HADS readings to rows. The gust is UG when the platform sends one, else UP (peak wind): a platform peak, not a 3-second gust. */
export function hadsRows(records, station, { unit, fetchedAt, runId, fromMs = -Infinity, toMs = Infinity, peakPeriod = "obs" }) {
  const base = { station_id: `hads:${station.id}`, lat: station.lat ?? null, lon: station.lon ?? null, elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, model: "iem-hads", value_text: station.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  const rows = [], rej = [];
  for (const r of records) {
    if (r.t < fromMs || r.t >= toMs) continue;
    if (r.speed == null && r.gust == null && r.peak == null) continue; // a transmission with no wind in it
    const gu = r.gust ?? r.peak;
    pushReading(rows, rej, base, r.t, { speedKmh: r.speed == null ? null : speedToKmh(r.speed, unit), gustKmh: gu == null ? null : speedToKmh(gu, unit), dir: r.dir }, "obs", r.t, r.gust == null ? peakPeriod : "obs");
  }
  return { rows, rejected: rej, records: records.length };
}
/** Which unit the HADS speeds are in, from paired readings (NWS km/h over raw HADS). The ratio must sit near exactly one known unit. */
export function detectUnit(ratios) {
  if (ratios.length < 15) throw new Error(`HADS unit check inconclusive: only ${ratios.length} paired readings (need 15)`);
  const s = [...ratios].sort((a, b) => a - b), med = s[Math.floor(s.length / 2)];
  const cand = [["mph", 1.609344], ["kt", 1.852], ["m/s", 3.6], ["km/h", 1]];
  const hit = cand.filter(([, f]) => Math.abs(med / f - 1) <= 0.05);
  if (hit.length !== 1) throw new Error(`HADS unit check failed: median NWS(km/h)/HADS ratio ${med.toFixed(3)} matches ${hit.length ? "several" : "no known"} unit(s)`);
  return { unit: hit[0][0], median: med };
}

/** ECCC climate-hourly feature -> rows. WIND_SPEED is km/h; WIND_DIRECTION is in tens of degrees (0 = calm, 36 = north). */
export function eccchourlyRows(f, station, { fetchedAt, runId }) {
  const p = f.properties ?? {};
  const t = utc(p.UTC_DATE ?? "");
  const base = { station_id: `eccc:${station.id}`, lat: station.lat, lon: station.lon, elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, model: "eccc-climate-hourly", value_text: station.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  const sp = num(p.WIND_SPEED), d10 = num(p.WIND_DIRECTION);
  if (d10 !== null && (d10 < 0 || d10 > 36)) throw new Error(`ECCC WIND_DIRECTION ${d10} at ${station.id} is not in tens of degrees (0-36)`);
  const rows = [], rej = [];
  pushReading(rows, rej, base, t, { speedKmh: sp, gustKmh: null, dir: d10 === null || d10 === 0 ? null : d10 * 10 });
  return { rows, rejected: rej, t };
}
const TZ_STD = { PST: -8, MST: -7, CST: -6, EST: -5, AST: -4, NST: -3.5 };
/** ECCC climate-daily feature -> a wind_gust_max row for the local-standard-time day. ECCC publishes the daily max gust only when it is
 *  at least ~30 km/h: below that the value is empty (no row) or flagged "<" (an upper bound, not a measurement: no row). */
export function ecccDailyRows(f, station, { fetchedAt, runId }) {
  const p = f.properties ?? {};
  const off = TZ_STD[String(station.tz ?? "").toUpperCase()];
  if (off === undefined) throw new Error(`ECCC station ${station.id} has unknown time zone "${station.tz}"`);
  const day = String(p.LOCAL_DATE ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`ECCC daily row without LOCAL_DATE at ${station.id}`);
  const v = num(p.SPEED_MAX_GUST), flag = String(p.SPEED_MAX_GUST_FLAG ?? "");
  if (v === null || flag.includes("<") || flag === "M") return { rows: [], rejected: [] };
  if (v <= 0 || v > MAX_KMH) return { rows: [], rejected: [`${station.id} ${day} ${v}`] };
  const start = Date.parse(`${day}T00:00:00Z`) - off * 3600e3;
  const base = { station_id: `eccc:${station.id}`, lat: station.lat, lon: station.lon, elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, model: "eccc-climate-daily", value_text: station.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  return { rows: [makeRow(base, "wind_gust_max", r2(v), "km/h", start, start + 864e5, "daily")], rejected: [] };
}

/** AWDB hourly /data response -> rows. Units come from the response (storedUnitCode) and are converted explicitly. Hours are station
 *  local standard time (dataTimeZone). The speed is checked: the max (WSPDX) can never be below the mean (WSPDV) in the same hour. */
export function snotelWindRows(json, station, { fetchedAt, runId, fromMs = -Infinity, toMs = Infinity }) {
  const base = { station_id: `snotel:${station.id}`, lat: station.lat, lon: station.lon, elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, model: "snotel", value_text: station.name ?? null, run_id: runId, parser_version: PARSER_VERSION };
  const byT = new Map(), units = {};
  for (const st of json ?? []) for (const el of st.data ?? []) {
    const code = el.stationElement?.elementCode, unit = el.stationElement?.storedUnitCode ?? el.stationElement?.unitCode;
    if (!["WSPDV", "WSPDX", "WDIRV"].includes(code)) continue;
    units[code] = unit;
    for (const v of el.values ?? []) {
      const [d, tm = "00:00"] = String(v.date).trim().split(/[ T]/);
      const t = Date.parse(`${d}T${tm.slice(0, 5)}:00Z`) - station.tzOffset * 3600e3;
      if (Number.isNaN(t)) throw new Error(`bad AWDB date "${v.date}" at ${station.id}`);
      if (t < fromMs || t >= toMs || num(v.value) === null) continue;
      (byT.get(t) ?? byT.set(t, {}).get(t))[code] = Number(v.value);
    }
  }
  if (units.WDIRV && !/^deg/i.test(units.WDIRV)) throw new Error(`unknown wind direction unit "${units.WDIRV}" at ${station.id}`);
  const rows = [], rej = [];
  const checks = {};   // per month of the reading: what badSnotelMonth judges
  for (const [t, o] of [...byT].sort((a, b) => a[0] - b[0])) {
    const sp = o.WSPDV == null ? null : speedToKmh(o.WSPDV, units.WSPDV), gu = o.WSPDX == null ? null : speedToKmh(o.WSPDX, units.WSPDX);
    const c = (checks[new Date(t).toISOString().slice(0, 7)] ??= { read: 0, rejected: 0, pairs: 0, inverted: 0 });
    c.read += (sp != null) + (gu != null);
    if (sp != null && gu != null) { c.pairs++; if (gu + 0.01 < sp) c.inverted++; }
    const before = rej.length;
    pushReading(rows, rej, base, t, { speedKmh: sp, gustKmh: gu, dir: o.WDIRV ?? null });
    c.rejected += rej.length - before;
  }
  return { rows, rejected: rej, units, checks };
}

/** AWDB request for one month. AWDB dates are station local time and the month filter is UTC, so ask a day wider on each
 *  side; without it the first 7-8 UTC hours of every month are fetched by neither month. */
export function snotelQuery(id, win) {
  const day = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  return { stationTriplets: id, elements: "WSPDV,WSPDX,WDIRV", duration: "HOURLY", beginDate: `${day(win.from, -1)} 00:00`, endDate: `${day(win.to, 0)} 23:00` };
}

/** Chunk statistics for the marker and the run summary. */
export function statsOf(rows) {
  const by = {}, sh = new Set(), gh = new Set();
  for (const r of rows) {
    by[r.variable] = (by[r.variable] ?? 0) + 1;
    const h = Math.floor(Date.parse(r.valid_end) / 3600e3);
    if (r.variable === "wind_speed_mean") sh.add(h);
    if (r.variable === "wind_gust_max") gh.add(h);
  }
  return { rows: rows.length, by_var: by, speed_hours: sh.size, gust_hours: gh.size };
}

/** Per source, station and winter table from marker objects. */
export function summaryTable(markers) {
  const agg = new Map();
  for (const m of markers) {
    const k = `${m.source}|${m.station_id}|${winterOf(m.month)}`;
    const a = agg.get(k) ?? { source: m.source, station_id: m.station_id, elev: m.elev ?? null, winter: winterOf(m.month), rows: 0, speed: 0, gust: 0, dir: 0, speed_hours: 0, gust_hours: 0, months: 0 };
    a.rows += m.rows; a.speed += m.by_var?.wind_speed_mean ?? 0; a.gust += m.by_var?.wind_gust_max ?? 0; a.dir += m.by_var?.wind_dir_mean ?? 0;
    a.speed_hours += m.speed_hours ?? 0; a.gust_hours += m.gust_hours ?? 0; a.months++;
    agg.set(k, a);
  }
  const lines = ["| source | station | elev m | winter | months | rows | speed | gust | dir | gust share of speed hours |", "|---|---|---:|---|---:|---:|---:|---:|---:|---:|"];
  for (const a of [...agg.values()].sort((x, y) => (x.source + x.station_id + x.winter).localeCompare(y.source + y.station_id + y.winter))) {
    const share = a.source === "eccc-climate-daily" ? "daily" : a.speed_hours ? `${((100 * a.gust_hours) / a.speed_hours).toFixed(1)}%` : "-";
    lines.push(`| ${a.source} | ${a.station_id} | ${a.elev ?? "?"} | ${a.winter} | ${a.months} | ${a.rows} | ${a.speed} | ${a.gust} | ${a.dir} | ${share} |`);
  }
  const tot = {};
  for (const a of agg.values()) { const t = (tot[a.source] ??= { rows: 0, stations: new Set() }); t.rows += a.rows; t.stations.add(a.station_id); }
  lines.push("", ...Object.entries(tot).map(([s, t]) => `- ${s}: ${t.rows} rows, ${t.stations.size} stations`));
  return lines.join("\n");
}

/** A month is finished for good only when the whole calendar month was asked for and it ended SETTLE_DAYS or more ago
 *  (stations report late). Anything else is uploaded but gets no done marker, so a later run takes it again. */
export const SETTLE_DAYS = 5;
export function isCompleteMonth(win, nowMs = Date.now()) {
  const [y, m] = win.month.split("-").map(Number), next = Date.UTC(y, m, 1);
  return win.from === `${win.month}-01` && Date.parse(`${win.to}T00:00:00Z`) === next && next + SETTLE_DAYS * 864e5 <= nowMs;
}
/** Does this marker settle its station-month? Markers written before 2026-12-23 have no from/to: one written before its month
 *  had ended is a partial month, and a HADS one with no rows may be an error body read as "no data". Both are taken again. */
export function markerCounts(m, source) {
  if (m.to) return true;
  const [y, mo] = String(m.month ?? "").split("-").map(Number);
  if (y && Date.parse(m.at) < Date.UTC(y, mo, 1)) return false;
  return !(source === "iem-hads" && m.rows === 0);
}
/** Consecutive month windows -> the fewest requests: [{from, to, month, windows}]; a gap (already done) starts a new span. */
export function spansOf(windows) {
  const out = [];
  for (const w of windows) {
    const last = out.at(-1);
    if (last && last.to === w.from) { last.to = w.to; last.windows.push(w); }
    else out.push({ from: w.from, to: w.to, month: w.month, windows: [w] });
  }
  return out;
}
/** The month a row is filed under: a daily value by the day it starts, everything else by the time it was read. */
export const rowMonth = (r) => (r.period_label === "daily" ? r.valid_start : r.valid_end).slice(0, 7);

/** A missing or dead anemometer is often reported as 0 for ever (seen at IEM RWIS OD160 and CO123: 12 months of 0 with no
 *  direction). A station-month with DEAD_MIN or more speed readings, every one 0, and not one gust, is not a calm month:
 *  no rows (missing is never zero). The raw response is archived as usual. */
export const DEAD_MIN = 48;
export function deadSensor(rows) {
  const sp = rows.filter((r) => r.variable === "wind_speed_mean");
  return sp.length >= DEAD_MIN && sp.every((r) => r.value === 0) && !rows.some((r) => r.variable === "wind_gust_max");
}

/** Why a SNOTEL station-month cannot be trusted as a whole, or null. Judged month by month, never over a longer request:
 *  over 5 % of its speed and gust values rejected as implausible (1085:WA lost 631 and kept gusts of 243-266 km/h), or the
 *  hourly max below the hourly mean in over 5 % of 20 or more hours (units or elements are not what they claim). */
export const BAD_SHARE = 0.05;
export function badSnotelMonth(c) {
  if (!c) return null;
  if (c.rejected > BAD_SHARE * c.read) return `${c.rejected} of ${c.read} speed and gust values rejected as implausible`;
  return c.pairs >= 20 && c.inverted > BAD_SHARE * c.pairs ? `WSPDX below WSPDV in ${c.inverted}/${c.pairs} hours: units or elements are not what they claim` : null;
}

/** Run id of one month's rows. GitHub keeps the run id when a job is re-run, so the attempt is part of it: otherwise the
 *  second attempt writes the same file names and replaces loaded files while their done markers stay. */
export const runStamp = (env = process.env) => `${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
export const runIdFor = (source, month, env = process.env) => `wind-hist-${source}-${month}-${runStamp(env)}`;

/** Widen or cut a range to whole months that are finished and settled: a month without a done marker is written again by
 *  every later run. Returns {start, end} or null when no such month is left. */
export function settledRange(start, end, nowMs = Date.now()) {
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const from = `${start.slice(0, 7)}-01`;
  let [y, m] = end.split("-").map(Number);   // m is 1-based; Date.UTC(y, m, 1) is the first day after that month
  const fits = () => { const next = Date.UTC(y, m, 1); return next - 864e5 <= Date.parse(`${end}T00:00:00Z`) && next + SETTLE_DAYS * 864e5 <= nowMs; };
  while (!fits() && `${y}-${String(m).padStart(2, "0")}` >= from.slice(0, 7)) { if (--m === 0) { m = 12; y--; } }
  return fits() && day(Date.UTC(y, m, 0)) >= from ? { start: from, end: day(Date.UTC(y, m, 0)) } : null;
}

/** The IEM and NWS positions of one station id must be the same place (NWS id ITDE6 is some 450 km from IEM's). */
export const POS_MAX_KM = 5;
export function misplaced(a, b) {
  if (![a?.lat, a?.lon, b?.lat, b?.lon].every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  const d = km([a.lat, a.lon], [b.lat, b.lon]);
  return d > POS_MAX_KM ? `IEM and NWS put it ${d.toFixed(1)} km apart (${a.lat},${a.lon} vs ${b.lat},${b.lon})` : null;
}

// ---- everything below talks to the network and the bucket -------------------------------------------------------

const log = (s) => console.error(s);

/** Minimum time between two requests, by URL. IEM's asos.py allows one request a second per address and blocks the next one with
 *  a 429 (its cache expiry is whole seconds, so ask a little slower than that). The old code asked every 0.7 s and then waited a
 *  silent 60 s: about one minute per station-month. */
const MIN_GAP = [[/cgi-bin\/request\/asos\.py/, 2500], [/mesonet\.agron\.iastate\.edu/, 600]];
const lastAsk = new Map();
export const netStats = { requests: 0, waits: 0, waitedMs: 0 };
async function get(url, { accept = "*/*", tries = 5, timeout = 300000, okEmpty404 = false } = {}) {
  let err = "";
  const host = new URL(url).host, gap = MIN_GAP.find(([re]) => re.test(url))?.[1] ?? 0;
  for (let i = 0; i < tries; i++) {
    const pause = (lastAsk.get(host) ?? 0) + gap - Date.now();
    if (pause > 0) await sleep(pause);
    lastAsk.set(host, Date.now());
    netStats.requests++;
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: accept }, signal: AbortSignal.timeout(timeout) });
      const text = await res.text();
      if (res.ok) return text;
      if (res.status === 404 && okEmpty404) return null;
      err = `HTTP ${res.status} ${text.replace(/\s+/g, " ").slice(0, 160)}`;
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) { err = `${e.message}${e.cause?.code ? ` (${e.cause.code})` : ""}`; }
    if (i === tries - 1) break;
    const wait = /HTTP 429/.test(err) ? 10000 * (i + 1) : 3000 * (i + 1) ** 2;
    netStats.waits++; netStats.waitedMs += wait;
    log(`  . waiting ${wait / 1000} s before try ${i + 2}/${tries} of ${host}: ${err}`);
    await sleep(wait);
  }
  throw new Error(`${url.slice(0, 200)} -> ${err}`);
}
const getJson = async (url, o = {}) => { const t = await get(url, { accept: "application/json", ...o }); return t === null ? null : JSON.parse(t); };

const rad = Math.PI / 180;
const km = ([a, b], [c, d]) => { const x = Math.sin(((c - a) * rad) / 2), y = Math.sin(((d - b) * rad) / 2); return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * rad) * Math.cos(c * rad) * y * y)); };

// bucket access: the aws CLI with the R2 secrets in the environment, or a directory for tests (WB_LOCAL_BUCKET)
const LOCAL = process.env.WB_LOCAL_BUCKET, BUCKET = process.env.R2_BUCKET;
const ENDPOINT = process.env.R2_ACCOUNT_ID ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : null;
const aws = (...a) => execFileSync("aws", [...a, "--endpoint-url", ENDPOINT, "--only-show-errors"], { encoding: "utf8" });
function upload(localPath, key, recursive = false) {
  if (LOCAL) { const dest = join(LOCAL, key); mkdirSync(recursive ? dest : dirname(dest), { recursive: true }); cpSync(localPath, dest, { recursive }); return; }
  for (let attempt = 1; ; attempt++) {
    try { aws("s3", "cp", localPath, `s3://${BUCKET}/${key}`, ...(recursive ? ["--recursive"] : [])); return; }
    catch (e) { if (attempt >= 3) throw e; log(`  . upload of ${key} failed (try ${attempt}/3), retrying`); execFileSync("sleep", [String(5 * attempt)]); }
  }
}
/** Every marker under a prefix, read from the bucket. A failed listing or download throws: "could not look" must never
 *  read as "nothing done yet". `aws s3 sync` exits 0 when nothing matches and non-zero on a real error. */
function readMarkers(prefix, work) {
  let dir = LOCAL ? join(LOCAL, "backfill/done") : join(work, `markers-${prefix}`);
  if (!LOCAL) {
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    execFileSync("aws", ["s3", "sync", `s3://${BUCKET}/backfill/done/`, dir, "--exclude", "*", "--include", `${prefix}*`, "--endpoint-url", ENDPOINT, "--only-show-errors"], { stdio: ["ignore", "inherit", "inherit"] });
  }
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith(".json")).map((f) => ({ ...JSON.parse(readFileSync(join(dir, f), "utf8")), key: f.slice(0, -5) }));
}

const resortsJson = () => JSON.parse(readFileSync(`${root}src/data/resorts.json`, "utf8")).resorts;

/** wind-stations.json as [{id, name, elev, iem, net, resorts:[[resort, km]]}]. Two lists: "nws" (NWS serves them, the live
 *  collector reads only this one) and "iem" (history from the Iowa Mesonet only). `iem`/`net` name the station there when the
 *  2026-12-23 probe recorded them; older entries are routed by the shape of their id. */
export function listStations(file) {
  const m = new Map();
  for (const list of [file.nws ?? {}, file.iem ?? {}]) for (const [resort, ss] of Object.entries(list)) for (const s of ss) {
    const e = m.get(s.id) ?? { id: s.id, name: s.name, elev: s.elev ?? null, iem: s.iem ?? null, net: s.net ?? null, noElev: s.noElev ?? false, noIem: s.noIem ?? null, resorts: [] };
    if (!e.resorts.some(([r]) => r === resort)) e.resorts.push([resort, s.km]);
    m.set(s.id, e);
  }
  // near no resort: no mapping rows, and the live collector (which reads "nws" only) never sees them
  for (const s of file.history_only ?? []) if (!m.has(s.id)) m.set(s.id, { id: s.id, name: s.name, elev: s.elev ?? null, iem: s.iem ?? null, net: s.net ?? null, noElev: false, noIem: null, onRequest: true, resorts: [] });
  return [...m.values()];
}
const listedStations = () => listStations(JSON.parse(readFileSync(`${root}src/data/wind-stations.json`, "utf8")));
/** The listed stations an IEM adapter looks up; WB_STATION limits the lookups too (not HADS: its unit check needs its reference stations). */
export function lookups(stations, kind, only = onlyIds()) {
  const pre = { ASOS: "iem", DCP: "hads", RWIS: "rwis" }[kind];
  return stations.filter((s) => !heldForTest(s.id) && !heldForTest(s.iem) && routes(s, kind) && (!only.length ? !s.onRequest : [s.id, s.iem, `${pre}:${s.id}`, `${pre}:${s.iem}`].some((x) => x && only.includes(x))));
}
const onlyIds = () => (process.env.WB_STATION ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const noIemNotes = () => listedStations().filter((s) => s.noIem).map((s) => `${s.id}: ${s.noIem}`);
/** Which adapter(s) look a listed station up: by recorded network, else airports (K + 3) to ASOS and the rest to HADS and RWIS. */
export function routes(s, kind) {
  if (s.noIem) return false;
  if (s.net) return s.net.endsWith(`_${kind}`);
  const airport = /^K[A-Z]{3}$/.test(s.id);
  return kind === "ASOS" ? airport : !airport;
}
export async function iemStation(id, netRe) {
  let j;
  // IEM often refuses a connection for a while: one unanswered lookup leaves that station out (loudly), not the whole load
  try { j = await getJson(`https://mesonet.agron.iastate.edu/api/1/station/${id}.json`, { okEmpty404: true, tries: 5, timeout: 60000 }); }
  catch (e) { return { error: `IEM station lookup failed: ${e.message}` }; }
  const hit = (j?.data ?? []).find((x) => netRe.test(x.network));
  return hit ? { network: hit.network, lat: num(hit.latitude ?? hit.lat), lon: num(hit.longitude ?? hit.lon), elev: num(hit.elevation), begin: hit.archive_begin } : null;
}

/** Compare IEM's position of a station with NWS's. A difference over POS_MAX_KM, or a position that cannot be checked
 *  because NWS did not answer, leaves the station out and fails the run. A station NWS does not carry (404) passes. */
export async function placeError(nwsId, meta) {
  try {
    const j = await getJson(`https://api.weather.gov/stations/${nwsId}`, { accept: "application/geo+json", okEmpty404: true, tries: 3 });
    const g = j?.geometry?.coordinates;
    return g ? misplaced(meta, { lat: g[1], lon: g[0] }) : null;
  } catch (e) { return `NWS position not checked: ${e.message}`; }
}

/** Source adapters. prepare() -> {stations, notes}; fetchChunk(station, win, ctx) -> {rows, raw, rejected}. */
export const ADAPTERS = {
  "iem-asos": {
    model: "iem-asos", spanMonths: 12,
    async prepare() {
      const stations = [], notes = [], failures = [];
      notes.push(...noIemNotes());
      for (const s of lookups(listedStations(), "ASOS")) {
        const iem = s.iem ?? s.id.slice(1);
        const meta = await iemStation(iem, /_(ASOS|AWOS)$/);
        await sleep(150);
        if (meta?.error) { failures.push(`${s.id}: ${meta.error} (station left out of this run, dispatch again)`); continue; }
        if (!meta) { notes.push(`${s.id}: no IEM ASOS/AWOS station (skipped)`); continue; }
        const wrong = await placeError(s.id, meta);
        if (wrong) { failures.push(`${s.id}: ${wrong} (station left out)`); continue; }
        stations.push({ ...s, iem, key: s.id, station_id: `iem:${s.id}`, lat: meta.lat, lon: meta.lon, elev: s.noElev ? null : s.elev ?? meta.elev, network: meta.network });
      }
      return { stations, notes, failures };
    },
    async fetchChunk(st, win, ctx) {
      const [y1, m1, d1] = win.from.split("-").map(Number), [y2, m2, d2] = win.to.split("-").map(Number);
      const q = new URLSearchParams({ station: st.iem, year1: y1, month1: m1, day1: d1, year2: y2, month2: m2, day2: d2, tz: "Etc/UTC", format: "onlycomma", latlon: "no", missing: "M", trace: "T", direct: "no" });
      for (const d of ["sknt", "gust", "drct"]) q.append("data", d);
      for (const t of ["3", "4"]) q.append("report_type", t);
      const text = await get(`https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?${q}`);
      const r = parseIemAsos(text, st, { fetchedAt: ctx.fetchedAt, runId: ctx.runId(win), fromMs: Date.parse(`${win.from}T00:00:00Z`), toMs: Date.parse(`${win.to}T00:00:00Z`) });
      return { ...r, raw: text };
    },
  },
  "iem-hads": {
    model: "iem-hads", spanMonths: 6,
    async prepare(ctx) {
      const stations = [], notes = [], failures = [];
      notes.push(...noIemNotes());
      for (const s of lookups(listedStations(), "DCP", [])) {
        const meta = await iemStation(s.iem ?? s.id, /_DCP$/);
        await sleep(150);
        if (meta?.error) { failures.push(`${s.id}: ${meta.error} (station left out of this run, dispatch again)`); continue; }
        if (!meta) { notes.push(`${s.id}: not a DCP station in IEM (skipped; not in IEM's HADS archive)`); continue; }
        const wrong = await placeError(s.id, meta);
        if (wrong) { failures.push(`${s.id}: ${wrong} (station left out)`); continue; }
        stations.push({ ...s, id: s.iem ?? s.id, key: s.id, station_id: `hads:${s.iem ?? s.id}`, lat: meta.lat, lon: meta.lon, elev: s.noElev ? null : s.elev ?? meta.elev, network: meta.network });
      }
      ctx.hadsUnit = await checkHadsUnit(stations, notes);
      return { stations, notes, failures };
    },
    async fetchChunk(st, win, ctx) {
      const text = await get(`https://mesonet.agron.iastate.edu/cgi-bin/request/hads.py?stations=${st.id}&sts=${win.from}T00:00Z&ets=${win.to}T00:00Z&what=txt&delim=comma`);
      const raw = parseHadsRaw(text);
      const r = hadsRows(raw.records, st, { unit: ctx.hadsUnit, peakPeriod: raw.cols.peak?.[2] === "H" ? "1h" : "obs", fetchedAt: ctx.fetchedAt, runId: ctx.runId(win), fromMs: Date.parse(`${win.from}T00:00:00Z`), toMs: Date.parse(`${win.to}T00:00:00Z`) });
      if (!raw.empty && raw.records.length && !raw.cols.speed && !raw.cols.dir) ctx.noWind.add(st.id);
      if (ctx.hadsCols && !ctx.hadsCols.has(st.id) && raw.cols.speed !== undefined) { ctx.hadsCols.set(st.id, raw.cols); }
      return { ...r, raw: text, empty: raw.empty };
    },
  },
  "iem-rwis": {
    model: "iem-rwis", spanMonths: 12, sleepMs: 600,
    async prepare() {
      const stations = [], notes = [], failures = [];
      notes.push(...noIemNotes());
      for (const s of lookups(listedStations(), "RWIS")) {
        const meta = await iemStation(s.iem ?? s.id, /_RWIS$/);
        await sleep(150);
        if (meta?.error) { failures.push(`${s.id}: ${meta.error} (station left out of this run, dispatch again)`); continue; }
        if (!meta) { if (s.net) notes.push(`${s.id}: no IEM RWIS station (skipped)`); continue; }   // an unrecorded id is normally a HADS station
        const wrong = await placeError(s.id, meta);
        if (wrong) { failures.push(`${s.id}: ${wrong} (station left out)`); continue; }
        stations.push({ ...s, id: s.iem ?? s.id, key: s.id, station_id: `rwis:${s.iem ?? s.id}`, lat: meta.lat, lon: meta.lon, elev: s.noElev ? null : s.elev ?? meta.elev, network: meta.network });
      }
      return { stations, notes, failures };
    },
    async fetchChunk(st, win, ctx) {
      const q = new URLSearchParams({ network: st.network, stations: st.id, src: "atmos", vars: "sknt,gust,drct", what: "txt", delim: "comma", tz: "UTC", sts: `${win.from}T00:00`, ets: `${win.to}T00:00` });
      const text = await get(`https://mesonet.agron.iastate.edu/cgi-bin/request/rwis.py?${q}`);
      const r = parseIemRwis(text, st, { fetchedAt: ctx.fetchedAt, runId: ctx.runId(win), fromMs: Date.parse(`${win.from}T00:00:00Z`), toMs: Date.parse(`${win.to}T00:00:00Z`) });
      return { ...r, raw: text };
    },
  },
  "eccc-hourly": {
    model: "eccc-climate-hourly", spanMonths: 6, sleepMs: 250,
    prepare: () => ecccStations("HLY"),
    async fetchChunk(st, win, ctx) {
      const a = new Date(Date.parse(`${win.from}T00:00:00Z`) - 864e5).toISOString().slice(0, 10), b = new Date(Date.parse(`${win.to}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
      const rows = [], rejected = [], raws = [];
      const fromMs = Date.parse(`${win.from}T00:00:00Z`), toMs = Date.parse(`${win.to}T00:00:00Z`);
      for (let off = 0, guard = 0; guard < 20; guard++, off += 1000) {
        const text = await get(`https://api.weather.gc.ca/collections/climate-hourly/items?f=json&limit=1000&offset=${off}&CLIMATE_IDENTIFIER=${st.id}&datetime=${a}T00:00:00Z/${b}T00:00:00Z`, { accept: "application/json" });
        raws.push(text);
        const feats = JSON.parse(text).features ?? [];
        for (const f of feats) { const r = eccchourlyRows(f, st, { fetchedAt: ctx.fetchedAt, runId: ctx.runId(win) }); if (r.t >= fromMs && r.t < toMs) { rows.push(...r.rows); rejected.push(...r.rejected); } }
        if (feats.length < 1000) break;
        if (guard === 19) throw new Error(`ECCC ${st.id} ${win.from}..${win.to}: more than 20 pages, the answer would be cut short`);
      }
      return { rows, rejected, raw: raws.join("\n") };
    },
  },
  "eccc-daily": {
    model: "eccc-climate-daily", spanMonths: 12, sleepMs: 250,
    prepare: () => ecccStations("DLY"),
    async fetchChunk(st, win, ctx) {
      const text = await get(`https://api.weather.gc.ca/collections/climate-daily/items?f=json&limit=400&CLIMATE_IDENTIFIER=${st.id}&datetime=${win.from}T00:00:00Z/${new Date(Date.parse(`${win.to}T00:00:00Z`) - 864e5).toISOString().slice(0, 10)}T00:00:00Z`, { accept: "application/json" });
      const feats = JSON.parse(text).features ?? [];
      const rows = [], rejected = [];
      for (const f of feats) { const r = ecccDailyRows(f, st, { fetchedAt: ctx.fetchedAt, runId: ctx.runId(win) }); rows.push(...r.rows); rejected.push(...r.rejected); }
      return { rows, rejected, raw: text };
    },
  },
  snotel: {
    model: "snotel", spanMonths: 12, sleepMs: 400,
    async prepare() {
      const API = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1";
      const all = await getJson(`${API}/stations?elements=WSPDV&networkCds=SNTL&activeOnly=true`);
      if (!Array.isArray(all) || all.length < 100) throw new Error(`SNOTEL wind station list has ${all?.length ?? 0} entries (expected hundreds)`);
      const stations = new Map(), notes = [];
      for (const r of resortsJson().filter((x) => x.region !== "Canada" && x.nws)) {
        const c = coordsOf(r);
        for (const s of all) {
          const d = km(c, [s.latitude, s.longitude]);
          if (d > RADIUS_KM) continue;
          const e = stations.get(s.stationTriplet) ?? { id: s.stationTriplet, key: s.stationTriplet.replace(/:/g, "-"), station_id: `snotel:${s.stationTriplet}`, name: s.name, lat: s.latitude, lon: s.longitude,
            elev: Number.isFinite(s.elevation) ? Math.round(s.elevation * 0.3048) : null, tzOffset: Number(s.dataTimeZone), resorts: [] };
          e.resorts.push([r.id, Number(d.toFixed(1))]); stations.set(s.stationTriplet, e);
        }
      }
      for (const s of stations.values()) if (!Number.isFinite(s.tzOffset)) throw new Error(`${s.id} has no dataTimeZone`);
      notes.push(`SNOTEL: ${stations.size} wind stations within ${RADIUS_KM} km of US app resorts (of ${all.length} reporting wind network-wide)`);
      return { stations: [...stations.values()], notes };
    },
    async fetchChunk(st, win, ctx) {
      const q = new URLSearchParams(snotelQuery(st.id, win));
      const text = await get(`https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?${q}`, { accept: "application/json" });
      const r = snotelWindRows(JSON.parse(text), st, { fetchedAt: ctx.fetchedAt, runId: ctx.runId(win), fromMs: Date.parse(`${win.from}T00:00:00Z`), toMs: Date.parse(`${win.to}T00:00:00Z`) });
      for (const [k, u] of Object.entries(r.units)) ctx.units.add(`${k}=${u}`);
      return { ...r, raw: text };
    },
  },
};

/** ECCC climate stations within 40 km of each Canadian app resort (the probe's approach), with hourly (HLY) or daily (DLY) data. */
async function ecccStations(kind) {
  const found = new Map(), notes = [];
  for (const r of resortsJson().filter((x) => x.region === "Canada" && coordsOf(x))) {
    const c = coordsOf(r), d = 0.45, bbox = [c[1] - d, c[0] - d, c[1] + d, c[0] + d].join(",");
    const j = await getJson(`https://api.weather.gc.ca/collections/climate-stations/items?f=json&limit=300&bbox=${bbox}`);
    let n = 0;
    for (const f of j?.features ?? []) {
      const p = f.properties ?? {}, g = f.geometry?.coordinates; if (!g) continue;
      const dist = km(c, [g[1], g[0]]);
      if (dist > RADIUS_KM || !p[`${kind}_LAST_DATE`] || !p[`${kind}_FIRST_DATE`]) continue;
      const id = String(p.CLIMATE_IDENTIFIER);
      const e = found.get(id) ?? { id, key: id, station_id: `eccc:${id}`, name: p.STATION_NAME, lat: g[1], lon: g[0], elev: num(p.ELEVATION) === null ? null : Math.round(num(p.ELEVATION)),
        tz: p.TIMEZONE, first: String(p[`${kind}_FIRST_DATE`]).slice(0, 10), last: String(p[`${kind}_LAST_DATE`]).slice(0, 10), resorts: [] };
      e.resorts.push([r.id, Number(dist.toFixed(1))]); found.set(id, e); n++;
    }
    if (!n) notes.push(`${r.id}: no ECCC ${kind === "HLY" ? "hourly" : "daily"} station within ${RADIUS_KM} km`);
    await sleep(250);
  }
  const stations = [...found.values()].map((s) => ({ ...s, covers: (w) => s.last >= w.from && s.first < w.to }));
  return { stations, notes };
}

/** HADS unit check: pair the last 3 days of IEM HADS readings with the NWS API's reading of the same station (km/h, unit stated by NWS)
 *  and find which unit makes them agree. Aborts the source when it matches no known unit. */
export async function checkHadsUnit(stations, notes) {
  const end = Date.now() - 3600e3, start = end - 72 * 3600e3;
  const iso = (t) => new Date(t).toISOString().slice(0, 16) + "Z", isoS = (t) => new Date(t).toISOString().slice(0, 19) + "Z";
  const ratios = [], per = [];
  for (const st of stations.filter((s) => ["HLLC1", "TADC1", "KNXN2", "RWBC1", "HVSC1", "STUC1", "OWNC1", "KCFW1"].includes(s.id)).slice(0, 5)) {
    const nws = await getJson(`https://api.weather.gov/stations/${st.id}/observations?start=${isoS(start)}&end=${isoS(end)}&limit=200`, { accept: "application/geo+json", okEmpty404: true, tries: 2 });
    const h = parseHadsRaw(await get(`https://mesonet.agron.iastate.edu/cgi-bin/request/hads.py?stations=${st.id}&sts=${iso(start)}&ets=${iso(end)}&what=txt&delim=comma`)).records.filter((r) => r.speed != null && r.speed >= 1);
    let n = 0;
    for (const f of nws?.features ?? []) {
      const v = f.properties?.windSpeed, t = Date.parse(f.properties?.timestamp);
      if (!v || v.value == null || v.value < 3 || Number.isNaN(t)) continue;
      const kmh = speedToKmh(v.value, String(v.unitCode).replace(/^wmoUnit:/, "").replace("km_h-1", "km/h").replace("m_s-1", "m/s"));
      const near = h.map((r) => [Math.abs(r.t - t), r]).sort((a, b) => a[0] - b[0])[0];
      if (near && near[0] <= 15 * 60e3) { ratios.push(kmh / near[1].speed); n++; }
    }
    per.push(`${st.id}: ${n} pairs`);
    await sleep(500);
  }
  const d = detectUnit(ratios);
  notes.push(`HADS unit check (NWS km/h over raw IEM HADS, last 72 h, ${per.join(", ")}): median ratio ${d.median.toFixed(3)} => raw speeds are ${d.unit}`);
  return d.unit;
}

/** Upload order: rows, then raw, then markers, so a marker never exists without its rows. months: [{win, rows, done}]. */
async function commit(months, raws, ctx, tag) {
  const dir = join(ctx.work, `${ctx.source}-${tag}`);
  rmSync(dir, { recursive: true, force: true });
  for (const { win, rows } of months) {
    if (!rows.length) continue;
    const sink = await rowSink(join(dir, win.month, "rows", "wind-obs.ndjson.gz"));
    rows.forEach((r) => sink.write(r));
    await sink.close();
    execFileSync("python3", [join(root, "scripts/archive/to_parquet.py"), join(dir, win.month, "rows"), join(dir, "pq"), `${ctx.runId(win)}-${tag}`, win.month], { stdio: ["ignore", "ignore", "inherit"] });
  }
  const done = months.flatMap((m) => m.done);
  if (ctx.dry) { log(`  dry run: ${months.reduce((n, m) => n + m.rows.length, 0)} rows, parquet at ${dir}/pq (not uploaded, no markers)`); return done; }
  if (existsSync(join(dir, "pq"))) upload(join(dir, "pq"), "archive", true);
  for (const [name, text] of raws) await saveRaw(join(dir, "raw", name), text);
  if (raws.length) upload(join(dir, "raw"), "raw/source=wind-obs/backfill", true);
  mkdirSync(join(dir, "done"), { recursive: true });
  for (const m of done) writeFileSync(join(dir, "done", `${m.key}.json`), JSON.stringify(m));
  if (done.length) upload(join(dir, "done"), "backfill/done", true);
  rmSync(dir, { recursive: true, force: true });
  return done;
}

const FLUSH_ROWS = 250000, FLUSH_MS = 10 * 60e3;   // nothing is held longer than this before it is uploaded

async function mappingChunk(ad, stations, ctx) {
  // keyed by the station set, so stations added to the list later get their mapping rows too
  const set = stations.map((s) => `${s.station_id}:${(s.resorts ?? []).map((r) => r[0]).sort().join("+")}`).sort().join(",");
  const key = `wind-${ctx.source}-mapping-${createHash("sha1").update(set).digest("hex").slice(0, 8)}`;
  if (ctx.doneSet.has(key)) return;
  const rows = [];
  for (const s of stations) for (const [resort, dist] of s.resorts ?? []) {
    rows.push({ source: "wind-obs", kind: "mapping", resort_id: resort, station_id: s.station_id, lat: s.lat ?? null, lon: s.lon ?? null, elevation_m: s.elev ?? null, fetched_at: ctx.fetchedAt,
      variable: "candidate_distance", value: dist, unit: "km", value_text: s.name ?? null, model: ad.model, run_id: ctx.runId({ month: "mapping" }), parser_version: PARSER_VERSION });
  }
  if (!rows.length) return; // only history-only stations: nothing to map
  const month = ctx.fetchedAt.slice(0, 7), dir = join(ctx.work, key);
  rmSync(dir, { recursive: true, force: true });
  const sink = await rowSink(join(dir, "rows", "wind-obs.ndjson.gz"));
  rows.forEach((r) => sink.write(r));
  await sink.close();
  execFileSync("python3", [join(root, "scripts/archive/to_parquet.py"), join(dir, "rows"), join(dir, "pq"), ctx.runId({ month: "mapping" }), month], { stdio: ["ignore", "ignore", "inherit"] });
  if (ctx.dry) { log(`  dry run: ${rows.length} mapping rows (not uploaded)`); return; }
  upload(join(dir, "pq"), "archive", true);
  const p = join(dir, "done.json");
  writeFileSync(p, JSON.stringify({ key, rows: rows.length, at: new Date().toISOString() }));
  upload(p, `backfill/done/${key}.json`);
  rmSync(dir, { recursive: true, force: true });
}

async function report(work) {
  const dir = join(work, "markers");
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  if (LOCAL) cpSync(join(LOCAL, "backfill/done"), dir, { recursive: true });
  else execFileSync("aws", ["s3", "sync", `s3://${BUCKET}/backfill/done/`, dir, "--exclude", "*", "--include", "wind-*", "--endpoint-url", ENDPOINT, "--only-show-errors"], { stdio: ["ignore", "inherit", "inherit"] });
  const markers = readdirSync(dir).filter((f) => f.startsWith("wind-") && !f.includes("-mapping")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))).filter((m) => m.station_id && !heldForTest(m.station_id));
  const txt = `## wind-backfill report (${markers.length} station-month markers)\n\n${summaryTable(markers)}\n\nNot shown, ${HELD_NOTE}.\n`;
  console.log(txt);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, txt);
  const have = new Set(markers.map((m) => m.station_id.split(":").pop()));
  const spot = ["SLIDE", "STORM", "HMDC1", "KNXN2", "TADC1"].map((s) => `${s}: ${have.has(s) ? "PRESENT" : "absent"}`).join(", ");
  console.log(`spot check: ${spot}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\nspot check: ${spot}\n`);
}

async function main() {
  const work = process.argv[2];
  const source = process.env.WB_SOURCE;
  if (!work) { console.error("usage: wind-backfill.js <workDir>  (env WB_SOURCE, WB_START, WB_END, WB_DRY, WB_STATION)"); process.exit(2); }
  if (!LOCAL && !(BUCKET && ENDPOINT)) { log("no bucket: set R2_BUCKET and R2_ACCOUNT_ID (or WB_LOCAL_BUCKET)"); process.exit(2); }
  const asked = onlyIds().filter(heldForTest);
  if (asked.length) throw new Error(`REFUSED, dry or real: ${asked.join(", ")}; ${HELD_NOTE}. Nothing was asked for.`);
  if (source === "report") return report(work);
  const ad = ADAPTERS[source];
  if (!ad) { log(`WB_SOURCE must be one of ${Object.keys(ADAPTERS).join(", ")} or report (got "${source}")`); process.exit(2); }
  let start = process.env.WB_START || "2023-10-01", end = process.env.WB_END || new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  const dry = /^(1|true|yes)$/i.test(process.env.WB_DRY ?? "");
  let capNote = null;
  if (!dry) {
    monthWindows(start, end);   // refuses a malformed range before it is changed
    const r = settledRange(start, end);
    if (!r) throw new Error(`no finished month (ended ${SETTLE_DAYS}+ days ago) in ${start}..${end}: nothing to load`);
    if (r.start !== start || r.end !== end) capNote = `asked ${start}..${end}, loading ${r.start}..${r.end}: whole finished months only (a month without a done marker is written again by every run)`;
    ({ start, end } = r);
  }
  const only = onlyIds();
  const fetchedAt = new Date().toISOString();
  const ghRun = runStamp();
  const ctx = { work, source, dry, fetchedAt, runId: (w) => runIdFor(source, w.month), hadsUnit: null, hadsCols: new Map(), noWind: new Set(), units: new Set() };
  const deadline = Date.now() + 5.4 * 3600e3;
  const failures = [], rejectedAll = [], emptyChunks = [], madeMarkers = [], unrun = [], deadChunks = [];
  if (capNote) log(`::warning title=wind-backfill range::${capNote}`);
  log(`wind-backfill ${source} ${start}..${end}${dry ? " (DRY RUN)" : ""}${only.length ? ` stations ${only.join(",")}` : ""}, run ${ghRun}`);

  const prep = await ad.prepare(ctx);
  if (capNote) prep.notes.unshift(capNote);
  if (source.startsWith("iem-")) prep.notes.unshift(`left out, ${HELD_NOTE}`);
  for (const f of prep.failures ?? []) { failures.push(f); log(`  X ${f}`); }
  let stations = prep.stations.filter((s) => !heldForTest(s.id) && !heldForTest(s.station_id));
  if (only.length) stations = stations.filter((s) => only.includes(s.id) || only.includes(s.station_id));
  prep.notes.forEach((n) => log(`  note: ${n}`));
  if (!stations.length) throw new Error("no stations to fetch");
  log(`${stations.length} stations: ${stations.map((s) => `${s.id}(${s.elev ?? "?"}m ${s.lat ?? "?"},${s.lon ?? "?"})`).join(" ")}`);
  const refetch = new Set((process.env.WB_REFETCH_MONTHS ?? "").split(",").map((m) => m.trim()).filter(Boolean));
  const markers = dry ? [] : readMarkers(`wind-${source}-`, work);
  ctx.doneSet = new Set(markers.filter((m) => m.key.startsWith(`wind-${source}-mapping`) || (markerCounts(m, source) && !refetch.has(m.month))).map((m) => m.key));
  if (markers.length) log(`${ctx.doneSet.size} of ${markers.length} done markers count (${markers.length - ctx.doneSet.size} partial, empty or refetch: taken again)`);
  if (!only.length || dry) await mappingChunk(ad, stations, ctx);

  const windows = monthWindows(start, end);
  let commits = 0, noMarker = 0;
  for (let at = 0; at < windows.length; at += ad.spanMonths) {
    const block = windows.slice(at, at + ad.spanMonths);
    let buffer, since;
    const reset = () => { buffer = { months: new Map(block.map((w) => [w.month, { win: w, rows: [], done: [] }])), raws: [], rows: 0 }; since = Date.now(); };
    const flush = async () => {
      if (!buffer.raws.length) return;
      const months = [...buffer.months.values()].filter((m) => m.rows.length || m.done.length);
      try {
        const done = await commit(months, buffer.raws, ctx, `b${++commits}`);
        madeMarkers.push(...done);
        log(`${block[0].month}..${block.at(-1).month}: ${done.length} station-months, ${buffer.rows} rows${dry ? " (dry)" : " uploaded"}`);
      } catch (e) { for (const m of months) for (const d of m.done) failures.push(`${d.key}: commit/upload failed: ${e.message}`); failures.push(`${block[0].month}..${block.at(-1).month} batch ${commits}: commit/upload failed: ${e.message}`); log(`  X commit failed: ${e.message}`); }
      reset();
    };
    reset();
    let pendingAny = false;
    for (const st of stations) {
      const pending = block.filter((w) => (!st.covers || st.covers(w)) && !ctx.doneSet.has(`wind-${source}-${w.month}-${st.key}`));
      if (!pending.length) continue;
      pendingAny = true;
      if (Date.now() > deadline) { unrun.push(`${st.id} ${pending[0].month}..${pending.at(-1).month}`); continue; }
      for (const span of spansOf(pending)) {
        const tag = span.windows.length === 1 ? span.month : `${span.month}_${span.windows.at(-1).month}`;
        try {
          const r = await ad.fetchChunk(st, span, ctx);
          if (r.rejected?.length) { rejectedAll.push(...r.rejected); log(`  ! ${st.id} ${tag}: rejected ${r.rejected.length} implausible reading(s), e.g. ${r.rejected[0]}`); }
          buffer.raws.push([`wind-${source}-${tag}-${st.key}-${ghRun}.gz`, r.raw ?? ""]);
          const byMonth = new Map();
          for (const row of r.rows) { const m = rowMonth(row); (byMonth.get(m) ?? byMonth.set(m, []).get(m)).push(row); }
          for (const win of span.windows) {
            const key = `wind-${source}-${win.month}-${st.key}`, slot = buffer.months.get(win.month);
            let rows = byMonth.get(win.month) ?? [];
            const bad = badSnotelMonth(r.checks?.[win.month]);
            if (bad) { failures.push(`${key}: ${bad} (no rows, no marker)`); log(`  X ${st.id} ${win.month} FAILED: ${bad}`); continue; }
            const dead = deadSensor(rows);
            if (dead) { deadChunks.push(key); rows = []; log(`  ! ${st.id} ${win.month}: dead sensor (only zeros, no gust), no rows`); }
            for (const row of rows) slot.rows.push(row);
            buffer.rows += rows.length;
            if (!rows.length) emptyChunks.push(key);
            // no marker: a month still open, or a source that said it has nothing at all (asked again next time)
            if (!isCompleteMonth(win, Date.parse(fetchedAt)) || r.empty) { noMarker++; continue; }
            slot.done.push({ key, source: ad.model, station_id: st.station_id, month: win.month, from: win.from, to: win.to, elev: st.elev ?? null, at: new Date().toISOString(), run_id: ctx.runId(win), ...(dead ? { dead: true } : {}), rejected: (r.rejected ?? []).filter((x) => x.includes(`${win.month}-`)).length, ...statsOf(rows) });
          }
          if (dry) log(`  sample ${st.id} ${tag}: ${r.rows.length} rows; ${r.rows.slice(0, 3).map((x) => `${x.variable}=${x.value}@${x.valid_end}`).join(" ; ") || "no rows"}\n    raw head: ${String(r.raw ?? "").replace(/\s*\n\s*/g, " // ").slice(0, 300)}`);
        } catch (e) { for (const win of span.windows) failures.push(`wind-${source}-${win.month}-${st.key}: ${e.message}`); log(`  X ${st.id} ${tag} FAILED: ${e.message}`); }
        if (ad.sleepMs) await sleep(ad.sleepMs);
      }
      if (buffer.rows >= FLUSH_ROWS || Date.now() - since >= FLUSH_MS) await flush();
    }
    await flush();
    if (!pendingAny) log(`${block[0].month}..${block.at(-1).month}: nothing to do`);
  }
  log(`network: ${netStats.requests} requests, ${netStats.waits} retry waits totalling ${Math.round(netStats.waitedMs / 1000)} s`);

  const lines = [`## wind-backfill ${source} ${start}..${end}${dry ? " (DRY RUN)" : ""}`, "", ...prep.notes.map((n) => `- ${n}`)];
  if (ctx.units.size) lines.push(`- SNOTEL units in responses: ${[...ctx.units].join(", ")}`);
  if (ctx.hadsCols.size) lines.push(`- HADS columns used: ${[...ctx.hadsCols].slice(0, 6).map(([id, c]) => `${id}=${JSON.stringify(c)}`).join("; ")}`);
  if (ctx.noWind.size) lines.push(`- HADS stations with records but no speed or direction column: ${[...ctx.noWind].join(", ")}`);
  lines.push(`- station-months done this run: ${madeMarkers.length}; with zero rows: ${emptyChunks.length}${emptyChunks.length ? ` (${emptyChunks.slice(0, 40).join(", ")}${emptyChunks.length > 40 ? " ..." : ""})` : ""}`);
  lines.push(`- rejected implausible readings: ${rejectedAll.length}`);
  if (deadChunks.length) lines.push(`- station-months dropped as a dead sensor (only zeros, no gust): ${deadChunks.length} (${deadChunks.join(", ")})`);
  lines.push(`- station-months uploaded without a done marker (month still open, or the source had nothing): ${noMarker}`);
  lines.push(`- network: ${netStats.requests} requests, ${netStats.waits} retry waits totalling ${Math.round(netStats.waitedMs / 1000)} s`);
  if (unrun.length) lines.push(`- **NOT RUN (time limit): ${unrun.length} station spans, first ${unrun.slice(0, 10).join(", ")}. Dispatch again; finished chunks are skipped.**`);
  lines.push("", madeMarkers.length ? summaryTable(madeMarkers) : "(nothing new this run)");
  if (failures.length) lines.push("", `### FAILED chunks (${failures.length})`, ...failures.map((f) => `- ${f}`));
  const txt = lines.join("\n") + "\n";
  console.log(txt);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, txt);
  if (failures.length || unrun.length) {
    console.log(`::error title=wind-backfill ${source}::${failures.length} failed chunk(s), ${unrun.length} station span(s) not run. First: ${(failures[0] ?? "time limit").replace(/[\r\n]+/g, " ").slice(0, 300)}`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`wind-backfill failed: ${e.stack ?? e.message}`); console.log(`::error title=wind-backfill::${String(e.message).replace(/[\r\n]+/g, " ").slice(0, 300)}`); process.exit(1); });
}
