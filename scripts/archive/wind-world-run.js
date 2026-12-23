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
 * backfill: newest winter first (Oct-Sep), a marker backfill/done/windworld-<net>-<station>-<winter>.json per finished unit,
 *   written only after its rows are uploaded. A failed unit has no marker and is listed; the run exits 1.
 * ------------------------------------------------------------------ */
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rowSink, sleep } from "./common.js";
import { statsOf, summaryTable, winterOf } from "./wind-backfill.js";
import { HISTORY_FROM, NETWORKS, PARSER_VERSION, PRIORITY, Refused, listHash, loadStations, makeHttp, selectStations, stationId, stationKey, topHeights, worldResorts } from "./wind-world.js";

const root = new URL("../..", import.meta.url).pathname;
const HOUR = 3600e3, DAY = 864e5;
const FLUSH_ROWS = 600000;
const log = (s) => console.error(s);
const iso = (t) => new Date(t).toISOString();
const summary = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`); };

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
    /** File names under backfill/done/ that start with `prefix`. An empty listing is fine; a failed one throws. */
    list(prefix) {
      if (local) { const d = join(local, "backfill/done"); return existsSync(d) ? readdirSync(d).filter((f) => f.startsWith(prefix)) : []; }
      return retry(`listing of ${prefix}`, () => {
        try { return aws("s3", "ls", `${base}/backfill/done/${prefix}`).split("\n").map((l) => l.trim().split(/\s+/).pop()).filter((f) => f?.endsWith(".json")); }
        catch (e) { if (e.status === 1 && !String(e.stderr ?? "").trim()) return []; throw e; }   // `s3 ls` exits 1, silently, when nothing matches
      });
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

/** Buffers rows, writes one parquet file per month, then the markers of the units whose rows are in it. */
function makeWriter({ work, runId, bucket, dry, rawDir }) {
  let months = new Map(), pending = 0, markers = [], part = 0;
  const totals = { rows: 0, files: 0 };
  async function flush() {
    part++;
    const dir = join(work, "flush");
    rmSync(dir, { recursive: true, force: true });
    for (const [month, rows] of months) {
      const d = join(dir, month);
      const sink = await rowSink(join(d, "rows", "wind-obs.ndjson.gz"));
      for (const r of rows) sink.write(r);
      await sink.close();
      execFileSync("python3", [join(root, "scripts/archive/to_parquet.py"), join(d, "rows"), join(dir, "pq"), `${runId}-p${part}`, month], { stdio: ["ignore", "ignore", "inherit"] });
      totals.files++;
    }
    if (!dry) {
      if (months.size) bucket.upload(join(dir, "pq"), "archive", true);
      if (existsSync(rawDir)) { bucket.upload(rawDir, `raw/source=wind-obs/world/${runId}/p${part}`, true); rmSync(rawDir, { recursive: true, force: true }); }
      for (const m of markers) { const p = join(work, "marker.json"); writeFileSync(p, JSON.stringify(m)); bucket.upload(p, `backfill/done/${m.key}.json`); }
      rmSync(dir, { recursive: true, force: true });
    }
    months = new Map(); pending = 0; markers = [];
  }
  return {
    totals, flush,
    async add(rows, marker = null) {
      for (const r of rows) {
        const m = r.valid_end.slice(0, 7);
        (months.get(m) ?? months.set(m, []).get(m)).push(r);
      }
      pending += rows.length; totals.rows += rows.length;
      if (marker) markers.push(marker);
      if (pending >= FLUSH_ROWS) await flush();
    },
  };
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

export const liveFrom = (net, last, now) => {
  if (!last) return now - (net.firstH ?? 48) * HOUR;
  return Math.max(Date.parse(last) - 3 * HOUR, now - (net.retentionH ?? 7 * 24) * HOUR);
};

export async function runLive({ nets, stations, state, now, ctx, writer, say = log }) {
  const next = structuredClone(state), failures = [], notes = [];
  next.stations ??= {};
  for (const n of nets) {
    const net = NETWORKS[n];
    const list = stations.filter((s) => s.net === n);
    let streak = 0, rowsN = 0, okN = 0, skippedN = 0;
    for (const group of list.length ? net.groups(list, "live") : []) {
      const ids = group.map((s) => s.station_id);
      const due = group.filter((s) => !next.stations[s.station_id] || Date.parse(next.stations[s.station_id]) < now - HOUR);
      if (!due.length) { skippedN += group.length; continue; }
      const from = Math.min(...group.map((s) => liveFrom(net, next.stations[s.station_id], now)));
      for (const s of group) {
        const last = next.stations[s.station_id];
        if (last && Date.parse(last) - 3 * HOUR < now - (net.retentionH ?? 7 * 24) * HOUR) notes.push(`${s.station_id}: nothing archived since ${last}; only the last ${net.retentionH ?? 168} h are re-taken here (run a backfill for the rest)`);
      }
      try {
        const got = await net.fetch(group, { ...ctx, fromMs: from, toMs: now });
        // only what is new or inside the 3 h overlap is written, whatever the file held
        await writer.add(got.rows);
        rowsN += got.rows.length; okN += group.length; streak = 0;
        for (const r of got.rows) if (!next.stations[r.station_id] || r.valid_end > next.stations[r.station_id]) next.stations[r.station_id] = r.valid_end;
        if (got.rejected.length) notes.push(`${n}: ${got.rejected.length} values out of range not written, e.g. ${got.rejected[0]}`);
      } catch (e) {
        failures.push(`${n} ${ids.join(",")}: ${e.message}`);
        say(`  ✗ ${n} ${ids.join(",")}: ${e.message}`);
        if (e instanceof Refused || ++streak >= 3) { failures.push(`${n}: stopped for this run (${e instanceof Refused ? "access refused" : "3 failures in a row"})`); break; }
      }
    }
    say(`${n}: ${okN}/${list.length} stations fetched, ${skippedN} already current (under 1 h old, not asked), ${rowsN} rows`);
  }
  return { state: next, failures, notes };
}

// ---- backfill -----------------------------------------------------------------------------------------------------

/** Oct-Sep winters that touch [from, to], newest first. */
export function winters(fromMs, toMs) {
  const out = [];
  for (let y = new Date(toMs).getUTCFullYear(); y >= new Date(fromMs).getUTCFullYear() - 1; y--) {
    const a = Date.UTC(y, 9, 1), b = Date.UTC(y + 1, 9, 1);
    if (b <= fromMs || a >= toMs) continue;
    out.push({ label: winterOf(`${y}-10`), from: Math.max(a, fromMs), to: Math.min(b, toMs) });
  }
  return out;
}
export const markerKey = (s, label) => `windworld-${stationKey(s)}-${String(label).replace(/[^0-9A-Za-z-]/g, "-")}`;
export const covered = (m, w) => !!m && Date.parse(m.from) <= w.from && Date.parse(m.to) >= w.to;

export async function runBackfill({ nets, stations, from, to, done, deadline, ctx, writer, say = log, clock = Date.now }) {
  const failures = [], unrun = [], notes = [], stopped = new Map();
  let ran = 0, skipped = 0;
  for (const w of winters(from, to)) {
    for (const n of nets) {
      const net = NETWORKS[n];
      const wFrom = Math.max(w.from, net.historyFrom ?? 0);
      if (wFrom >= w.to) continue;
      const win = { from: wFrom, to: w.to };
      const list = stations.filter((s) => s.net === n);
      if (!list.length) continue;
      for (const group of net.groups(list, "backfill")) {
        const todo = group.filter((s) => !covered(done[`${markerKey(s, w.label)}.json`], win));
        skipped += group.length - todo.length;
        if (!todo.length) continue;
        const name = `${n} ${w.label} ${todo.map((s) => s.id).join(",")}`;
        if (stopped.has(n)) { unrun.push(`${name} (${stopped.get(n).why})`); continue; }
        if (clock() > deadline) { unrun.push(`${name} (time budget)`); continue; }
        try {
          const got = await net.fetch(todo, { ...ctx, fromMs: win.from, toMs: win.to });
          for (const s of todo) {
            const rows = got.rows.filter((r) => r.station_id === s.station_id);
            // a window that reaches into the last week is only done up to what was actually there
            const recent = win.to > clock() - 7 * DAY;
            const end = recent ? rows.reduce((a, r) => Math.max(a, Date.parse(r.valid_end)), win.from) : win.to;
            const st = statsOf(rows);
            const key = markerKey(s, w.label);
            await writer.add(rows, { key, source: n, station_id: s.station_id, elev: s.elev ?? null, month: `${w.label.slice(0, 4)}-10`, winter: w.label, from: iso(win.from), to: iso(end), rows: rows.length, by_var: st.by_var, speed_hours: st.speed_hours, gust_hours: st.gust_hours, at: iso(clock()) });
            say(`  ${n} ${w.label} ${s.id}: ${rows.length} rows`);
          }
          if (got.rejected.length) notes.push(`${name}: ${got.rejected.length} values out of range not written, e.g. ${got.rejected[0]}`);
          ran++;
          if (stopped.get(`${n}#`)) stopped.delete(`${n}#`);
        } catch (e) {
          failures.push(`${name}: ${e.message}`);
          say(`  ✗ ${name}: ${e.message}`);
          const streak = (stopped.get(`${n}#`)?.n ?? 0) + 1;
          stopped.set(`${n}#`, { n: streak });
          if (e instanceof Refused || streak >= 3) stopped.set(n, { why: e instanceof Refused ? "access refused" : "3 failures in a row" });
        }
      }
    }
  }
  return { ran, skipped, failures, unrun, notes };
}

// ---- station discovery --------------------------------------------------------------------------------------------

async function runStations({ nets, http, work }) {
  const resorts = worldResorts(), tops = topHeights(), found = [], failures = [];
  for (const n of nets) {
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
  const now = Date.now(), runId = `windworld-${mode}-${iso(now).slice(0, 19).replace(/:/g, "")}Z`;
  const rawDir = join(work, "raw");
  const http = makeHttp({ cacheDir: join(work, "cache"), rawDir: mode === "stations" ? null : rawDir, log });
  const bucket = makeBucket(env);
  if (mode === "report") {
    if (!bucket) throw new Error("report needs the R2 secrets");
    const ms = Object.values(bucket.markers("windworld-", work)).filter((m) => m.station_id);
    summary(`## wind-world backfill (${ms.length} station-winter markers)\n\n${summaryTable(ms)}`);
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
  if (dry || !bucket.list(mapKey).length) await writer.add(mappingRows(all, ctx.fetchedAt, runId), { key: mapKey, at: ctx.fetchedAt });

  let failures, notes, tail = "";
  if (mode === "live") {
    const state = bucket ? bucket.readJson("wind-world-state/live.json", work) ?? {} : {};
    const r = await runLive({ nets, stations: stations.filter((s) => NETWORKS[s.net].live), state, now, ctx, writer });
    await writer.flush();
    if (!dry) { const p = join(work, "live.json"); writeFileSync(p, JSON.stringify(r.state)); bucket.upload(p, "wind-world-state/live.json"); }
    ({ failures, notes } = r);
  } else {
    const from = env.WW_FROM ? Date.parse(`${env.WW_FROM}T00:00:00Z`) : HISTORY_FROM, to = env.WW_TO ? Date.parse(`${env.WW_TO}T00:00:00Z`) : now;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new Error(`bad window ${env.WW_FROM}..${env.WW_TO}`);
    const done = bucket ? bucket.markers("windworld-", work) : {};
    const r = await runBackfill({ nets, stations, from, to, done, deadline: now + Number(env.WW_HOURS || 5.4) * HOUR, ctx, writer });
    await writer.flush();
    ({ failures, notes } = r);
    if (r.unrun.length) failures.push(`${r.unrun.length} units not run (rerun to continue): ${r.unrun.slice(0, 8).join("; ")}`);
    tail = `units run ${r.ran}, station-winters already done ${r.skipped}`;
  }
  summary([`## wind-world ${mode}${dry ? " (dry run: nothing uploaded)" : ""}`, `networks: ${nets.join(", ")}`, ...skipped,
    `rows ${writer.totals.rows} (mapping rows included), parquet files ${writer.totals.files}, requests ${http.stats.requests}, retries ${http.stats.retries}, ${(http.stats.bytes / 1e6).toFixed(1)} MB downloaded`, tail,
    ...notes.slice(0, 30).map((n) => `note: ${n}`), ...failures.map((f) => `FAILED: ${f}`)].filter(Boolean).join("\n"));
  if (failures.length) { console.log(`::error::wind-world ${mode}: ${failures.length} failure(s); first: ${failures[0].slice(0, 300)}`); process.exitCode = 1; }
  await sleep(0);
}

if (process.argv[1] === new URL(import.meta.url).pathname) main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
