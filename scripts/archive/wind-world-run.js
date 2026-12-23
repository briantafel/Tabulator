#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * Runner for scripts/archive/wind-world.js.
 *   node scripts/archive/wind-world-run.js <workDir>      WW_MODE = live | backfill | stations | report
 *
 *   WW_NET      comma list of networks, or "all"      WW_STATION  only these station keys or ids (small dry runs)
 *   WW_FROM     backfill start (2020-10-01)           WW_TO       backfill end (now)
 *   WW_DRY      "true": fetch and parse, write parquet locally, upload nothing, no markers, no state
 *   WW_HOURS    time budget (5.4)                     WW_LOCAL_BUCKET  a directory instead of R2 (tests)
 *
 * live: each station from 3 h before its last archived value (first run 48 h; a longer gap is re-taken as far as the
 *   source keeps it and reported). State (wind-world-state/live.json) advances only after the rows are uploaded.
 * backfill: newest winter first (Oct-Sep), only whole calendar months that have ended. A marker
 *   backfill/done/windworld-<net>-<station>-<yyyy-mm>.json per station-month, written after its rows are uploaded; a journal
 *   (backfill/pending/) lets a killed run be completed without loading anything twice. A failed month has no marker and is
 *   listed; the run exits 1. A month with over 5 % of readings out of range fails; an all-zero month is marked dead.
 *   A month with no rows is marked `empty` and listed (WW_RETRY_EMPTY=true asks again); a network-winter with no rows at all
 *   fails and marks nothing.
 * ------------------------------------------------------------------ */
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rowSink, sleep } from "./common.js";
import { statsOf, summaryTable, winterOf } from "./wind-backfill.js";
import { HISTORY_FROM, MAX_REJECT, NETWORKS, PARSER_VERSION, PRIORITY, Refused, deadSensor, listHash, loadStations, makeHttp, monthOf, rejectShare, selectStations, stationId, stationKey, topHeights, worldResorts } from "./wind-world.js";

const root = new URL("../..", import.meta.url).pathname;
const HOUR = 3600e3, DAY = 864e5;
const FLUSH_ROWS = 600000;
const log = (s) => console.error(s);
const iso = (t) => new Date(t).toISOString();
const summary = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`); };

/** Unique per run AND per re-run of the same run, so a re-run can never overwrite a file already loaded. */
export const makeRunId = (mode, now, env) => `windworld-${mode}-${iso(now).slice(0, 19).replace(/:/g, "")}Z-${env.GITHUB_RUN_ID ?? "local"}-a${env.GITHUB_RUN_ATTEMPT ?? "1"}`;

// ---- bucket -------------------------------------------------------------------------------------------------------

export function makeBucket(env = process.env) {
  const local = env.WW_LOCAL_BUCKET;
  if (!local && !(env.R2_BUCKET && env.R2_ACCOUNT_ID)) return null;
  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, base = `s3://${env.R2_BUCKET}`;
  const aws = (...a) => execFileSync("aws", [...a, "--endpoint-url", endpoint], { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] });
  const retry = (what, fn) => {
    for (let i = 1; ; i++) {
      try { return fn(); } catch (e) { if (i >= 3) throw new Error(`${what} failed 3 times: ${String(e.stderr || e.message).slice(0, 300)}`); log(`  . ${what} failed (try ${i}/3), retrying`); execFileSync("sleep", [String(5 * i)]); }
    }
  };
  return {
    upload(path, key, recursive = false) {
      if (local) { const d = join(local, key); mkdirSync(recursive ? d : dirname(d), { recursive: true }); cpSync(path, d, { recursive }); return; }
      retry(`upload of ${key}`, () => aws("s3", "cp", path, `${base}/${key}`, "--only-show-errors", ...(recursive ? ["--recursive"] : [])));
    },
    /** Many markers in one call (the CLI uploads them in parallel): one call each would take hours. */
    uploadMarkers(markers, work) {
      const dir = join(work, "marker-batch");
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
      for (const m of markers) writeFileSync(join(dir, `${m.key}.json`), JSON.stringify(m));
      this.upload(dir, "backfill/done", true);
    },
    /** File names under backfill/done/ that start with `prefix`. An empty listing is fine; a failed one throws. */
    list(prefix) {
      if (local) { const d = join(local, "backfill/done"); return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith(prefix)) : []; }
      return retry(`listing of ${prefix}`, () => {
        try { return aws("s3", "ls", `${base}/backfill/done/${prefix}`).split("\n").map((l) => l.trim().split(/\s+/).pop()).filter((f) => f?.endsWith(".json")); }
        catch (e) { if (e.status === 1 && !String(e.stderr ?? "").trim()) return []; throw e; }   // `s3 ls` exits 1, silently, when nothing matches
      });
    },
    exists(key) {
      if (local) return existsSync(join(local, key));
      try { aws("s3api", "head-object", "--bucket", env.R2_BUCKET, "--key", key); return true; }
      catch (e) { if (/\(404\)|Not Found/i.test(String(e.stderr))) return false; throw new Error(`cannot check ${key}: ${String(e.stderr || e.message).slice(0, 300)}`); }
    },
    /** Journals of flushes (backfill/pending/): {files: {month: key}, markers: [...]}. */
    pending(work) {
      const dir = join(work, "pending");
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
      if (local) { if (existsSync(join(local, "backfill/pending"))) cpSync(join(local, "backfill/pending"), dir, { recursive: true }); }
      else retry("journal download", () => aws("s3", "sync", `${base}/backfill/pending/`, dir, "--exclude", "*", "--include", "windworld-*", "--only-show-errors"));
      return readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
    },
    /** All markers with the prefix, downloaded at once: {fileName: object}. */
    markers(prefix, work) {
      const dir = join(work, "markers");
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
      if (local) { for (const f of this.list(prefix)) cpSync(join(local, "backfill/done", f), join(dir, f)); }
      else retry("marker download", () => aws("s3", "sync", `${base}/backfill/done/`, dir, "--exclude", "*", "--include", `${prefix}*`, "--only-show-errors"));
      return Object.fromEntries(readdirSync(dir).map((f) => [f, JSON.parse(readFileSync(join(dir, f), "utf8"))]));
    },
    /** A JSON object, or null when the key does not exist. Any other failure throws: unknown is not "no state". */
    readJson(key, work) {
      const path = join(work, "read.json");
      if (local) return existsSync(join(local, key)) ? JSON.parse(readFileSync(join(local, key), "utf8")) : null;
      try { aws("s3", "cp", `${base}/${key}`, path, "--only-show-errors"); }
      catch (e) { if (/\(404\)|Not Found|does not exist/i.test(String(e.stderr))) return null; throw new Error(`cannot read ${key}: ${String(e.stderr || e.message).slice(0, 300)}`); }
      return JSON.parse(readFileSync(path, "utf8"));
    },
  };
}

// ---- writing ------------------------------------------------------------------------------------------------------

const fileKey = (month, name) => `archive/source=wind-obs/month=${month}/${name}.parquet`;

/** Buffers rows and writes one parquet file per month. For a backfill, a journal of the files and markers goes up BEFORE the
 *  data and the done markers after it: a run killed in between is completed from the journal (finishPending), so a
 *  station-month whose file landed is never loaded a second time. */
export function makeWriter({ work, runId, bucket, dry, rawDir }) {
  let months = new Map(), pending = 0, markers = [], part = 0;
  const totals = { rows: 0, files: 0 };
  const put = (obj, key) => { const p = join(work, "put.json"); writeFileSync(p, JSON.stringify(obj)); bucket.upload(p, key); };
  async function flush() {
    part++;
    const dir = join(work, "flush"), name = `${runId}-p${part}`;
    rmSync(dir, { recursive: true, force: true });
    for (const [month, rows] of months) {
      const d = join(dir, month);
      const sink = await rowSink(join(d, "rows", "wind-obs.ndjson.gz"));
      for (const r of rows) sink.write(r);
      await sink.close();
      execFileSync("python3", [join(root, "scripts/archive/to_parquet.py"), join(d, "rows"), join(dir, "pq"), name, month], { stdio: ["ignore", "ignore", "inherit"] });
      totals.files++;
    }
    if (!dry) {
      if (markers.length) put({ files: Object.fromEntries([...months.keys()].map((m) => [m, fileKey(m, name)])), markers }, `backfill/pending/${name}.json`);
      // raw first: a marker must never exist without the raw copy behind its rows
      if (existsSync(rawDir)) { bucket.upload(rawDir, `raw/source=wind-obs/world/${runId}/p${part}`, true); rmSync(rawDir, { recursive: true, force: true }); }
      if (months.size) bucket.upload(join(dir, "pq"), "archive", true);
      if (markers.length) bucket.uploadMarkers(markers, work);
      rmSync(dir, { recursive: true, force: true });
    }
    months = new Map(); pending = 0; markers = [];
  }
  return {
    totals, flush,
    /** rows and the markers they complete arrive together, so both are in the same flush. */
    async add(rows, done = []) {
      for (const r of rows) {
        const m = monthOf(r.valid_end ?? r.fetched_at);
        (months.get(m) ?? months.set(m, []).get(m)).push(r);
      }
      pending += rows.length; totals.rows += rows.length;
      markers.push(...done);
      if (pending >= FLUSH_ROWS) await flush();
    },
  };
}

/** Write the markers an interrupted flush did not get to, for the files that are really there. Returns how many. */
export function finishPending(bucket, done, work, say = log) {
  const late = [], there = new Map();
  const landed = (key) => there.get(key) ?? there.set(key, bucket.exists(key)).get(key);
  for (const j of bucket.pending(work)) {
    for (const m of j.markers) {
      if (done[`${m.key}.json`]) continue;
      if (m.rows && !(m.months ?? [m.month]).every((x) => landed(j.files[x]))) continue;   // its file never landed: it is loaded again
      done[`${m.key}.json`] = m; late.push(m);
    }
  }
  if (late.length) { bucket.uploadMarkers(late, work); say(`finished ${late.length} markers left over from an interrupted run`); }
  return late.length;
}

function mappingRows(stations, fetchedAt, runId) {
  return stations.flatMap((s) => s.resorts.flatMap(([resort, dist, dz]) => [["candidate_distance", dist, "km"], ["candidate_elev_vs_top", dz, "m"]]
    .filter(([, v]) => v !== null)
    .map(([variable, value, unit]) => ({ source: "wind-obs", kind: "mapping", resort_id: resort, station_id: s.station_id, lat: s.lat, lon: s.lon, elevation_m: s.elev ?? null, fetched_at: fetchedAt, valid_end: fetchedAt,
      variable, value, unit, value_text: s.name ?? null, model: s.net, run_id: runId, parser_version: PARSER_VERSION }))));
}

// ---- which networks and stations ----------------------------------------------------------------------------------

export function chooseNets(spec, env = process.env, want = () => true) {
  const names = !spec || spec === "all" ? PRIORITY.filter((n) => want(NETWORKS[n])) : spec.split(",").map((s) => s.trim());
  const nets = [], skipped = [];
  for (const n of names) {
    const net = NETWORKS[n];
    if (!net) throw new Error(`unknown network "${n}" (known: ${PRIORITY.join(", ")})`);
    if (!want(net)) throw new Error(`network ${n} has no ${env.WW_MODE} mode`);
    if (net.key && !env[net.key]) { if (spec && spec !== "all") throw new Error(`${n} needs the secret ${net.key}`); skipped.push(`${n}: skipped, secret ${net.key} is not set`); }
    else nets.push(n);
  }
  return { nets, skipped };
}
const onlyStations = (list, spec) => {
  if (!spec) return list;
  const want = new Set(spec.split(",").map((s) => s.trim()));
  const out = list.filter((s) => want.has(s.station_id) || want.has(stationKey(s)) || want.has(String(s.id)));
  if (!out.length) throw new Error(`WW_STATION=${spec} matches no station in the list`);
  return out;
};

// ---- live ---------------------------------------------------------------------------------------------------------

const OVERLAP_H = 3, LATE_VAR_H = 24, SILENT_H = 48;
const retentionH = (net) => net.retentionH ?? 7 * 24;
/** Start of the window to ask for. `last` = {variable: iso}, the newest value archived per variable. Normally 3 h before the
 *  newest one; further back (up to 24 h) when one variable is behind (a gust posted late); never past what the source keeps. */
export const liveFrom = (net, last, now) => {
  const times = Object.values(last ?? {}).map((t) => Date.parse(t));
  if (!times.length) return now - (net.firstH ?? 48) * HOUR;
  const newest = Math.max(...times), oldest = Math.min(...times);
  return Math.max(Math.min(newest - OVERLAP_H * HOUR, Math.max(oldest, newest - LATE_VAR_H * HOUR)), now - retentionH(net) * HOUR);
};

/** state: stations {id: newest archived}, last {id: {variable: newest}}, since {id: first row the live pull ever wrote},
 *  gaps [{id, after, before}] = periods the live pull can no longer get (backfill refills them). */
export async function runLive({ nets, stations, state, now, ctx, writer, say = log }) {
  const next = structuredClone(state), failures = [], notes = [];
  for (const k of ["stations", "last", "since"]) next[k] ??= {};
  next.gaps ??= [];
  for (const n of nets) {
    const net = NETWORKS[n];
    const list = stations.filter((s) => s.net === n);
    let streak = 0, rowsN = 0, okN = 0, skippedN = 0, askedN = 0, gotN = 0;
    for (const group of list.length ? net.groups(list, "live") : []) {
      const ids = group.map((s) => s.station_id);
      const due = group.filter((s) => !next.stations[s.station_id] || Date.parse(next.stations[s.station_id]) < now - HOUR);
      if (!due.length) { skippedN += group.length; continue; }
      const from = Math.min(...group.map((s) => liveFrom(net, next.last[s.station_id], now)));
      try {
        const key = `${n}:${ids[0]}`, stamp = net.stamp ? await net.stamp(group, ctx) : null;
        if (stamp && next.stamps?.[key] === stamp) { skippedN += group.length; say(`  ${n} ${ids.length} stations: source file unchanged since the last run (${stamp}), not downloaded`); continue; }
        const got = await net.fetch(group, { ...ctx, fromMs: from, toMs: now });
        askedN += group.length; gotN += got.rows.length;
        const byStation = new Map();
        for (const r of got.rows) (byStation.get(r.station_id) ?? byStation.set(r.station_id, []).get(r.station_id)).push(r);
        for (const [id, rows] of byStation) {
          // the overlap is asked for (late posts), but a period already archived for that variable is never written again,
          // and nothing from before the first live row is written (that side belongs to the backfill)
          const last = next.last[id] ?? {}, since = next.since[id], newest = next.stations[id];
          const fresh = rows.filter((r) => (!last[r.variable] || r.valid_end > last[r.variable]) && (!since || r.valid_end >= since));
          if (!fresh.length) continue;
          const bad = got.rejected.filter((x) => x.startsWith(`${id} `)).length, good = fresh.filter((r) => /^wind_(speed|gust)/.test(r.variable)).length;
          if (bad / (bad + good) > MAX_REJECT) { failures.push(`${n} ${id}: ${bad} of ${bad + good} readings out of range: not written`); continue; }
          if (deadSensor(fresh)) { notes.push(`${id}: only zeros and no gust in this pull (dead sensor?): not written`); continue; }
          await writer.add(fresh);
          rowsN += fresh.length;
          const times = fresh.map((r) => r.valid_end).sort();
          // the window could not reach back to what was archived last: that stretch is a gap for the backfill to refill
          if (newest && Date.parse(newest) < from) {
            next.gaps.push({ id, after: newest, before: times[0] });
            notes.push(`${id}: GAP ${newest} to ${times[0]} is older than the live pull can reach; recorded, mode=backfill refills it`);
          }
          const seen = (next.last[id] = { ...last });
          for (const r of fresh) if (!seen[r.variable] || r.valid_end > seen[r.variable]) seen[r.variable] = r.valid_end;
          if (!newest || times.at(-1) > newest) next.stations[id] = times.at(-1);
          next.since[id] ??= times[0];
        }
        okN += group.length; streak = 0;
        if (stamp) (next.stamps ??= {})[key] = stamp;
        if (got.rejected.length) notes.push(`${n}: ${got.rejected.length} values out of range not written, e.g. ${got.rejected[0]}`);
      } catch (e) {
        failures.push(`${n} ${ids.join(",")}: ${e.message}`);
        say(`  ✗ ${n} ${ids.join(",")}: ${e.message}`);
        if (e instanceof Refused || ++streak >= 3) { failures.push(`${n}: stopped for this run (${e instanceof Refused ? "access refused" : "3 failures in a row"})`); break; }
      }
    }
    // empty answers are loud: a whole network with nothing, and every station with nothing new for two days
    if (askedN && !gotN) failures.push(`${n}: ${askedN} stations asked, 0 rows returned by any of them`);
    // never answered counts too: the first window is at least 48 h long
    const silent = list.filter((s) => !next.stations[s.station_id] || now - Date.parse(next.stations[s.station_id]) > SILENT_H * HOUR);
    if (silent.length) notes.unshift(`${n}: ${silent.length} of ${list.length} stations silent for over ${SILENT_H} h: ${silent.map((s) => `${s.station_id} (${next.stations[s.station_id] ? `last ${next.stations[s.station_id]}` : "never answered"})`).join(", ")}`);
    if (list.length && silent.length === list.length && !failures.some((f) => f.startsWith(n))) failures.push(`${n}: every station has had nothing new for over ${SILENT_H} h${skippedN ? " (source file unchanged)" : ""}`);
    say(`${n}: ${okN}/${list.length} stations fetched, ${skippedN} already current or unchanged, ${rowsN} rows`);
  }
  return { state: next, failures, notes };
}

// ---- backfill -----------------------------------------------------------------------------------------------------

const monthStart = (t) => Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), 1);
const nextMonth = (t) => Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth() + 1, 1);
/** Days after a month ends before it counts as finished: the slow sources post late. */
export const SETTLE_DAYS = 5;
/** The end of the last month that may be backfilled (and marked done) at `now`. */
export const lastFinished = (now) => monthStart(now - SETTLE_DAYS * DAY);

/** Whole calendar months in [from, to), grouped into Oct-Sep winters, newest winter first. */
export function winters(fromMs, toMs) {
  const out = new Map();
  for (let a = monthStart(fromMs); nextMonth(a) <= toMs; a = nextMonth(a)) {
    const month = iso(a).slice(0, 7), label = winterOf(month);
    (out.get(label) ?? out.set(label, { label, months: [] }).get(label)).months.push({ month, from: a, to: nextMonth(a) });
  }
  return [...out.values()].reverse();
}
export const markerKey = (s, month) => `windworld-${stationKey(s)}-${month}`;

export const gapKey = (s, g) => `windworld-gap-${stationKey(s)}-${g.after.slice(0, 16).replace(/[:T-]/g, "")}`;

/** Refill the periods the live pull recorded as lost. They lie after `since`, so no month backfill ever writes them, and each
 *  gap has its own marker: nothing is loaded twice. A gap with no rows yet is listed and left unmarked, to be asked again. */
export async function runGaps({ nets, stations, gaps, done, deadline, ctx, writer, say = log, clock = Date.now }) {
  const failures = [], notes = [];
  let filled = 0;
  for (const g of gaps) {
    const s = stations.find((x) => x.station_id === g.id && nets.includes(x.net));
    if (!s || done[`${gapKey(s, g)}.json`]) continue;
    const net = NETWORKS[s.net], name = `gap ${s.station_id} ${g.after}..${g.before}`;
    if (Date.parse(g.before) > clock() - (net.settleDays ?? SETTLE_DAYS) * DAY) { notes.push(`${name}: waits until it is ${net.settleDays ?? SETTLE_DAYS} days old`); continue; }
    if (clock() > deadline) { failures.push(`${name}: not run (time budget), rerun`); continue; }
    try {
      const got = await net.fetch([s], { ...ctx, fromMs: Date.parse(g.after), toMs: Date.parse(g.before) - 1 });
      const rows = got.rows.filter((r) => r.station_id === s.station_id && r.valid_end > g.after && r.valid_end < g.before);
      const bad = got.rejected.filter((x) => x.startsWith(`${s.station_id} `)).length;
      if (bad && bad / (bad + rows.length) > MAX_REJECT) { failures.push(`${name}: too many readings out of range, not loaded`); continue; }
      if (!rows.length) { notes.push(`${name}: the source has no rows for it`); continue; }
      const months = [...new Set(rows.map((r) => monthOf(r.valid_end)))];
      await writer.add(rows, [{ key: gapKey(s, g), source: s.net, station_id: s.station_id, month: months[0], months, gap: true, rows: rows.length, run_id: ctx.runId, at: iso(clock()) }]);
      filled++;
      say(`  ${name}: ${rows.length} rows`);
    } catch (e) { failures.push(`${name}: ${e.message}`); say(`  ✗ ${name}: ${e.message}`); }
  }
  return { filled, failures, notes };
}

/** liveSince: {station_id: iso} from the live state. Rows after it are the live collector's and are never written here. */
export async function runBackfill({ nets, stations, from, to, done, deadline, ctx, writer, liveSince = {}, retryEmpty = false, say = log, clock = Date.now }) {
  const failures = [], unrun = [], notes = [], dead = [], empty = [], stopped = new Map();
  const isDone = (key) => { const m = done[`${key}.json`]; return !!m && !(retryEmpty && m.empty); };
  let ran = 0, skipped = 0;
  for (const w of winters(from, to)) {
    for (const n of nets) {
      const net = NETWORKS[n];
      // a month counts as finished later for sources that post late
      const months = w.months.filter((m) => m.to > (net.historyFrom ?? 0) && m.to <= monthStart(clock() - (net.settleDays ?? SETTLE_DAYS) * DAY));
      const list = stations.filter((s) => s.net === n);
      if (!list.length || !months.length) continue;
      // markers of months with no rows wait until the whole network-winter is known to have answered at all
      const held = [];
      let answered = list.some((s) => months.some((m) => { const d = done[`${markerKey(s, m.month)}.json`]; return d && (d.rows > 0 || d.dead); }));
      for (const group of net.groups(list, "backfill")) {
        const todo = group.map((s) => ({ s, months: months.filter((m) => !isDone(markerKey(s, m.month))) }));
        skipped += todo.reduce((a, t) => a + months.length - t.months.length, 0);
        const open = todo.filter((t) => t.months.length);
        if (!open.length) continue;
        const name = `${n} ${w.label} ${open.map((t) => t.s.id).join(",")}`;
        if (stopped.has(n)) { unrun.push(`${name} (${stopped.get(n).why})`); continue; }
        if (clock() > deadline) { unrun.push(`${name} (time budget)`); continue; }
        try {
          const got = await net.fetch(open.map((t) => t.s), { ...ctx, fromMs: Math.min(...open.map((t) => t.months[0].from)), toMs: Math.max(...open.map((t) => t.months.at(-1).to)) });
          const byStation = new Map();
          for (const r of got.rows) (byStation.get(r.station_id) ?? byStation.set(r.station_id, []).get(r.station_id)).push(r);
          for (const { s, months: mine } of open) {
            const since = liveSince[s.station_id] ? Date.parse(liveSince[s.station_id]) : Infinity;
            const rows = byStation.get(s.station_id) ?? [];
            const out = [], markers = [];
            for (const m of mine) {
              let part = rows.filter((r) => monthOf(r.valid_end) === m.month && Date.parse(r.valid_end) < since);   // the row AT `since` is the live collector's first one
              const share = rejectShare(rows, got.rejected, s.station_id, m.month);
              if (share > MAX_REJECT) { failures.push(`${n} ${s.id} ${m.month}: ${(100 * share).toFixed(0)}% of readings out of range: month not loaded, not marked`); continue; }
              const isDead = deadSensor(part);
              if (isDead) { dead.push(`${s.station_id} ${m.month}`); say(`  ! ${s.station_id} ${m.month}: dead sensor (only zeros, no gust), dropped and marked dead`); part = []; }
              const st = statsOf(part);
              const none = !part.length && !isDead;
              if (none) empty.push(`${s.station_id} ${m.month}`); else answered = true;
              (none ? held : markers).push({ key: markerKey(s, m.month), source: n, station_id: s.station_id, elev: s.elev ?? null, month: m.month, rows: part.length, ...(isDead ? { dead: true } : {}), ...(none ? { empty: true } : {}), by_var: st.by_var, speed_hours: st.speed_hours, gust_hours: st.gust_hours, run_id: ctx.runId, at: iso(clock()) });
              for (const r of part) out.push(r);
            }
            await writer.add(out, markers);
            say(`  ${n} ${w.label} ${s.id}: ${out.length} rows, ${mine.length} months`);
          }
          if (got.rejected.length) notes.push(`${name}: ${got.rejected.length} values out of range not written, e.g. ${got.rejected[0]}`);
          ran++;
          stopped.delete(`${n}#`);
        } catch (e) {
          failures.push(`${name}: ${e.message}`);
          say(`  ✗ ${name}: ${e.message}`);
          const streak = (stopped.get(`${n}#`)?.n ?? 0) + 1;
          stopped.set(`${n}#`, { n: streak });
          if (e instanceof Refused || streak >= 3) stopped.set(n, { why: e instanceof Refused ? "access refused" : "3 failures in a row" });
        }
      }
      if (!held.length) continue;
      if (answered) await writer.add([], held);
      else failures.push(`${n} ${w.label}: the whole network-winter came back empty (${held.length} station-months): nothing marked done`);
    }
  }
  return { ran, skipped, failures, unrun, notes, dead, empty };
}

// ---- station discovery --------------------------------------------------------------------------------------------

async function runStations({ nets, http, work }) {
  const resorts = worldResorts(), tops = topHeights(), found = [], failures = [];
  // WW_REUSE: take these networks' stations from the committed list instead of asking the source again
  const reuse = (process.env.WW_REUSE ?? "").split(",").filter(Boolean);
  if (reuse.length) for (const s of loadStations().filter((x) => reuse.includes(x.net))) { const c = { ...s }; delete c.resorts; delete c.station_id; found.push(c); }
  for (const n of nets.filter((x) => !reuse.includes(x))) {
    try {
      const got = await NETWORKS[n].discover({ http, resorts, log });
      log(`${n}: ${got.length} candidate stations within 40 km`);
      found.push(...got);
    } catch (e) { failures.push(`${n}: ${e.message}`); log(`  ✗ ${n}: ${e.message}`); }
  }
  // choose, then check the chosen stations of networks whose lists do not say whether there is wind; a failed one frees its place
  const checked = new Map();
  let chosen;
  for (;;) {
    chosen = selectStations(found.filter((s) => checked.get(`${s.net}:${s.id}`) !== false), resorts, tops);
    const todo = chosen.filter((s) => NETWORKS[s.net].verify && !checked.has(`${s.net}:${s.id}`));
    if (!todo.length) break;
    log(`checking ${todo.length} chosen stations for wind`);
    for (const s of todo) {
      const key = `${s.net}:${s.id}`;
      try { checked.set(key, await NETWORKS[s.net].verify(s, { http })); }
      catch (e) { checked.set(key, false); failures.push(`${key}: could not be checked for wind: ${e.message}`); }
      log(`  ${key} ${s.name}: ${checked.get(key) ? "has wind" : "dropped"}`);
    }
  }
  const twins = chosen.filter((s) => s.check);
  summary([`## position check`, `${twins.length} stations are also listed by a second network; disagreeing by over 100 m in height: ${twins.filter((s) => Math.abs(s.check.dElev ?? 0) > 100).map((s) => `${stationId(s)} vs ${s.check.by} (${s.check.dElev} m)`).join(", ") || "none"}`,
    `not confirmed by a second listing: ${chosen.length - twins.length} of ${chosen.length}`].join("\n"));
  const file = `{"built":"${iso(Date.now()).slice(0, 10)}","stations":[\n${chosen.map((s) => JSON.stringify(s)).join(",\n")}\n]}\n`;
  writeFileSync(join(work, "wind-world-stations.json"), file);
  console.log(`BEGIN wind-world-stations.json\n${file}END wind-world-stations.json`);
  summary(coverageTable(chosen, resorts, tops));
  return failures;
}
export function coverageTable(stations, resorts, tops) {
  const lines = ["## stations per resort (station: distance km, height minus resort top m)", "| resort | country | top m | n | stations |", "|---|---|---:|---:|---|"];
  for (const r of resorts) {
    const mine = stations.flatMap((s) => s.resorts.filter((x) => x[0] === r.id).map(([, d, dz]) => ({ s, d, dz })))
      .sort((a, b) => (a.dz === null ? 1e9 : Math.abs(a.dz)) - (b.dz === null ? 1e9 : Math.abs(b.dz)) || a.d - b.d);
    lines.push(`| ${r.id} | ${r.region} | ${tops[r.id] ?? "?"} | ${mine.length} | ${mine.map((x) => `${stationId(x.s)} ${x.s.name}: ${x.d} km, ${x.dz === null ? "?" : (x.dz >= 0 ? "+" : "") + x.dz}`).join("; ") || "NONE"} |`);
  }
  return lines.join("\n");
}

// ---- main ---------------------------------------------------------------------------------------------------------

async function main() {
  const env = process.env, work = process.argv[2];
  if (!work) throw new Error("usage: wind-world-run.js <workDir>");
  mkdirSync(work, { recursive: true });
  const mode = env.WW_MODE || "live", dry = env.WW_DRY === "true";
  const now = Date.now(), runId = makeRunId(mode, now, env);
  const rawDir = join(work, "raw");
  const http = makeHttp({ cacheDir: join(work, "cache"), rawDir: mode === "stations" ? null : rawDir, log });
  const bucket = makeBucket(env);
  if (mode === "report") {
    if (!bucket) throw new Error("report needs the R2 secrets");
    const ms = Object.values(bucket.markers("windworld-", work)).filter((m) => m.station_id);
    const list = (f) => ms.filter(f).map((m) => `${m.station_id} ${m.month}`);
    const dead = list((m) => m.dead), empty = list((m) => m.empty);
    summary(`## wind-world backfill (${ms.length} station-month markers, ${dead.length} dead, ${empty.length} with no rows)\n\n${summaryTable(ms)}\n${dead.length ? `\ndead: ${dead.join(", ")}` : ""}${empty.length ? `\nno rows: ${empty.join(", ")}` : ""}`);
    return;
  }
  if (mode === "stations") {
    const { nets, skipped } = chooseNets(env.WW_NET, env);
    skipped.forEach(log);
    const failures = await runStations({ nets, http, work });
    if (failures.length) throw new Error(`station discovery failed for:\n${failures.join("\n")}`);
    return;
  }
  if (!["live", "backfill"].includes(mode)) throw new Error(`unknown WW_MODE "${mode}"`);
  if (!bucket && !dry) throw new Error("no bucket: set the R2 secrets, or WW_DRY=true");
  const { nets, skipped } = chooseNets(env.WW_NET, env, (net) => net[mode === "live" ? "live" : "history"]);
  const all = loadStations();
  const stations = onlyStations(all, env.WW_STATION);
  const writer = makeWriter({ work, runId, bucket, dry, rawDir });
  const ctx = { http, now, fetchedAt: iso(now), runId };

  // the station-to-resort table, once per version of the station list
  const mapKey = `windworld-mapping-${listHash(all)}`;
  // a live run needs one marker only; the backfill needs them all
  const done = bucket ? bucket.markers(mode === "live" ? mapKey : "windworld-", work) : {};
  if (mode === "backfill" && bucket && !dry) finishPending(bucket, done, work);
  if (!done[`${mapKey}.json`]) { const rows = mappingRows(all, ctx.fetchedAt, runId); await writer.add(rows, [{ key: mapKey, month: ctx.fetchedAt.slice(0, 7), rows: rows.length, at: ctx.fetchedAt }]); }
  const state = bucket ? bucket.readJson("wind-world-state/live.json", work) ?? {} : {};

  let failures, notes, tail = "";
  if (mode === "live") {
    const r = await runLive({ nets, stations: stations.filter((s) => NETWORKS[s.net].live), state, now, ctx, writer });
    await writer.flush();
    if (!dry) { const p = join(work, "live.json"); writeFileSync(p, JSON.stringify(r.state)); bucket.upload(p, "wind-world-state/live.json"); }
    ({ failures, notes } = r);
  } else {
    const from = env.WW_FROM ? Date.parse(`${env.WW_FROM}T00:00:00Z`) : HISTORY_FROM, asked = env.WW_TO ? Date.parse(`${env.WW_TO}T00:00:00Z`) : now;
    const to = Math.min(asked, lastFinished(now));
    if (!Number.isFinite(from) || !Number.isFinite(to) || (!winters(from, to).length && !state.gaps?.length)) throw new Error(`no finished month in ${env.WW_FROM || "2020-10-01"}..${env.WW_TO || "now"} (only whole months that ended ${SETTLE_DAYS} days ago are loaded)`);
    const deadline = now + Number(env.WW_HOURS || 5.4) * HOUR;
    const g = await runGaps({ nets, stations, gaps: state.gaps ?? [], done, deadline, ctx, writer });
    const r = await runBackfill({ nets, stations, from, to, done, liveSince: state.since ?? {}, retryEmpty: env.WW_RETRY_EMPTY === "true", deadline, ctx, writer });
    await writer.flush();
    failures = [...g.failures, ...r.failures];
    notes = [...g.notes, ...r.notes];
    if (r.unrun.length) failures.push(`${r.unrun.length} units not run (rerun to continue): ${r.unrun.slice(0, 8).join("; ")}`);
    if (r.empty.length) notes.unshift(`${r.empty.length} station-months came back with no rows (WW_RETRY_EMPTY=true asks them again): ${r.empty.slice(0, 60).join(", ")}${r.empty.length > 60 ? " ..." : ""}`);
    if (r.dead.length) notes.unshift(`${r.dead.length} station-months dropped as a dead sensor and marked dead: ${r.dead.slice(0, 40).join(", ")}`);
    tail = `gaps refilled ${g.filled}, units run ${r.ran}, station-months already done ${r.skipped}, finished months up to ${iso(to).slice(0, 10)}`;
  }
  summary([`## wind-world ${mode}${dry ? " (dry run: nothing uploaded)" : ""}`, `networks: ${nets.join(", ")}`, ...skipped,
    `rows ${writer.totals.rows} (mapping rows included), parquet files ${writer.totals.files}, requests ${http.stats.requests}, retries ${http.stats.retries}, ${(http.stats.bytes / 1e6).toFixed(1)} MB downloaded`, tail,
    ...notes.slice(0, 30).map((n) => `note: ${n}`), ...failures.map((f) => `FAILED: ${f}`)].filter(Boolean).join("\n"));
  if (failures.length) { console.log(`::error::wind-world ${mode}: ${failures.length} failure(s); first: ${failures[0].slice(0, 300)}`); process.exitCode = 1; }
  await sleep(0);
}

if (process.argv[1] === new URL(import.meta.url).pathname) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
