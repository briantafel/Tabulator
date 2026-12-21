#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * One archive run: Snow-Forecast (all tiers), Open-Meteo ensembles, SNOTEL,
 * BC snow pillows (bc-asws), NWS gridpoints and OnTheSnow, each saved raw and as archive rows.
 *
 *   node scripts/archive/collect.js <outDir>
 *
 * Writes:
 *   <outDir>/raw/<source>/…          the bytes as fetched, gzipped
 *   <outDir>/rows/<source>.ndjson.gz  archive rows, for to_parquet.py
 *   <outDir>/manifest.json            what ran, what failed, row counts
 *
 * FAIL LOUDLY. Every source runs even when another fails, everything that
 * succeeded is written, and the exit code is non-zero if any source fell
 * short — a gap in an archive can never be refilled, so it must be seen.
 *
 * TIME (2026-12-21, deadline.js): in the archive job (archive.yml sets ARCHIVE_JOB_START_EPOCH): one shared deadline, 50 min
 * after the JOB started, and a cap per source, Snow-Forecast first and never cut before the deadline. Order after it: the
 * forecasts that can never be refilled (NWS, OnTheSnow), then the observations a later run reads again. In any other job
 * (ensembles-om.yml, blend.yml) there is no deadline and no cap. A source past its cap is aborted and recorded as failed with the reason; manifest.json
 * is rewritten (atomically) after every source, so a killed run still leaves a valid record of what completed.
 * ------------------------------------------------------------------ */

import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { createBudget, jobStart, requireDeadline, COLLECT_DEADLINE_S } from "./deadline.js";
import { createRunner } from "./run-sources.js";
import * as sf from "./snow-forecast.js";
import { readSwitch, resolveRoute, makeRelayFetch, routeAnnotations, routeFailure, prevRelayFailedFlag, ROUTE_KEY } from "./sf-route.js";
import { routeSummary } from "./sf-route-report.js";
import * as ens from "./ensembles.js";
import * as omfc from "./om-forecast.js";
import * as snotel from "./snotel.js";
import * as bcasws from "./bc-asws.js";
import * as eccc from "./eccc-daily.js";
import * as slf from "./slf.js";
import * as amedas from "./amedas.js";
import * as cocorahs from "./cocorahs.js";
import * as snodas from "./snodas.js";
import * as nws from "./nws.js";
import * as ots from "./onthesnow.js";

const root = new URL("../..", import.meta.url).pathname;
const outDir = process.argv[2];
if (!outDir) { console.error("usage: collect.js <outDir>"); process.exit(2); }

const log = (s) => console.error(s);
const { resorts } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
const fetchedAt = new Date().toISOString();
const runId = `${fetchedAt.slice(0, 16).replace(/:/g, "")}Z-${process.env.GITHUB_RUN_ID ?? "local"}`;
await mkdir(outDir, { recursive: true });

const js = jobStart(process.env, Date.now());
/* archive.yml sets ARCHIVE_DEADLINE_REQUIRED=1: without a usable job start the run stops here, before any source (paid or not) runs. */
const missing = requireDeadline(process.env, js);
if (missing) { console.log(`::error title=Archive Collect has no job start time::${missing}`); console.error(missing); process.exit(1); }
const budget = createBudget({ startMs: js.startMs, limited: js.limited });
if (js.problem) console.log(`::warning::${js.problem}`);
log(js.limited ? `deadline: ${COLLECT_DEADLINE_S} s from the ${js.anchor} start; ${Math.round((Date.now() - js.startMs) / 1000)} s already used before Collect` : "deadline: none (not the archive job)");
const manifest = { runId, fetchedAt, resorts: resorts.length, sources: {}, collect: { deadlineSeconds: js.limited ? COLLECT_DEADLINE_S : null, deadlineAnchor: js.anchor, usedBeforeCollectSeconds: Math.round((Date.now() - js.startMs) / 1000), complete: false, running: null } };

/* ONLY_SOURCES / SKIP_SOURCES (comma-separated source names) let one source
   run on its own schedule: the Open-Meteo ensembles run once a day, paced,
   in ensembles-om.yml (2026-11-11), and archive.yml skips them. A skipped
   source is left out of the manifest entirely — not counted as a failure. */
const only = (process.env.ONLY_SOURCES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const skip = (process.env.SKIP_SOURCES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const wanted = (name) => (!only.length || only.includes(name)) && !skip.includes(name);

const { run, writeManifest } = createRunner({ outDir, manifest, budget, wanted, log });
await writeManifest();   // from the first second there is a valid manifest (complete: false)

/* The paid scrape's network route (2026-12-21, relay trial; sf-route.js). Default and missing switch: direct, exactly as
   before. A problem (bad switch, relay chosen without its secrets) scrapes direct, is printed as ::error and ends the run red. */
const sfRoute = wanted("snow-forecast") ? resolveRoute({ ...(await readSwitch()), env: process.env, runNumber: process.env.GITHUB_RUN_NUMBER ?? 0, prevRelayFailed: prevRelayFailedFlag(process.env.ARCHIVE_PREV_RELAY_FAILED) }) : null;
if (sfRoute) {
  manifest.paidSourceRoute = { switch: ROUTE_KEY, ...sfRoute };
  log(`paid source route: ${sfRoute.mode}${sfRoute.requested !== sfRoute.mode ? ` (switch says ${sfRoute.requested})` : ""}${sfRoute.mode === "trial" ? `, first page asked ${sfRoute.order.join(" then ")}` : ""}`);
}
const sfIo = sfRoute && sfRoute.mode !== "direct" ? { relayFetch: makeRelayFetch({ url: process.env.SF_RELAY_URL, token: process.env.SF_RELAY_TOKEN }) } : undefined;
/* capAtMs (round 3, D5): when the source's time cap falls, so a routed scrape can set aside a relay too slow to finish
   before it. Infinity outside the archive job (no cap) is ignored there. Direct mode gets no io at all, as before. */
const sfResult = await run("snow-forecast", (sink, rawDir, { signal }) =>
  sf.collect({ resorts, sink, rawDir, fetchedAt, runId, log, signal, ...(sfIo ? { io: { ...sfIo, capAtMs: Date.now() + budget.capMsFor("snow-forecast") }, route: sfRoute } : {}) }));
/* The route's annotations (scrubbed, one line each): a switch problem, a missing switch file, the relay set aside for its own
   fault (D1: loud and red, never a quiet direct run while the trial measures nothing), stray relay errors. */
const sfAttempt = manifest.sources["snow-forecast"]?.attempt;
const sfRouteFailure = sfRoute ? routeFailure({ route: sfRoute, attempt: sfAttempt }) : null;
if (sfRoute) for (const line of routeAnnotations({ route: sfRoute, attempt: sfAttempt })) console.log(line);
if (sfRoute && process.env.GITHUB_STEP_SUMMARY) {
  try { await appendFile(process.env.GITHUB_STEP_SUMMARY, routeSummary({ route: sfRoute, attempt: sfAttempt })); }
  catch (e) { log(`could not write the route step summary: ${e.message}`); }
}

/* Snow-Forecast's mid elevation per resort, kept in the repo so the
   Previous Runs backfill can ask Open-Meteo for the right height for
   resorts the app's forecast.json does not carry (archiveOnly). Merged, so
   a resort missing from one run keeps its last value. Committed by archive.yml.
   Written right after Snow-Forecast (2026-12-21), so a Collect that is cut later still keeps it. */
if (sfResult?.elevations && Object.keys(sfResult.elevations).length) {
  const p = `${root}src/data/sf-elevations.json`;
  let prev = {};
  try { prev = JSON.parse(await readFile(p, "utf8")); } catch { /* first run */ }
  await writeFile(p, JSON.stringify({ ...prev, ...sfResult.elevations }, null, 1) + "\n");
}

/* Without a Snow-Forecast pass in this run (the paced ensemble job), use the
   mid elevations earlier runs saved, so Open-Meteo still downscales to the
   same height. */
let savedElevations = {};
try { savedElevations = JSON.parse(await readFile(`${root}src/data/sf-elevations.json`, "utf8")); } catch { /* none yet */ }
await run("open-meteo-ensemble", (sink, rawDir) =>
  ens.collect({ resorts, elevations: { ...savedElevations, ...(sfResult?.elevations ?? {}) }, sink, rawDir, fetchedAt, runId, log }));

// Live ECMWF / GFS / GEM for the blend (2026-11-16): own daily job, blend.yml.
await run("open-meteo-forecast", (sink, rawDir) =>
  omfc.collect({ resorts, elevations: { ...savedElevations, ...(sfResult?.elevations ?? {}) }, sink, rawDir, fetchedAt, runId, log }));

/* Order (2026-12-21): the forecasts that can NEVER be refilled come first (NWS and OnTheSnow are snapshots as issued), right after
   Snow-Forecast; then the observations that a later run reads again (SNOTEL 36 h hourly / 3 d daily, ECCC 30 d, SLF, AMeDAS,
   CoCoRaHS, SNODAS and BC ASWS 3 d). If the shared deadline is ever short, what is lost is what can be recovered. */
await run("nws", (sink, rawDir) =>
  nws.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

await run("onthesnow", (sink, rawDir) =>
  ots.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

await run("snotel", (sink, rawDir) =>
  snotel.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

await run("bc-asws", (sink, rawDir) =>
  bcasws.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

// Environment Canada daily climate stations: snowfall, precipitation, snow on the ground, temperature (2026-11-22).
await run("eccc-daily", (sink, rawDir) =>
  eccc.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

// Swiss / Alpine ground truth (2026-11-11).
await run("slf", (sink, rawDir) =>
  slf.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

// Japanese ground truth (2026-11-11).
await run("amedas", (sink, rawDir) =>
  amedas.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

// US/Canada volunteer snowfall reports (2026-11-11).
await run("cocorahs", (sink, rawDir) =>
  cocorahs.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

// SNODAS gridded snowpack analysis, US + southern Canada (2026-11-11).
await run("snodas", (sink, rawDir) =>
  snodas.collect({ resorts, sink, rawDir, fetchedAt, runId, log }));

manifest.collect.complete = true;
manifest.collect.endedAt = new Date().toISOString();
await writeManifest();

const failed = Object.entries(manifest.sources).filter(([, s]) => !s.ok);
log(`\nrun ${runId}`);
for (const [name, s] of Object.entries(manifest.sources)) log(`  ${s.ok ? "✓" : "✗"} ${name}: ${s.rows} rows`);
if (failed.length) {
  log(`\nFAILED: ${failed.map(([n]) => n).join(", ")} — what succeeded is still written and uploaded.`);
  if (sfRouteFailure) log(`ROUTE PROBLEM too: ${sfRouteFailure}`);
  // One annotation per failed source: annotations show on the run page and
  // through the public API, so the cause can be read without the job log.
  // Messages are error text from our own code (no data values, no secrets).
  if (process.env.GITHUB_ACTIONS) {
    const clean = (t) => String(t ?? "").replace(/[\r\n]+/g, " ").slice(0, 400);
    for (const [name, s] of failed) {
      if (/snow-forecast/.test(name)) { // paid: don't name it or quote it in public annotations
        console.log(`::error title=archive source failed::a paid source failed (${s.attempt?.status ?? "unknown"}) — see the Collect step`);
        continue;
      }
      const why = s.error ?? (s.failures?.length ? s.failures.slice(0, 3).join(" | ") : "returned ok=false");
      console.log(`::error title=archive source ${name} failed::${clean(why)}`);
    }
  }
  process.exit(1);
}
/* A route problem with every source fine (a broken switch, or the relay set aside for its own fault): the data is in
   (scraped direct), but the run is red so it is seen. The retry step does not start a paid re-scrape: the paid source is ok. */
if (sfRouteFailure) {
  log(`\nROUTE PROBLEM: ${sfRouteFailure}`);
  process.exit(1);
}
/* Leave at once: a source stopped at its cap may still have a request in flight (bc-asws and snodas fetch without the shared
   context), and it must not hold the step open. */
process.exit(0);
