#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * This winter's readings of the wind development track's stations that are read from the Iowa State archive
 * (scripts/wind/dev-track.json, readings.source_this_winter): the fire-weather (HADS) stations and UTMON. Design:
 * claude/design-wind-hads-source-2026-12-29.md.
 *
 *   node scripts/archive/wind-dev-obs.js <workDir>      (env: R2_BUCKET + R2_ACCOUNT_ID, or WDO_BUCKET=<folder>)
 *
 * The loader of the past winters does the work (wind-backfill.js: its adapters and parsers, unit check, position check and
 * dead-sensor rule), so the rows are the same. dev_guard (through wind_dev_obs_io.py) is asked before any station is
 * requested; one it refuses stops the run. Writes only under wind/dev/obs/ in the private bucket, station by station:
 *   wind/dev/obs/month=<yyyy-mm>/<runId>-<station>.parquet   rows, as the loader writes them
 *   wind/dev/obs/raw/<runId>-<station>.gz                    the answer as received
 *   wind/dev/obs/done/<runId>-<station>.json                 after the rows: what was asked, the newest reading held
 * The first fetch of a station starts at OBS_FROM, a later one BACK_DAYS before the newest day held. A station already
 * fetched today (UTC) is skipped. Missing is no row, never 0. A failed station is named and the run ends red; the others
 * stay uploaded. No reading is printed.
 * ------------------------------------------------------------------ */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { rowSink, sleep } from "./common.js";
import { ADAPTERS, checkHadsUnit, deadSensor, heldForTest, iemStation, listStations, placeError, rowMonth, runStamp } from "./wind-backfill.js";

export const OBS_FROM = "2026-12-01", BACK_DAYS = 3, PREFIX = "wind/dev/obs/";
const root = new URL("../..", import.meta.url).pathname;
const readJson = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));
const NETWORK = { "iem-hads": /_DCP$/, "iem-rwis": /_RWIS$/ };
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const bare = (sid) => sid.split(":")[1];

/** The guard and the bucket (wind_dev_obs_io.py). */
export function pyIo(bucket, work) {
  const py = (args, input) => execFileSync("python3", [join(root, "scripts/archive/wind_dev_obs_io.py"), bucket, ...args], { input, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["pipe", "pipe", "inherit"] });
  return {
    check: (stations) => JSON.parse(py(["check"], JSON.stringify(stations))),
    markers: () => JSON.parse(py(["markers", join(work, "markers")])),
    put: (key, file) => py(["put", key, file]),
  };
}

/** One month's rows to the archive's parquet; returns its path. */
function toParquet(rowsDir, outDir, runId, month) {
  execFileSync("python3", [join(root, "scripts/archive/to_parquet.py"), rowsDir, outDir, runId, month], { stdio: ["ignore", "ignore", "inherit"] });
  return join(outDir, "source=wind-obs", `month=${month}`, `${runId}.parquet`);
}

/** What to ask for one station: null when it was already fetched today and holds readings. */
export function windowFor(sid, markers, now) {
  const mine = markers.filter((m) => m.station_id === sid);
  const newest = mine.map((m) => m.newest).filter(Boolean).sort().at(-1) ?? null;
  const today = day(now.getTime());
  if (newest && mine.some((m) => m.asked_on === today)) return null;
  const back = newest ? day(Date.parse(newest) - BACK_DAYS * 864e5) : OBS_FROM;
  const from = back > OBS_FROM ? back : OBS_FROM;
  return { from, to: day(now.getTime() + 864e5), month: from.slice(0, 7) };
}

export async function run({ work, io, now = new Date(), track = readJson("scripts/wind/dev-track.json"), stations = readJson("scripts/wind/dev-stations.json"),
  listed = listStations(readJson("src/data/wind-stations.json")), parquet = toParquet, say = (s) => console.log(s) }) {
  const rule = track.readings.source_this_winter;
  const all = Object.keys(NETWORK).flatMap((model) => rule[model].map((sid) => ({ sid, model, id: bare(sid) })));
  const unknown = all.filter((s) => !stations[s.sid]);
  if (unknown.length) throw new Error(`not in dev-stations.json: ${unknown.map((s) => s.sid).join(", ")}`);
  const held = all.filter((s) => heldForTest(s.id));
  const { refused } = io.check(all.map((s) => ({ id: s.sid, lat: stations[s.sid].lat, lon: stations[s.sid].lon })));
  if (refused.length || held.length) throw new Error(`REFUSED: source_this_winter lists locked or held stations: ${[...new Set([...refused, ...held.map((s) => s.sid)])].join(", ")}. Nothing was asked for.`);
  if (now.toISOString().slice(0, 10) < OBS_FROM) { say(`wind-dev-obs: nothing to fetch before ${OBS_FROM}`); return 0; }

  mkdirSync(work, { recursive: true });
  const markers = io.markers();
  const todo = all.map((s) => ({ ...s, win: windowFor(s.sid, markers, now) })).filter((s) => s.win);
  say(`wind-dev-obs: ${all.length} stations listed, ${all.length - todo.length} already fetched today (skipped), ${todo.length} to fetch`);
  if (!todo.length) return 0;

  const stamp = `${now.toISOString().replace(/[-:.]/g, "")}-${runStamp()}`, runId = `wind-dev-obs-${stamp}`;
  const ctx = { fetchedAt: now.toISOString(), runId: () => runId, hadsUnit: null, hadsCols: new Map(), noWind: new Set() };
  const failures = [], notes = [];
  if (todo.some((s) => s.model === "iem-hads")) {
    // the check reads its reference stations among the listed ones, fetched today or not
    try { ctx.hadsUnit = await checkHadsUnit(all.filter((s) => s.model === "iem-hads"), notes); }
    catch (e) { failures.push(`HADS unit check: ${e.message} (no HADS station was fetched)`); }
    notes.forEach((n) => say(`  note: ${n}`));
  }

  let fetched = 0;
  for (const s of todo) {
    if (s.model === "iem-hads" && !ctx.hadsUnit) continue;
    try {
      const entry = listed.find((x) => (x.iem ?? x.id) === s.id) ?? {};
      const meta = await iemStation(s.id, NETWORK[s.model]);
      await sleep(150);
      if (meta?.error) throw new Error(meta.error);
      if (!meta) throw new Error("IEM lists no such station in that network");
      const wrong = await placeError(entry.id ?? s.id, meta);
      if (wrong) throw new Error(wrong);
      if (io.check([{ id: s.sid, lat: meta.lat, lon: meta.lon }]).refused.length) throw new Error("the guard refuses it at IEM's position");
      const st = { id: s.id, name: entry.name ?? stations[s.sid].name, lat: meta.lat, lon: meta.lon, elev: entry.noElev ? null : entry.elev ?? meta.elev, network: meta.network };
      const r = await ADAPTERS[s.model].fetchChunk(st, s.win, ctx);
      const byMonth = new Map();
      for (const row of r.rows) (byMonth.get(rowMonth(row)) ?? byMonth.set(rowMonth(row), []).get(rowMonth(row))).push(row);
      const token = s.sid.replace(":", "-"), dir = join(work, token);
      rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
      const kept = [];
      let dead = false;
      for (const [month, rows] of byMonth) {
        if (deadSensor(rows)) { dead = true; say(`  ! ${s.sid} ${month}: dead sensor (only zeros, no gust), no rows`); continue; }
        const sink = await rowSink(join(dir, month, "rows", "wind-obs.ndjson.gz"));
        rows.forEach((row) => sink.write(row));
        await sink.close();
        io.put(`${PREFIX}month=${month}/${runId}-${token}.parquet`, parquet(join(dir, month, "rows"), join(dir, "pq"), `${runId}-${token}`, month));
        kept.push(...rows);
      }
      writeFileSync(join(dir, "raw.gz"), gzipSync(r.raw ?? ""));
      io.put(`${PREFIX}raw/${runId}-${token}.gz`, join(dir, "raw.gz"));
      const cols = ctx.hadsCols.get(s.id);
      const column = s.model === "iem-rwis" ? "gust" : [cols?.gust, cols?.peak].filter(Boolean).join(" else ") || null;
      const gusts = kept.filter((row) => row.variable === "wind_gust_max");
      const marker = { station_id: s.sid, source: s.model, asked_on: day(now.getTime()), from: s.win.from, to: s.win.to,
        newest: kept.map((row) => row.valid_end).sort().at(-1) ?? null, rows: kept.length, gust_rows: gusts.length,
        gust_rows_1h: gusts.filter((row) => row.period_label === "1h").length, column, rejected: r.rejected.length, dead, run_id: runId };
      writeFileSync(join(dir, "done.json"), JSON.stringify(marker));
      io.put(`${PREFIX}done/${stamp}-${token}.json`, join(dir, "done.json"));
      rmSync(dir, { recursive: true, force: true });
      fetched++;
      say(`  ${s.sid}: from ${s.win.from}, ${kept.filter((row) => row.variable === "wind_speed_mean").length} speed rows, ${gusts.length} gust rows (${marker.gust_rows_1h} hourly peaks), `
        + `gust column ${column ?? "none"}, newest ${marker.newest ?? "NONE"}${r.rejected.length ? `, ${r.rejected.length} implausible values rejected` : ""}`);
    } catch (e) { failures.push(`${s.sid}: ${e.message}`); say(`  X ${s.sid} FAILED: ${e.message}`); }
  }
  say(`wind-dev-obs: ${fetched} of ${todo.length} stations fetched, ${failures.length} failed`);
  for (const f of failures) say(`FAILED ${f}`);
  return failures.length ? 1 : 0;
}

async function main() {
  const work = process.argv[2];
  const bucket = process.env.WDO_BUCKET || (process.env.R2_BUCKET ? `s3://${process.env.R2_BUCKET}` : null);
  if (!work || !bucket) { console.error("usage: wind-dev-obs.js <workDir>  (env R2_BUCKET and R2_ACCOUNT_ID, or WDO_BUCKET)"); process.exit(2); }
  const lines = [], say = (s) => { lines.push(s); console.log(s); };
  try { process.exitCode = await run({ work, io: pyIo(bucket, work), say }); }
  finally {
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### wind development readings (Iowa)\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`wind-dev-obs failed: ${e.message}`); console.log(`::error title=wind-dev-obs::${String(e.message).replace(/[\r\n]+/g, " ").slice(0, 300)}`); process.exit(1); });
}
