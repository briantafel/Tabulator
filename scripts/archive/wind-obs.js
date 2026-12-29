/* ------------------------------------------------------------------ *
 * Wind observations, the ground truth for the wind veto model
 * (claude/wind-model-plan-2026-11-23.md, W1). Hourly, own workflow wind-obs.yml.
 *
 *   ECCC SWOB-ML real time (Canada): every station within 40 km of each Canadian app resort,
 *     10-minute mean wind, 10-minute maximum wind (the gust) and direction. ECCC keeps only ~28 days,
 *     so a skipped day is lost for good: each run takes the last 6 h and runs overlap on purpose.
 *   NWS observation stations (US): the stations in src/data/wind-stations.json (from the W0 probe).
 *
 * Rows use the SLF names: wind_speed_mean, wind_gust_max, wind_dir_mean, in km/h and degrees.
 * Missing is no row, never 0. Stations are not at resorts, and most sit in valleys: station elevation
 * is stored on every row, and the choice of which stations count for which tier is made later (W0.5).
 * ------------------------------------------------------------------ */
import { readFile } from "node:fs/promises";
import { sleep, saveRaw, coordsOf } from "./common.js";
import { fetchRetry, FetchError } from "./fetch-retry.js";

export const PARSER_VERSION = "wind-obs-3";
const SWOB = "https://api.weather.gc.ca/collections/swob-realtime/items";
const NWS = "https://api.weather.gov";
const RADIUS_KM = 40;
const WINDOW_H = 6;            // one request covers this much; a normal run takes the last WINDOW_H (runs overlap on purpose)
const SWOB_LIMIT = 2000;       // items per request; a response this full is truncated, which is loud, never silent
export const GRACE_H = 3;      // an ECCC gap this long or shorter is a warning (the next runs re-take it); longer fails the run
export const CATCHUP_MAX_H = 24; // a gap is re-fetched up to this far back, in WINDOW_H chunks; older is gone for good
const MIN_SPLIT_H = 0.25;      // a window is never split below this (15 min)
const POS_MAX_KM = 5;          // a listed station whose NWS observations come from farther away than this is the wrong station
const BREAKER = 3;             // consecutive resort queries that exhausted their retries before the rest are skipped (outage)
const HOUR = 3600e3;

/* The new summits of the live-season wind test (scripts/wind/live-prereg.json). NWS keeps only about 7 days, so one that
 * stops sending is alerted after SUMMIT_QUIET_H. Only the TIME of the newest gust row is kept: never a value. A report
 * without a gust is no use to the test, so a dead gust channel counts as not sending. */
export const SUMMIT_WATCH = ["HDP", "SB2", "UTPW3", "UTPWD", "JHS", "GTFM", "SIBSV", "SUMAM", "SCTAM", "MTH03", "STORM"];
export const SUMMIT_QUIET_H = 24;

/** prev: {id: ISO time of the newest gust row seen} from the state file; newest: the same from this run. A station with no
 *  time at all is counted from now. Returns {times (the new state), status: {id: {since, sent, quiet}}}. */
export function summitStatus(prev, newest, nowIso) {
  const times = {}, status = {};
  for (const id of SUMMIT_WATCH) {
    const known = [prev?.[id], newest.get(id)].filter((t) => Number.isFinite(Date.parse(t)));
    const since = known.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? nowIso;
    times[id] = since;
    status[id] = { since, sent: newest.has(id), quiet: Date.parse(nowIso) - Date.parse(since) > SUMMIT_QUIET_H * HOUR };
  }
  return { times, status };
}

export const km = ([a, b], [c, d]) => {
  const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2), y = Math.sin(((d - b) * r) / 2);
  return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y));
};

/** Speed to km/h from the unit the source states. An unknown unit is an error, never a guess. */
export function toKmh(v, uom) {
  const u = String(uom ?? "").toLowerCase().replace(/\s/g, "");
  if (u === "km/h" || u === "kph" || u === "wmounit:km_h-1") return v;
  if (u === "m/s" || u === "wmounit:m_s-1") return v * 3.6;
  if (u === "kt" || u === "kts" || u === "wmounit:kt") return v * 1.852;
  throw new Error(`unknown wind unit "${uom}"`);
}

/* SWOB field → [variable, is speed]. 10-minute fields; valid_end is the observation time. */
const SWOB_FIELDS = [
  ["avg_wnd_spd_10m_pst10mts", "wind_speed_mean", true],
  ["max_wnd_spd_10m_pst10mts", "wind_gust_max", true],
  ["avg_wnd_dir_10m_pst10mts", "wind_dir_mean", false],
];
/* Fields ECCC partner and some climate stations send instead of (or beside) the 10-minute ones. Found by the 2026-11-25 W0 rerun
 * (claude/state-2026-11-25-wind-w0-rerun.md): the stations closest to lift height (Caribou Corner, Lake Louise, Windy, Bryant, ...)
 * use only the suffixless names. Their averaging period is NOT stated by the field name, so each has its own variable and
 * period_label; none of them is ever written as wind_speed_mean / wind_gust_max, so definitions cannot mix downstream.
 * [field, variable, is speed, period_label, window seconds]. Unit comes from the field's -uom; unknown unit is loud. */
export const SWOB_EXTRA_FIELDS = [
  ["avg_wnd_spd", "wind_speed_mean_partner", true, "partner-avg", 60],
  ["avg_wnd_dir", "wind_dir_mean_partner", false, "partner-avg", 60],
  ["max_wnd_spd_pst1hr", "wind_gust_hourly_max", true, "1hr-max", 3600],
  ["max_wnd_gst_spd_10m", "wind_gust_true_10m", true, "10min-gust", 600],
  ["max_pk_wnd_spd_10m_pst1hr", "wind_peak_gust_1h", true, "1hr-peak", 3600],
];
const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** An impossible speed. With ctx.onReject the one value is dropped (missing, never 0 or clamped) and reported, and the rest of
 *  the feature and the window are kept: a single -0.1 at Revelstoke stopped that resort archiving for 18 runs (2026-12-26/27).
 *  Without a handler it throws, as before. */
function reject(ctx, msg, at) { if (!ctx.onReject) throw new Error(msg); ctx.onReject(msg, at); }
/* When dropped speeds fail the run, counted per STATION (never per resort: a busy neighbour would hide a broken station):
 *   many: at least BAD_MIN and more than BAD_SHARE of its speeds;
 *   mostly: at least BAD_FEW and more than half, over the station or over one of its variables (an hourly station sends only
 *   ~14 speeds per window, so it can never reach BAD_MIN). One glitch stays a warning. */
export const BAD_SHARE = 0.05, BAD_MIN = 20, BAD_FEW = 5;

/** tallies: Map variable → {bad: Set of readings, good: Set of readings}. Returns why the station fails, or null. */
export function badStation(tallies) {
  let bad = 0, total = 0;
  for (const t of tallies.values()) { bad += t.bad.size; total += t.bad.size + t.good.size; }
  if (bad >= BAD_MIN && bad > BAD_SHARE * total) return `${bad} of ${total} speed values dropped, over ${BAD_SHARE * 100} %`;
  if (bad >= BAD_FEW && bad > total / 2) return `${bad} of ${total} speed values dropped, most of them`;
  for (const [variable, t] of tallies) {
    const n = t.bad.size + t.good.size;
    if (t.bad.size >= BAD_FEW && t.bad.size > n / 2) return `${t.bad.size} of ${n} ${variable} values dropped, most of them`;
  }
  return null;
}

/** All of one network's stations pooled, for badStation: stations too quiet to fail on their own (<= BAD_FEW - 1 speeds, all bad)
 *  must not leave a broken feed green. A reading is station + time, so equal times at different stations all count. */
export function networkTallies(speeds, network) {
  const out = new Map();
  for (const [station, tallies] of speeds) {
    if (station.split(":")[0] !== network) continue;
    for (const [variable, t] of tallies) {
      const n = out.get(variable) ?? out.set(variable, { good: new Set(), bad: new Set() }).get(variable);
      for (const kind of ["good", "bad"]) for (const at of t[kind]) n[kind].add(`${station}|${at}`);
    }
  }
  return out;
}

/** One SWOB-ML feature → rows. A value ECCC flags as bad (-qa below 0 = missing/erroneous) is dropped. */
export function swobRows(f, ctx) {
  const { fetchedAt, runId } = ctx;
  const p = f.properties ?? {}, g = f.geometry?.coordinates;
  const end = new Date(p["date_tm-value"] ?? p.obs_date_tm);
  if (!g || Number.isNaN(end.getTime())) throw new Error(`swob feature without time or position: ${f.id}`);
  const id = p["msc_id-value"] ?? p["stn_nam-value"];
  if (id == null) throw new Error(`swob feature without station id: ${f.id}`);
  const rows = [];
  for (const [field, variable, isSpeed] of SWOB_FIELDS) {
    let v = num(p[field]);
    if (v === null) continue;
    const qa = num(p[`${field}-qa`]);
    if (qa !== null && qa < 0) continue;
    const unit = isSpeed ? "km/h" : "deg";
    if (isSpeed) v = Number(toKmh(v, p[`${field}-uom`]).toFixed(2));
    if (isSpeed && (v < 0 || v > 400)) { reject(ctx, `implausible ${variable} ${v} at ${id}`, { station: `eccc:${id}`, variable, end: end.toISOString() }); continue; }
    rows.push({
      source: "wind-obs", kind: "observation", resort_id: null, tier: null, station_id: `eccc:${id}`, lat: g[1], lon: g[0],
      elevation_m: num(p["stn_elev-value"]) !== null ? Math.round(num(p["stn_elev-value"])) : (Number.isFinite(g[2]) ? Math.round(g[2]) : null),
      fetched_at: fetchedAt, valid_start: new Date(end.getTime() - 600e3).toISOString(), valid_end: end.toISOString(),
      period_label: "10min", variable, value: v, unit, model: "eccc-swob", value_text: p["stn_nam-value"] ?? null,
      run_id: runId, parser_version: PARSER_VERSION,
    });
  }
  return rows;
}

/** Same feature, the extra fields only. Kept apart from swobRows so a bad value or unit here is reported without
 *  discarding the 10-minute rows. Throws on an unknown unit or an implausible speed. */
export function swobExtraRows(f, ctx) {
  const { fetchedAt, runId } = ctx;
  const p = f.properties ?? {}, g = f.geometry?.coordinates;
  const end = new Date(p["date_tm-value"] ?? p.obs_date_tm);
  if (!g || Number.isNaN(end.getTime())) throw new Error(`swob feature without time or position: ${f.id}`);
  const id = p["msc_id-value"] ?? p["stn_nam-value"];
  if (id == null) throw new Error(`swob feature without station id: ${f.id}`);
  const rows = [];
  for (const [field, variable, isSpeed, label, secs] of SWOB_EXTRA_FIELDS) {
    let v = num(p[field]);
    if (v === null) continue;
    const qa = num(p[`${field}-qa`]);
    if (qa !== null && qa < 0) continue;
    if (isSpeed) v = Number(toKmh(v, p[`${field}-uom`]).toFixed(2));
    if (isSpeed && (v < 0 || v > 400)) { reject(ctx, `implausible ${variable} ${v} at ${id}`, { station: `eccc:${id}`, variable, end: end.toISOString() }); continue; }
    rows.push({
      source: "wind-obs", kind: "observation", resort_id: null, tier: null, station_id: `eccc:${id}`, lat: g[1], lon: g[0],
      elevation_m: num(p["stn_elev-value"]) !== null ? Math.round(num(p["stn_elev-value"])) : (Number.isFinite(g[2]) ? Math.round(g[2]) : null),
      fetched_at: fetchedAt, valid_start: new Date(end.getTime() - secs * 1000).toISOString(), valid_end: end.toISOString(),
      period_label: label, variable, value: v, unit: isSpeed ? "km/h" : "deg", model: "eccc-swob-extra", value_text: p["stn_nam-value"] ?? null,
      run_id: runId, parser_version: PARSER_VERSION,
    });
  }
  return rows;
}

/** METAR remark "PK WND dddff(f)/hhmm" or "/mm": the strongest gust since the last report, in knots, with its time.
 *  Returns { dir, kt, time } or null. The time is UTC; hhmm names the day of the report or the day before, mm only
 *  names the hour of the report or the hour before. Never invents a time: a peak later than the report is rolled back. */
export function parsePkWnd(raw, obsIso) {
  const m = /\bPK WND (\d{3})(\d{2,3})\/(\d{2})?(\d{2})\b/.exec(String(raw ?? ""));
  if (!m) return null;
  const obs = new Date(obsIso);
  if (Number.isNaN(obs.getTime())) return null;
  const dir = Number(m[1]), kt = Number(m[2]), hh = m[3] === undefined ? null : Number(m[3]), mm = Number(m[4]);
  if (dir > 360 || mm > 59 || (hh !== null && hh > 23) || kt < 1 || kt > 250) throw new Error(`implausible PK WND "${m[0]}"`);
  let t = new Date(Date.UTC(obs.getUTCFullYear(), obs.getUTCMonth(), obs.getUTCDate(), hh ?? obs.getUTCHours(), mm));
  if (t.getTime() > obs.getTime() + 60e3) t = new Date(t.getTime() - (hh === null ? 3600e3 : 86400e3));
  return { dir, kt, time: t.toISOString() };
}

/** One NWS observation feature → rows. The period is not stated by NWS, so period_label is "obs". */
export function nwsRows(f, station, ctx) {
  const { fetchedAt, runId } = ctx;
  const p = f.properties ?? {};
  const end = new Date(p.timestamp);
  if (Number.isNaN(end.getTime())) throw new Error(`nws observation without timestamp at ${station.id}`);
  const rows = [];
  for (const [field, variable, isSpeed] of [["windSpeed", "wind_speed_mean", true], ["windGust", "wind_gust_max", true], ["windDirection", "wind_dir_mean", false]]) {
    let v = num(p[field]?.value);
    if (v === null) continue;
    if (isSpeed) { v = Number(toKmh(v, p[field].unitCode).toFixed(2)); if (v < 0 || v > 400) { reject(ctx, `implausible ${variable} ${v} at ${station.id}`, { station: `nws:${station.id}`, variable, end: end.toISOString() }); continue; } }
    rows.push({
      source: "wind-obs", kind: "observation", resort_id: null, tier: null, station_id: `nws:${station.id}`, lat: station.lat ?? null, lon: station.lon ?? null,
      elevation_m: station.elev != null ? Math.round(station.elev) : null,
      fetched_at: fetchedAt, valid_start: end.toISOString(), valid_end: end.toISOString(), period_label: "obs",
      variable, value: v, unit: isSpeed ? "km/h" : "deg", model: "nws", value_text: station.name ?? null,
      run_id: runId, parser_version: PARSER_VERSION,
    });
  }
  // Peak wind from the METAR remark (airport stations): a different definition from windGust, so its own variable.
  const pk = parsePkWnd(p.rawMessage, end.toISOString());
  if (pk) rows.push({
    source: "wind-obs", kind: "observation", resort_id: null, tier: null, station_id: `nws:${station.id}`, lat: station.lat ?? null, lon: station.lon ?? null,
    elevation_m: station.elev != null ? Math.round(station.elev) : null,
    fetched_at: fetchedAt, valid_start: pk.time, valid_end: pk.time, period_label: "pk-wnd",
    variable: "wind_peak_gust", value: Number(toKmh(pk.kt, "kt").toFixed(2)), unit: "km/h", model: "nws", value_text: station.name ?? null,
    run_id: runId, parser_version: PARSER_VERSION,
  });
  return rows;
}

export const getJson = (url, stats, net = {}) => fetchRetry(url, { headers: { Accept: "application/geo+json, application/json" }, json: true, stats, ...net });

/** One resort's window. A response as full as SWOB_LIMIT is cut off (the 0.9° boxes around Cypress and Mont-Sainte-Anne hit it on
 *  2026-12-18, which before this check was silent), so the window is halved and each half asked for, down to MIN_SPLIT_H.
 *  Still full at that size: loud ("truncated"). Returns [{text, json, t0, t1}] covering [t0, t1]. */
export async function swobWindow(base, t0, t1, id, stats, net) {
  const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
  const { text, json } = await getJson(`${base}&datetime=${iso(t0)}/${iso(t1)}`, stats, net);
  const got = json.features?.length ?? 0, matched = Number(json.numberMatched);
  // OGC API Features: numberMatched is the true count when the server states it; the full-page test is the fallback.
  const cut = Number.isFinite(matched) && json.numberMatched !== null && json.numberMatched !== undefined ? matched > got : got >= SWOB_LIMIT;
  if (!cut) return [{ text, json, t0, t1 }];
  if (t1 - t0 <= MIN_SPLIT_H * HOUR) throw new FetchError(`${SWOB} (${id})`, "truncated", `${got} of ${Number.isFinite(matched) ? matched : "?"} features even for ${iso(t0)}/${iso(t1)}: paginate`, { attempts: 1 });
  const mid = Math.floor((t0 + t1) / 2000) * 1000;
  return [...await swobWindow(base, t0, mid, id, stats, net), ...await swobWindow(base, mid, t1, id, stats, net)];
}

/** The windows one resort needs, oldest first: normally the last WINDOW_H; after missed runs back to
 *  (covered_until - 1 h), in WINDOW_H chunks, never further than CATCHUP_MAX_H. `lost` is the part older than that. */
export function eccWindows(nowMs, coveredUntil) {
  let from = nowMs - WINDOW_H * HOUR, lost = null;
  if (coveredUntil != null) {
    const c = Date.parse(coveredUntil);
    if (Number.isFinite(c)) from = Math.min(from, c - HOUR);
  }
  const floor = nowMs - CATCHUP_MAX_H * HOUR;
  if (from < floor) { if (coveredUntil != null && Number.isFinite(Date.parse(coveredUntil)) && Date.parse(coveredUntil) < floor) lost = [Date.parse(coveredUntil), floor]; from = floor; }
  const out = [];
  for (let t = from; t < nowMs; t += WINDOW_H * HOUR) out.push([t, Math.min(t + WINDOW_H * HOUR, nowMs)]);
  return { windows: out, lost };
}

/** Decide what a failed resort query means. coveredUntil is the end of the last window known to be archived (null: unknown).
 *  Returns { hard, text }. Hard (fails the run): not a network problem, an unknown baseline, a gap longer than GRACE_H, or data lost for good. */
export function judgeGap({ id, err, coveredUntil, windowFrom, windowTo }) {
  const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
  const window = `${iso(windowFrom)}/${iso(windowTo)}`;
  if (!err.transient) return { hard: true, text: `eccc ${id}: ${err.kind} (not a network blip) for ${window}: ${err.message}` };
  const c = coveredUntil == null ? NaN : Date.parse(coveredUntil);
  if (!Number.isFinite(c)) return { hard: true, text: `eccc ${id}: ${err.kind} for ${window}; no record of when ${id} was last archived, so the gap cannot be shown to be short: ${err.message}` };
  const gapH = (windowTo - c) / HOUR;
  const recoverUntil = iso(c + CATCHUP_MAX_H * HOUR);
  if (gapH > CATCHUP_MAX_H) return { hard: true, text: `eccc ${id}: LOST for good: nothing archived since ${iso(c)} (${gapH.toFixed(1)} h), the catch-up reaches only ${CATCHUP_MAX_H} h back; ${err.kind}: ${err.message}` };
  if (gapH > GRACE_H) return { hard: true, text: `eccc ${id}: ${gapH.toFixed(1)} h uncovered since ${iso(c)} (${err.kind}); still recoverable by the next successful run until ${recoverUntil}: ${err.message}` };
  return { hard: false, text: `eccc ${id}: ${err.kind}; ${gapH.toFixed(1)} h uncovered since ${iso(c)}, window ${window} is re-taken by the next run (catch-up reaches back to ${recoverUntil}): ${err.message}` };
}

/** state: { eccc: { <resortId>: ISO time up to which that resort's SWOB data is archived } } or null when unknown.
 *  Returns, besides the old fields, state (the same, advanced only over windows that were really fetched), warnings (gaps
 *  inside GRACE_H that the next run re-takes), netStats and maxFeatures (how close a query came to SWOB_LIMIT). */
export async function collect({ resorts, sink: sinkIn, rawDir, fetchedAt, runId, log, state = null, net = {}, deadline = Infinity, root = new URL("../..", import.meta.url).pathname }) {
  // The same station sits in several resorts' boxes and in overlapping windows: write each observation once per run.
  // (Across runs the overlap still repeats rows; readers dedupe on station_id + variable + valid_end + period_label, see the state doc.)
  let sink; const written = new Set(), rawSink = sinkIn;
  sink = { ...rawSink, write: (row) => {
    if (row.kind === "observation") { const k = `${row.station_id}|${row.variable}|${row.valid_end}|${row.period_label}`; if (written.has(k)) return; written.add(k); }
    rawSink.write(row);
  } };
  const failures = [], warnings = [], stats = {}, stateOut = { version: 1, eccc: { ...(state?.eccc ?? {}) } };
  const now = Date.parse(fetchedAt), iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
  const from = iso(now - WINDOW_H * 3600e3), to = iso(now);   // NWS keeps the plain 6 h window
  let rows = 0, extraRows = 0, extraFails = 0, ecStations = new Set(), ecQueries = 0, ecOk = 0, maxFeatures = 0, consecutive = 0, tripped = false, recovered = [];

  // Speeds per station and variable. Readings are sets of times, so overlapping windows and neighbouring resort boxes count once.
  const speeds = new Map(), badMsg = new Map();   // station → Map(variable → {good, bad}); station → {msg, near}
  const tally = (station, variable) => {
    const m = speeds.get(station) ?? speeds.set(station, new Map()).get(station);
    return m.get(variable) ?? m.set(variable, { good: new Set(), bad: new Set() }).get(variable);
  };
  const onReject = (near) => (msg, { station, variable, end }) => { tally(station, variable).bad.add(end); if (!badMsg.has(station)) badMsg.set(station, { msg, near }); };
  const countSpeed = (row) => { if (row.unit === "km/h") tally(row.station_id, row.variable).good.add(row.valid_end); };

  // --- ECCC: one box query per Canadian resort and WINDOW_H window, stations then picked by distance.
  for (const r of resorts.filter((x) => x.region === "Canada")) {
    const c = coordsOf(r); if (!c) continue;
    ecQueries++;
    const prev = state?.eccc?.[r.id] ?? null;
    const { windows, lost } = eccWindows(now, prev);
    if (lost) { const t = `eccc ${r.id}: LOST for good: nothing archived ${iso(lost[0])} to ${iso(lost[1])}, older than the ${CATCHUP_MAX_H} h catch-up`; failures.push(t); log(`  ✗ wind-obs ${t}`); }
    const d = 0.45, bbox = [c[1] - d, c[0] - d, c[1] + d, c[0] + d].join(",");
    let covered = prev, err = null, wFrom = windows[0]?.[0];
    if (tripped || Date.now() > deadline) err = new FetchError(`${SWOB} (${r.id})`, "network", tripped ? `not tried: ${BREAKER} resort queries in a row failed, ECCC looks down` : "not tried: the run's time budget is used up", { attempts: 0 });
    else for (const [i, [t0, t1]] of windows.entries()) {
      try {
        const pieces = await swobWindow(`${SWOB}?f=json&limit=${SWOB_LIMIT}&bbox=${bbox}`, t0, t1, r.id, stats, net);
        for (const pc of pieces) maxFeatures = Math.max(maxFeatures, pc.json.features?.length ?? 0);
        if (pieces.length > 1) { stats.window_splits = (stats.window_splits ?? 0) + pieces.length - 1; log(`  wind-obs eccc ${r.id}: ${iso(t0)}/${iso(t1)} was over the ${SWOB_LIMIT}-item limit, fetched as ${pieces.length} sub-windows`); }
        for (const pc of pieces) await saveRaw(`${rawDir}/eccc-${r.id}${i === 0 && windows.length === 1 && pieces.length === 1 ? "" : `-${iso(pc.t0).replace(/[-:]/g, "")}`}.json.gz`, pc.text);
        const seen = new Set();
        const features = pieces.flatMap((pc) => pc.json.features ?? []).filter((f) => { const k = f.id ?? `${f.properties?.["msc_id-value"]}|${f.properties?.["date_tm-value"]}`; if (seen.has(k)) return false; seen.add(k); return true; });
        for (const f of features) {
          const g = f.geometry?.coordinates; if (!g) continue;
          const dist = km(c, [g[1], g[0]]);
          if (dist > RADIUS_KM) continue;
          const ctx = { fetchedAt, runId, onReject: onReject(r.id) };
          for (const row of swobRows(f, ctx)) {
            countSpeed(row);
            if (!ecStations.has(row.station_id)) { ecStations.add(row.station_id); }
            sink.write(row); rows++;
          }
          try { for (const row of swobExtraRows(f, ctx)) { countSpeed(row); ecStations.add(row.station_id); sink.write(row); rows++; extraRows++; } }
          catch (e) { extraFails++; failures.push(`eccc-extra ${r.id}: ${e.message}`); log(`  ✗ wind-obs eccc extra fields ${r.id} — ${e.message}`); }
          const id = `eccc:${f.properties?.["msc_id-value"]}`;
          if (!ecStations.has(`map:${r.id}:${id}`)) {
            ecStations.add(`map:${r.id}:${id}`);
            sink.write({ source: "wind-obs", kind: "mapping", resort_id: r.id, station_id: id, lat: g[1], lon: g[0], elevation_m: num(f.properties?.["stn_elev-value"]) !== null ? Math.round(num(f.properties["stn_elev-value"])) : null,
              fetched_at: fetchedAt, variable: "candidate_distance", value: Number(dist.toFixed(2)), unit: "km", value_text: f.properties?.["stn_nam-value"] ?? null, model: "eccc-swob", run_id: runId, parser_version: PARSER_VERSION });
          }
        }
        covered = iso(t1);
      } catch (e) { err = e instanceof FetchError ? e : new FetchError(`${SWOB} (${r.id})`, "parse", e.message, { attempts: 1 }); wFrom = t0; break; }
    }
    if (!err) {
      ecOk++; consecutive = 0; stateOut.eccc[r.id] = covered;
      if (prev && windows.length > 1) recovered.push(`${r.id} (re-took ${windows.length * WINDOW_H} h since ${prev})`);
    } else {
      if (covered && covered !== prev) stateOut.eccc[r.id] = covered;   // earlier chunks did land
      if (err.transient && err.attempts > 0) consecutive++;
      if (consecutive >= BREAKER && !tripped) { tripped = true; log(`  ! wind-obs: ${BREAKER} ECCC queries in a row failed; the rest are not tried this run`); }
      const j = judgeGap({ id: r.id, err, coveredUntil: covered, windowFrom: wFrom ?? now - WINDOW_H * HOUR, windowTo: now });
      (j.hard ? failures : warnings).push(j.text);
      log(`  ${j.hard ? "✗" : "…"} wind-obs ${j.text}`);
    }
    if (!tripped) await sleep(200);
  }

  // --- NWS: the curated station list. One request per distinct station.
  const list = JSON.parse(await readFile(`${root}src/data/wind-stations.json`, "utf8")).nws;
  const stations = new Map(), resortsOf = new Map();
  for (const [resort, ss] of Object.entries(list)) for (const s of ss) { stations.set(s.id, s); (resortsOf.get(s.id) ?? resortsOf.set(s.id, []).get(s.id)).push([resort, s.km]); }
  const newestGust = new Map();   // summit id → time of its newest gust row
  let nwsOk = 0, nwsTried = 0, nwsEmpty = 0, nwsRaw = 0, nwsPk = 0, nwsFeats = 0;
  let nwsConsecutive = 0, nwsTripped = false;
  const wrongPlace = [];
  for (const [id, s] of stations) {
    nwsTried++;
    if (nwsTripped || Date.now() > deadline) { failures.push(`nws ${id}: not tried (${nwsTripped ? `${BREAKER + 2} stations in a row failed, api.weather.gov looks down` : "time budget used up"})`); continue; }
    try {
      const { text, json } = await getJson(`${NWS}/stations/${id}/observations?start=${from}&end=${to}&limit=100`, stats, net);
      await saveRaw(`${rawDir}/nws-${id}.json.gz`, text);
      const feats = json.features ?? [];
      if (!feats.length) nwsEmpty++;
      // lat/lon in the list is IEM's position of the station; NWS must agree, or neither its rows nor its mapping is written
      const far = s.lat == null ? undefined : feats.map((f) => f.geometry?.coordinates).find((g) => g && km([s.lat, s.lon], [g[1], g[0]]) > POS_MAX_KM);
      if (far) {
        const t = `nws ${id}: NWS position is ${km([s.lat, s.lon], [far[1], far[0]]).toFixed(1)} km from the listed (IEM) one; station rejected, fix src/data/wind-stations.json`;
        wrongPlace.push(id); failures.push(t); log(`  ✗ wind-obs ${t}`);
        await sleep(150); continue;
      }
      for (const f of feats) {
        nwsFeats++;
        const raw = String(f.properties?.rawMessage ?? "");
        if (raw.trim()) nwsRaw++;
        if (/\bPK WND\b/.test(raw)) nwsPk++;
        const g = f.geometry?.coordinates;
        const st = { ...s, lat: g?.[1] ?? null, lon: g?.[0] ?? null };
        for (const row of nwsRows(f, st, { fetchedAt, runId, onReject: onReject(null) })) {
          countSpeed(row); sink.write(row); rows++;
          if (row.variable === "wind_gust_max" && SUMMIT_WATCH.includes(id) && !(Date.parse(row.valid_end) <= Date.parse(newestGust.get(id)))) newestGust.set(id, row.valid_end);
        }
      }
      for (const [resort, dist] of resortsOf.get(id)) sink.write({ source: "wind-obs", kind: "mapping", resort_id: resort, station_id: `nws:${id}`, elevation_m: s.elev != null ? Math.round(s.elev) : null,
        fetched_at: fetchedAt, variable: "candidate_distance", value: dist, unit: "km", value_text: s.name, model: "nws", run_id: runId, parser_version: PARSER_VERSION });
      nwsOk++; nwsConsecutive = 0;
    } catch (e) {
      failures.push(`nws ${id}: ${e.message}`); log(`  ✗ wind-obs nws ${id} — ${e.message}`);
      if (e.transient && ++nwsConsecutive >= BREAKER + 2) nwsTripped = true;
    }
    await sleep(150);
  }
  const rejected = [];
  let badShare = false;
  for (const [station, { msg, near }] of badMsg) {
    const tallies = speeds.get(station), where = `${station}${near ? ` (near ${near})` : ""}`;
    const dropped = [...tallies.values()].reduce((n, t) => n + t.bad.size, 0);
    const t = `${where}: ${dropped} impossible speed value(s) dropped, e.g. ${msg}`;
    rejected.push(t); log(`  ! wind-obs ${t}`);
    const why = badStation(tallies);
    if (why) { badShare = true; failures.push(`${station.split(":")[0]}-bad-values ${where}: ${why}: check the sensor or units`); }
  }
  for (const network of ["eccc", "nws"]) {
    const why = badStation(networkTallies(speeds, network));
    if (!why) continue;
    const t = `${network}-bad-values all stations together: ${why}: check the feed or units`;
    badShare = true; failures.push(t); log(`  ✗ wind-obs ${t}`);
  }
  const summits = summitStatus(state?.summits, newestGust, fetchedAt);
  stateOut.summits = summits.times;
  for (const [id, x] of Object.entries(summits.status)) if (x.quiet) log(`  ! wind-obs summit station ${id}: no gust row since ${x.since}`);
  const ecCount = [...ecStations].filter((x) => x.startsWith("eccc:")).length;
  log(`wind-obs: network ${JSON.stringify(stats)} (retries = waits before a retry, recovered = served after a failure, gave_up = requests that used all tries); fullest ECCC response ${maxFeatures}/${SWOB_LIMIT} features`);
  if (recovered.length) log(`wind-obs: CAUGHT UP after missed runs: ${recovered.join(", ")}`);
  log(`wind-obs: eccc ${ecOk}/${ecQueries} resort queries, ${ecCount} stations; nws ${nwsOk}/${nwsTried} stations (${nwsEmpty} with nothing in ${WINDOW_H} h); ${rows} rows`);
  // Loud about the partner fields: they are the stations nearest lift height. Zero rows means ECCC renamed them; failures mean a bad unit.
  log(`wind-obs: eccc partner/gust fields ${extraRows} rows, ${extraFails} features failed`);
  if (extraRows === 0 || extraFails > 0) log(`::warning title=wind-obs partner fields::${extraRows} rows, ${extraFails} failed features: check SWOB_EXTRA_FIELDS`);
  // Loud about the peak-wind remark: if NWS stops sending rawMessage, wind_peak_gust silently stops. Say how many carried it.
  log(`wind-obs: nws raw METAR text on ${nwsRaw}/${nwsFeats} observations, ${nwsPk} with a PK WND remark`);
  // Loud about ECCC: a resort is a hard failure unless its gap is a short network blip the next run re-takes (see judgeGap).
  // The old "80 % of queries" rule is gone: one uncovered resort with an unrecoverable window must fail the run, 19 good ones do not excuse it.
  const eccHard = failures.filter((f) => f.startsWith("eccc "));
  const ok = !badShare && ecQueries > 0 && eccHard.length === 0 && (ecOk === 0 || ecCount > 0) && nwsTried > 0 && nwsOk / nwsTried >= 0.8 && wrongPlace.length === 0 && rows > 0;
  return { ok, rows, eccc_stations: ecCount, nws_stations: nwsOk, failures, warnings, rejected, recovered, summits: summits.status, netStats: stats, maxFeatures, state: stateOut };
}
