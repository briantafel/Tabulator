#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * Recover ECCC SWOB wind observations for chosen resorts over a date range (dispatch-only, wind-eccc-recover.yml).
 *
 * Why: until 2026-12-18 a 6 h request for the 0.9 degree box around cypress and mont-sainte-anne came back with exactly 2000 items,
 * the server's cap, so part of each window may never have been archived. The live collector now splits full windows; this re-takes
 * the past in windows of WINDOW_H hours with the same splitting. SWOB keeps only ~28 days, so this cannot wait.
 *
 *   node scripts/archive/wind-eccc-recover.js <outDir>      env: WE_RESORTS (default "cypress,mont-sainte-anne"), WE_START
 *                                                            (default 2026-11-23), WE_END (default now), WE_WINDOW_H (default 2)
 * Writes <outDir>/rows/wind-obs.ndjson.gz (observation rows only: the resort/station mapping rows are already archived),
 * raw/, manifest.json. Rows are the same shape the hourly collector writes (swobRows / swobExtraRows). The workflow then removes
 * every row already in the archive (station_id + variable + valid_end + period_label) before upload, so a rerun or an overlap
 * with the hourly runs cannot double count. This never touches the hourly catch-up state.
 *
 * LOUD: a window that fails after retries, or that returns zero items for a box that always has stations, is listed with its
 * resort and time range, and the process exits 1. Missing is never zero; nothing is invented for an uncovered window.
 * ------------------------------------------------------------------ */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { rowSink, saveRaw, sleep, coordsOf } from "./common.js";
import { FetchError } from "./fetch-retry.js";
import { km, swobRows, swobExtraRows, swobWindow } from "./wind-obs.js";

const SWOB = "https://api.weather.gc.ca/collections/swob-realtime/items";
const RADIUS_KM = 40, LIMIT = 2000, HOUR = 3600e3;
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");

export function recoverWindows(fromMs, toMs, windowH) {
  const out = [];
  for (let t = fromMs; t < toMs; t += windowH * HOUR) out.push([t, Math.min(t + windowH * HOUR, toMs)]);
  return out;
}

/** Re-take [fromMs, toMs) for each resort. Returns { rows, windows, failures, empty, perResort }. */
export async function recover({ resorts, fromMs, toMs, windowH = 2, sink, rawDir, fetchedAt, runId, log, net = {}, deadline = Infinity, pause = 200 }) {
  const stats = {}, failures = [], empty = [], perResort = {};
  let rows = 0, windows = 0;
  const written = new Set();
  for (const r of resorts) {
    const c = coordsOf(r); if (!c) { failures.push(`${r.id}: no coordinates`); continue; }
    const d = 0.45, bbox = [c[1] - d, c[0] - d, c[1] + d, c[0] + d].join(",");
    const base = `${SWOB}?f=json&limit=${LIMIT}&bbox=${bbox}`;
    const mine = perResort[r.id] = { windows: 0, ok: 0, rows: 0, features: 0, splits: 0 };
    for (const [t0, t1] of recoverWindows(fromMs, toMs, windowH)) {
      windows++; mine.windows++;
      if (Date.now() > deadline) { failures.push(`${r.id} ${iso(t0)}/${iso(t1)}: not tried, time budget used up`); continue; }
      try {
        const pieces = await swobWindow(base, t0, t1, r.id, stats, net);
        mine.splits += pieces.length - 1;
        const seen = new Set();
        const features = pieces.flatMap((p) => p.json.features ?? []).filter((f) => { const k = f.id ?? `${f.properties?.["msc_id-value"]}|${f.properties?.["date_tm-value"]}`; if (seen.has(k)) return false; seen.add(k); return true; });
        mine.features += features.length;
        if (!features.length) { empty.push(`${r.id} ${iso(t0)}/${iso(t1)}`); failures.push(`${r.id} ${iso(t0)}/${iso(t1)}: zero items for a box that always has stations (expired from SWOB, or an outage): not recovered`); continue; }
        for (const [i, p] of pieces.entries()) await saveRaw(`${rawDir}/eccc-${r.id}-${iso(p.t0).replace(/[-:]/g, "")}-${i}.json.gz`, p.text);
        for (const f of features) {
          const g = f.geometry?.coordinates; if (!g || km(c, [g[1], g[0]]) > RADIUS_KM) continue;
          const out = [...swobRows(f, { fetchedAt, runId }), ...swobExtraRows(f, { fetchedAt, runId })];
          for (const row of out) {
            const k = `${row.station_id}|${row.variable}|${row.valid_end}|${row.period_label}`;
            if (written.has(k)) continue; written.add(k); sink.write(row); rows++; mine.rows++;
          }
        }
        mine.ok++;
      } catch (e) {
        failures.push(`${r.id} ${iso(t0)}/${iso(t1)}: ${e instanceof FetchError ? `${e.kind}: ${e.message}` : e.message}`);
        log(`  ✗ ${r.id} ${iso(t0)}/${iso(t1)} — ${e.message}`);
      }
      await sleep(pause);
    }
    log(`wind-eccc-recover: ${r.id}: ${mine.ok}/${mine.windows} windows, ${mine.features} items, ${mine.rows} rows, ${mine.splits} splits`);
  }
  return { rows, windows, failures, empty, perResort, netStats: stats };
}

async function main() {
  const outDir = process.argv[2];
  if (!outDir) { console.error("usage: wind-eccc-recover.js <outDir>"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  const ids = (process.env.WE_RESORTS || "cypress,mont-sainte-anne").split(",").map((x) => x.trim()).filter(Boolean);
  const { resorts: all } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
  const resorts = ids.map((id) => all.find((r) => r.id === id && r.region === "Canada")).map((r, i) => { if (!r) { console.error(`unknown or non-Canadian resort ${ids[i]}`); process.exit(2); } return r; });
  const fetchedAt = new Date().toISOString();
  const fromMs = Date.parse(`${process.env.WE_START || "2026-11-23"}T00:00:00Z`), toMs = process.env.WE_END ? Date.parse(`${process.env.WE_END}T00:00:00Z`) : Date.parse(fetchedAt);
  if (!(fromMs < toMs)) { console.error("bad range"); process.exit(2); }
  const runId = `${fetchedAt.slice(0, 16).replace(/:/g, "")}Z-wind-recover-${process.env.GITHUB_RUN_ID ?? "local"}`;
  await mkdir(outDir, { recursive: true });
  const sink = await rowSink(`${outDir}/rows/wind-obs.ndjson.gz`);
  const log = (s) => console.error(s);
  const res = await recover({ resorts, fromMs, toMs, windowH: Number(process.env.WE_WINDOW_H || 2), sink, rawDir: `${outDir}/raw/wind-obs`, fetchedAt, runId, log, deadline: Date.now() + 80 * 60e3 });
  await sink.close();
  await writeFile(`${outDir}/manifest.json`, JSON.stringify({ runId, fetchedAt, range: [iso(fromMs), iso(toMs)], resorts: ids, ...res, rowsWritten: sink.count }, null, 1));
  log(`wind-eccc-recover: ${res.windows} windows, ${sink.count} rows before de-duplication against the archive, ${res.failures.length} windows NOT recovered; network ${JSON.stringify(res.netStats)}`);
  for (const f of res.failures.slice(0, 40)) log(`  ✗ ${f}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `### wind-eccc-recover\n\nrange ${iso(fromMs)} to ${iso(toMs)}, resorts ${ids.join(", ")}\n\n\`\`\`\n${JSON.stringify(res.perResort, null, 1)}\n\`\`\`\n\n${res.failures.length ? "**NOT recovered:**\n" + res.failures.slice(0, 60).map((f) => `- ${f}`).join("\n") : "every window recovered"}\n`);
  }
  if (res.failures.length) { if (process.env.GITHUB_ACTIONS) console.log(`::error title=wind-eccc-recover::${res.failures.length} windows not recovered, first: ${res.failures[0].slice(0, 300)}`); process.exit(1); }
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
