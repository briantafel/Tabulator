/* Past model runs for the any-snow check (claude/prereg-any-snow-2024-2026-12-29.md). Same request and same rows as the archive's own
 * history pull (scripts/archive/backfill-runner.js, previous-runs.js); it writes ndjson.gz for to_parquet.py and nothing else.
 *   node scripts/trials/pull_anysnow_2024.mjs <outDir> [--smoke]
 * --smoke asks for two stations in January 2025 instead (an open winter), to prove the pull without touching 2024.
 * The files stay out of archive/, where the daily Verify would score them. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fetchText } from "../archive/common.js";
import { LIVE_HOURLY, MODELS, MODEL_IDS, previousRunsToRows, unknownModel, URL_BASE } from "../archive/previous-runs.js";

export const SPAN = ["2024-02-03", "2024-05-01"], SMOKE = ["2025-01-10", "2025-01-23"];

export async function pull({ stations, span, get = fetchText, wait = 2000, fetchedAt = new Date().toISOString(), log = console.log }) {
  const rows = [];
  for (const s of stations) for (const model of MODELS) {
    let res;
    for (const id of MODEL_IDS[model] ?? [model]) {
      const q = new URLSearchParams({ latitude: s.lat, longitude: s.lon, models: id, hourly: LIVE_HOURLY.join(","), start_date: span[0], end_date: span[1], timezone: "GMT", timeformat: "iso8601" });
      if (s.elevation_m) q.set("elevation", String(s.elevation_m));
      res = await get(`${URL_BASE}?${q}`, { retries: 4, delayMs: 5000 });
      if (!unknownModel(res.status, res.text)) break;
    }
    if (res.status !== 200) throw new Error(`${s.resort_id} ${model}: HTTP ${res.status} ${res.text.slice(0, 160)}. Nothing is written.`);
    const got = previousRunsToRows(JSON.parse(res.text), { resort: { id: s.resort_id }, model, elevation: s.elevation_m, fetchedAt, runId: "anysnow-2024" }).filter((r) => r.variable !== "temp");
    if (!got.some((r) => r.variable === "precip")) throw new Error(`${s.resort_id} ${model}: no rain or snow water came back. Nothing is written.`);
    rows.push(...got);
    await new Promise((r) => setTimeout(r, wait));
  }
  log(`${stations.length} stations, ${MODELS.length} models, ${rows.length} rows, ${span.join(" to ")}`);
  return rows;
}

if (process.argv[1]?.endsWith("pull_anysnow_2024.mjs")) {
  const [out, flag] = process.argv.slice(2), smoke = flag === "--smoke";
  if (!out || (flag && !smoke)) throw new Error("usage: pull_anysnow_2024.mjs <outDir> [--smoke]");
  const all = JSON.parse(readFileSync(new URL("./anysnow_2024_stations.json", import.meta.url))).scored;
  const rows = await pull({ stations: smoke ? all.slice(0, 2) : all, span: smoke ? SMOKE : SPAN });
  mkdirSync(out, { recursive: true });
  writeFileSync(`${out}/open-meteo-previous-runs.ndjson.gz`, gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
}
