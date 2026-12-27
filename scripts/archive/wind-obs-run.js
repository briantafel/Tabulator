#!/usr/bin/env node
/* One wind-obs run: node scripts/archive/wind-obs-run.js <outDir>. Writes rows/wind-obs.ndjson.gz, raw/wind-obs/, manifest.json
   (same layout as collect.js, so to_parquet.py and the R2 upload step are shared). Exits 1 if the source fell short. */
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { rowSink } from "./common.js";
import * as wind from "./wind-obs.js";

const root = new URL("../..", import.meta.url).pathname;
const outDir = process.argv[2];
if (!outDir) { console.error("usage: wind-obs-run.js <outDir>"); process.exit(2); }
const log = (s) => console.error(s);
const { resorts } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
const fetchedAt = new Date().toISOString();
const runId = `${fetchedAt.slice(0, 16).replace(/:/g, "")}Z-wind-${process.env.GITHUB_RUN_ID ?? "local"}`;
await mkdir(outDir, { recursive: true });
const sink = await rowSink(`${outDir}/rows/wind-obs.ndjson.gz`);
// Where each resort's ECCC data is archived up to (from R2, downloaded by the workflow). Missing or unreadable is loud, not fatal:
// without it a failed resort cannot be shown to be a short gap, so it fails the run (judgeGap).
let state = null;
if (process.env.WIND_STATE_IN) {
  try { state = JSON.parse(await readFile(process.env.WIND_STATE_IN, "utf8")); if (state?.version !== 1 || typeof state.eccc !== "object") throw new Error("unexpected format"); }
  catch (e) { state = null; log(`::warning title=wind-obs state::no usable catch-up state (${e.message}); a failed ECCC query will fail the run because its gap cannot be measured`); }
} else log("wind-obs: no state file given (local run)");
let result;
try { result = await wind.collect({ resorts, sink, rawDir: `${outDir}/raw/wind-obs`, fetchedAt, runId, log, state, deadline: Date.now() + 24 * 60e3 }); }
catch (e) { log(`✗ wind-obs — ${e.message}`); result = { ok: false, error: e.message }; }
await sink.close();
const { state: stateOut, ...manifestResult } = result;
await writeFile(`${outDir}/manifest.json`, JSON.stringify({ runId, fetchedAt, sources: { "wind-obs": { ...manifestResult, rows: sink.count } } }, null, 1));
if (stateOut) await writeFile(`${outDir}/state.json`, JSON.stringify(stateOut, null, 1));   // the workflow uploads it after the data, never on a dry run
const warnings = result.warnings ?? [], failures = result.failures ?? [], rejected = result.rejected ?? [];
for (const t of rejected) if (process.env.GITHUB_ACTIONS) console.log(`::warning title=wind-obs impossible reading dropped::${t.replace(/[\r\n]+/g, " ").slice(0, 400)}`);
for (const w of warnings) if (process.env.GITHUB_ACTIONS) console.log(`::warning title=wind-obs ECCC gap (re-taken by next run)::${w.replace(/[\r\n]+/g, " ").slice(0, 400)}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = ["### wind-obs run summary", "", `- network: \`${JSON.stringify(result.netStats ?? {})}\` (retries / recovered / gave_up)`,
    `- impossible readings dropped: ${rejected.join("; ") || "none"}`,
    `- recovered by catch-up: ${(result.recovered ?? []).join(", ") || "none"}`,
    `- ECCC gaps still open but inside the ${wind.GRACE_H} h grace (next run re-takes them): ${warnings.length ? "\n" + warnings.map((w) => `  - ${w}`).join("\n") : "none"}`,
    `- FAILED (gap the next run cannot be shown to heal, or not a network error): ${failures.length ? "\n" + failures.map((w) => `  - ${w}`).join("\n") : "none"}`, ""];
  await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
}
if (!result.ok) {
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=wind-obs fell short::${String(result.error ?? (result.failures ?? []).slice(0, 5).join(" | ")).replace(/[\r\n]+/g, " ").slice(0, 400)}`);
  process.exit(1);
}
