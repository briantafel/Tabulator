#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * One-off: take back what api.weather.gov still holds for chosen wind stations (dispatch-only, wind-nws-recover.yml).
 *
 * Why: the summit stations added 2026-12-23 were never collected. NWS keeps about 7 days, the oldest hour drops off all
 * the time, the Iowa Mesonet has no history for them, and the live collector only takes the last 6 h.
 *
 *   node scripts/archive/wind-nws-recover.js <outDir>     env: WR_STATIONS (comma separated ids of wind-stations.json "nws";
 *                                                           empty = those whose noIem says they came from the 2026-12-23 probe)
 * Asks 24 h windows from now-7d to now, the oldest window for every station first. Writes <outDir>/rows/wind-obs.ndjson.gz
 * (observation rows only, the hourly collector's shape via nwsRows), raw/, manifest.json. fetched_at is when each answer
 * really arrived. The workflow then drops every observation already archived (wind_dedupe.py) before upload.
 *
 * LOUD, exit 1: a request that fails after retries, a response as full as the limit (part of the window is cut off), a
 * station with nothing in all 7 days, a station NWS puts over 5 km from the listed position. A single empty window of a
 * station that otherwise reports is a warning. Missing is no row, never 0.
 * ------------------------------------------------------------------ */
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { rowSink, saveRaw, sleep } from "./common.js";
import { km, nwsRows, getJson } from "./wind-obs.js";

const NWS = "https://api.weather.gov";
export const LIMIT = 500, DAYS = 7, PROBE_NOTE = "probe 2026-12-23";
const HOUR = 3600e3, POS_MAX_KM = 5, BREAKER = 5;
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");

/** The stations to ask, once each. ids empty = the 2026-12-23 summit stations. An id not in the list is an error. */
export function pickStations(file, ids = []) {
  const all = new Map();
  for (const ss of Object.values(file.nws)) for (const s of ss) if (!all.has(s.id)) all.set(s.id, s);
  if (!ids.length) return [...all.values()].filter((s) => s.noIem?.includes(PROBE_NOTE));
  return ids.map((id) => { const s = all.get(id); if (!s) throw new Error(`station "${id}" is not in wind-stations.json "nws"`); return s; });
}

export function windows(nowMs) {
  return Array.from({ length: DAYS }, (_, i) => [nowMs - (DAYS - i) * 24 * HOUR, nowMs - (DAYS - i - 1) * 24 * HOUR]);
}

export async function recover({ stations, nowMs, sink, rawDir, runId, log, net = {}, pause = 500, clock = Date.now, deadline = Infinity }) {
  const stats = {}, failures = [], warnings = [], per = {}, written = new Set(), rejected = new Set();
  let requests = 0, consecutive = 0, tripped = false;
  for (const s of stations) per[s.id] = { windows: 0, observations: 0, rows: 0, speed: 0, gust: 0, oldest: null, newest: null };
  for (const [t0, t1] of windows(nowMs)) {
    for (const s of stations) {
      if (rejected.has(s.id)) continue;
      const what = `nws ${s.id} ${iso(t0)}/${iso(t1)}`, mine = per[s.id];
      if (tripped || clock() > deadline) { failures.push(`${what}: not tried (${tripped ? `${BREAKER} requests in a row failed` : "time budget used up"})`); continue; }
      try {
        requests++;
        const { text, json } = await getJson(`${NWS}/stations/${s.id}/observations?start=${iso(t0)}&end=${iso(t1)}&limit=${LIMIT}`, stats, net);
        consecutive = 0;
        const fetchedAt = new Date(clock()).toISOString();
        if (!Array.isArray(json.features)) throw new Error("answer has no features list");
        const feats = json.features;
        await saveRaw(`${rawDir}/nws-${s.id}-${iso(t0).replace(/[-:]/g, "")}.json.gz`, text);
        if (feats.length >= LIMIT) failures.push(`${what}: response is full (${feats.length}/${LIMIT}), older observations of this window are cut off`);
        if (!feats.length) { warnings.push(`${what}: no observations`); continue; }
        const far = s.lat == null ? undefined : feats.map((f) => f.geometry?.coordinates).find((g) => g && km([s.lat, s.lon], [g[1], g[0]]) > POS_MAX_KM);
        if (far) { rejected.add(s.id); failures.push(`nws ${s.id}: NWS position is ${km([s.lat, s.lon], [far[1], far[0]]).toFixed(1)} km from the listed one; station rejected`); continue; }
        mine.windows++;
        for (const f of feats) {
          mine.observations++;
          const g = f.geometry?.coordinates;
          for (const row of nwsRows(f, { ...s, lat: g?.[1] ?? null, lon: g?.[0] ?? null }, { fetchedAt, runId })) {
            const k = `${row.station_id}|${row.variable}|${row.valid_end}|${row.period_label}`;
            if (written.has(k)) continue;   // windows share their edge instant
            written.add(k); sink.write(row); mine.rows++;
            if (row.variable === "wind_speed_mean") mine.speed++;
            if (row.variable === "wind_gust_max") mine.gust++;
            if (!mine.oldest || row.valid_end < mine.oldest) mine.oldest = row.valid_end;
            if (!mine.newest || row.valid_end > mine.newest) mine.newest = row.valid_end;
          }
        }
      } catch (e) {
        failures.push(`${what}: ${e.message}`); log(`  ✗ ${what}: ${e.message}`);
        if (e.transient && ++consecutive >= BREAKER) tripped = true;
      }
      if (pause) await sleep(pause);
    }
    log(`wind-nws-recover: window ${iso(t0)} done, ${requests} requests so far, ${failures.length} failures`);
  }
  for (const s of stations) if (!per[s.id].rows && !rejected.has(s.id)) failures.push(`nws ${s.id}: no wind rows at all in ${DAYS} days`);
  return { requests, failures, warnings, perStation: per, netStats: stats };
}

async function main() {
  const outDir = process.argv[2];
  if (!outDir) { console.error("usage: wind-nws-recover.js <outDir>"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  const ids = (process.env.WR_STATIONS || "").split(",").map((x) => x.trim()).filter(Boolean);
  let stations;
  try { stations = pickStations(JSON.parse(await readFile(`${root}src/data/wind-stations.json`, "utf8")), ids); if (!stations.length) throw new Error("no stations selected"); }
  catch (e) { console.error(`wind-nws-recover: ${e.message}`); process.exit(2); }
  const nowMs = Date.now(), started = new Date(nowMs).toISOString();
  const runId = `${started.slice(0, 16).replace(/:/g, "")}Z-wind-nws-recover-${process.env.GITHUB_RUN_ID ?? "local"}`;
  await mkdir(outDir, { recursive: true });
  const sink = await rowSink(`${outDir}/rows/wind-obs.ndjson.gz`);
  const res = await recover({ stations, nowMs, sink, rawDir: `${outDir}/raw/wind-obs`, runId, log: (s) => console.error(s), deadline: nowMs + 40 * 60e3 });
  await sink.close();
  await writeFile(`${outDir}/manifest.json`, JSON.stringify({ runId, fetchedAt: started, sources: { "wind-obs": { ok: res.failures.length === 0, rows: sink.count, range: [iso(nowMs - DAYS * 24 * HOUR), iso(nowMs)], stations: stations.map((s) => s.id), ...res } } }, null, 1));
  const table = ["station rows speed gust observations windows oldest newest", ...Object.entries(res.perStation).map(([id, p]) => `${id} ${p.rows} ${p.speed} ${p.gust} ${p.observations} ${p.windows}/${DAYS} ${p.oldest ?? "-"} ${p.newest ?? "-"}`)].join("\n");
  const total = `${stations.length} stations, ${res.requests} requests, ${sink.count} rows before de-duplication, ${res.failures.length} failures, ${res.warnings.length} empty windows, ${Math.round((Date.now() - nowMs) / 1000)} s`;
  console.log(`${table}\nwind-nws-recover: ${total}; network ${JSON.stringify(res.netStats)}`);
  for (const w of res.warnings) console.log(`  … ${w}`);
  for (const f of res.failures) console.log(`  ✗ ${f}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### wind-nws-recover\n\n${total}\n\n\`\`\`\n${table}\n\`\`\`\n\n${res.failures.length ? "**Failures:**\n" + res.failures.slice(0, 80).map((f) => `- ${f}`).join("\n") : "no failures"}\n`);
  if (res.failures.length) { if (process.env.GITHUB_ACTIONS) console.log(`::error title=wind-nws-recover::${res.failures.length} failures, first: ${res.failures[0].slice(0, 300)}`); process.exit(1); }
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
