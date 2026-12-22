#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * ECMWF IFS HRES 9 km from Open-Meteo (`ecmwf_ifs`), ARCHIVE ONLY.
 *
 * Brian, 2026-12-22: start saving it as issued. It must NOT enter the blend,
 * the verify scores, the app or any existing score until a separate,
 * pre-registered test. So it has its OWN source name, `open-meteo-ifs9`, which
 * no reader asks for (test/om-ifs9.test.js keeps it that way), and it is not
 * part of collect.js or of om-forecast.js's MODELS.
 *
 *   node scripts/archive/om-ifs9.js <outDir>
 *
 * Once per model run: Open-Meteo's meta.json names the newest run; if the
 * bucket already has om-ifs9/done/<run>.json nothing is fetched. The workflow
 * (om-ifs9.yml) writes that marker only after the upload, and only when every
 * resort was fetched and the run did not change during the pass.
 *
 * Every resort (archiveOnly too: they have truth and Previous Runs history).
 * 119 requests x 1.14 weighted calls (16 days) = ~136 a run, ~544 a day at
 * 4 runs a day, of the free tier's 10,000.
 * ------------------------------------------------------------------ */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { toBlocks } from "./ensembles.js";
import { coordsOf, fetchText, rowSink, saveRaw, sleep } from "./common.js";

export const SOURCE = "open-meteo-ifs9";
export const MODEL = "ecmwf_ifs";
export const PARSER_VERSION = "om-ifs9-1";
export const FLAG = "ops.ifsHresArchive";
export const URL_BASE = "https://api.open-meteo.com/v1/forecast";
export const META_URL = `https://api.open-meteo.com/data/${MODEL}/static/meta.json`;
export const HOURLY = ["precipitation", "temperature_2m"];
export const FORECAST_DAYS = 16;          // a 00/12 UTC run reaches 360 h; a 12 UTC run ends on the 16th calendar day
export const SETTLE_S = 600;              // Open-Meteo: its servers agree on a new run about 10 min after it is available
export const STALE_H = 36;                // runs are 6 h apart and arrive ~6.5 h late; older than this is a dead id or feed
export const MIN_OK_RATIO = 0.9;
export const BUDGET_MS = 20 * 60e3;       // the pass stops here and uploads what it has (the job limit is 30 min)

const iso = (unix) => new Date(unix * 1000).toISOString();
export const runKey = (meta) => iso(meta.last_run_initialisation_time).slice(0, 13).replace(/[-T]/g, "");   // yyyymmddHH
export const runLabel = (meta) => `latest_run=${iso(meta.last_run_initialisation_time).slice(0, 13)}Z`;

export async function readMeta(fetchImpl = fetchText, delayMs = 5000) {
  const { status, text } = await fetchImpl(META_URL, { retries: 3, delayMs, timeoutMs: 30000 });
  if (status !== 200) throw new Error(`meta.json: HTTP ${status}`);
  const m = JSON.parse(text);
  if (!Number.isFinite(m.last_run_initialisation_time) || !Number.isFinite(m.last_run_availability_time))
    throw new Error("meta.json has no run initialisation / availability time");
  return m;
}

/** One single-model response (series come back without a model suffix) -> archive rows, same shape as om-forecast.js:
 *  6-hour blocks plus one `temp` row per hour. A missing hour is no row, never zero. Throws rather than archive a
 *  response that lacks either variable. */
export function ifs9ToRows(json, { resort, elevation, fetchedAt, runId }) {
  const h = json.hourly;
  if (!h?.time?.length) throw new Error("no hourly.time in response");
  const series = {};
  for (const v of HOURLY) {
    const want = v === "precipitation" ? "mm" : "°C";
    if (!Array.isArray(h[v]) || json.hourly_units?.[v] !== want)
      throw new Error(`${v}: missing or not in ${want} (got ${json.hourly_units?.[v]}); the response shape may have changed`);
    if (!h[v].some((x) => typeof x === "number")) throw new Error(`${v}: every hour is empty`);
    series[v] = h[v];
  }
  const base = { source: SOURCE, kind: "forecast", resort_id: resort.id, tier: "mid", model: MODEL,
    elevation_m: elevation ?? json.elevation ?? null, lat: json.latitude, lon: json.longitude,
    issued_at: fetchedAt, fetched_at: fetchedAt, run_id: runId, parser_version: PARSER_VERSION };
  const rows = [];
  for (const b of toBlocks(h.time, series)) {
    for (const [variable, value, unit] of b.values) {
      if (value != null) rows.push({ ...base, valid_start: b.valid_start, valid_end: b.valid_end, variable, value, unit });
    }
  }
  series.temperature_2m.forEach((v, i) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return;
    const vs = new Date(`${h.time[i]}Z`).toISOString();
    rows.push({ ...base, valid_start: vs, valid_end: new Date(Date.parse(vs) + 3600e3).toISOString(), variable: "temp", value: v, unit: "C" });
  });
  return rows;
}

/** One paced pass, a second try at the end for whatever failed. A rate limit stops the pass. */
export async function collect({ resorts, elevations, rawDir, fetchedAt, runId, log, fetchImpl = fetchText,
  gapMs = 3000, pauseMs = 30000, retryDelayMs = 5000, budgetMs = BUDGET_MS, now = Date.now }) {
  const start = now(), rows = [], done = new Set(), errors = new Map();
  let stopped = null;
  for (let pass = 1; pass <= 2 && !stopped; pass++) {
    const todo = resorts.filter((r) => !done.has(r.id));
    if (!todo.length) break;
    if (pass === 2) { log(`${SOURCE}: ${todo.length} resort(s) failed the first pass; retrying after ${pauseMs / 1000} s`); await sleep(pauseMs); }
    for (const resort of todo) {
      if (now() - start > budgetMs) { stopped = `time budget of ${budgetMs / 60e3} min spent`; break; }
      const c = coordsOf(resort);
      if (!c) { errors.set(resort.id, "no coordinates"); continue; }
      const elevation = elevations[resort.id] ?? null;
      const q = new URLSearchParams({ latitude: c[0], longitude: c[1], models: MODEL, hourly: HOURLY.join(","),
        forecast_days: String(FORECAST_DAYS), timezone: "GMT", timeformat: "iso8601" });
      if (elevation) q.set("elevation", String(elevation));
      try {
        const { status, text } = await fetchImpl(`${URL_BASE}?${q}`, { retries: 2, delayMs: retryDelayMs, retry429: false, timeoutMs: 30000 });
        if (status !== 200) throw new Error(`HTTP ${status}: ${text.slice(0, 200)}`);
        const got = ifs9ToRows(JSON.parse(text), { resort, elevation, fetchedAt, runId });
        await saveRaw(`${rawDir}/${resort.id}.json.gz`, text);
        for (const r of got) rows.push(r);
        done.add(resort.id);
        errors.delete(resort.id);
      } catch (e) {
        errors.set(resort.id, e.message);
        log(`  ✗ ${SOURCE} ${resort.id}: ${e.message}`);
        if (e.rateLimited) { stopped = `RATE LIMITED at ${resort.id}`; break; }
      }
      await sleep(gapMs);
    }
  }
  const failures = resorts.filter((r) => !done.has(r.id)).map((r) => `${r.id}: ${errors.get(r.id) ?? "not fetched"}`);
  if (stopped) failures.unshift(`stopped: ${stopped}`);
  return { rows, got: done.size, total: resorts.length, failures, rateLimited: !!stopped?.startsWith("RATE") };
}

/** Is the marker for this run in the bucket? `aws s3 ls` of a key that is not there exits 1 and prints nothing;
 *  anything else (credentials, network) throws, so a broken check is never read as "not collected" or as "collected". */
export function markerExists(key, { env = process.env, exec = execFileSync } = {}) {
  try {
    const out = exec("aws", ["s3", "ls", `s3://${env.R2_BUCKET}/om-ifs9/done/${key}.json`,
      "--endpoint-url", `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return String(out).includes(`${key}.json`);
  } catch (e) {
    if (e.status === 1 && !String(e.stderr ?? "").trim() && !String(e.stdout ?? "").trim()) return false;
    throw new Error(`could not look for the done marker: ${String(e.stderr ?? e.message).trim().slice(0, 300)}`);
  }
}

/** Returns { code, outputs, message }. Writes rows, raw files and manifest.json under outDir when it fetches. */
export async function run(outDir, { flags, resorts, elevations, env = process.env, fetchImpl = fetchText, hasMarker = markerExists,
  log = (s) => console.error(s), now = Date.now, timing = {} }) {
  const skip = (message) => { log(`${SOURCE}: ${message}`); return { code: 0, outputs: { collected: "false" }, message }; };
  if (flags?.[FLAG] !== "on") return skip(`switch ${FLAG} is not "on": nothing fetched`);
  const meta = await readMeta(fetchImpl, timing.retryDelayMs);
  const ageH = (now() / 1000 - meta.last_run_initialisation_time) / 3600;
  if (ageH > STALE_H) throw new Error(`newest ${MODEL} run is ${runLabel(meta).slice(11)}, ${ageH.toFixed(0)} h old: a dead model id or a stalled feed`);
  if (now() / 1000 - meta.last_run_availability_time < SETTLE_S) return skip(`${runLabel(meta)} became available under ${SETTLE_S / 60} min ago: next wake takes it`);
  const key = runKey(meta);
  if (await hasMarker(key, { env })) return skip(`skip: run ${key} is already archived (om-ifs9/done/${key}.json)`);

  const fetchedAt = new Date(now()).toISOString();
  const runId = `${fetchedAt.slice(0, 16).replace(/:/g, "")}Z-${env.GITHUB_RUN_ID ?? "local"}`;
  await mkdir(`${outDir}/rows`, { recursive: true });
  const res = await collect({ resorts, elevations, rawDir: `${outDir}/raw/${SOURCE}`, fetchedAt, runId, log, fetchImpl, now, ...timing });

  // The label says which run Open-Meteo called newest. If that changed (or cannot be re-read) during the pass, rows may be
  // from either run: keep them, unlabelled, and leave the marker off so the next wake fetches the new run whole.
  let same = false;
  try { same = runKey(await readMeta(fetchImpl, timing.retryDelayMs)) === key; }
  catch (e) { log(`  ✗ ${SOURCE}: could not re-read meta.json after the pass: ${e.message}`); }
  const sink = await rowSink(`${outDir}/rows/${SOURCE}.ndjson.gz`);
  for (const r of res.rows) sink.write({ ...r, period_label: same ? runLabel(meta) : null });
  await sink.close();

  const ok = res.got / res.total >= MIN_OK_RATIO && !res.rateLimited;
  const complete = same && res.got === res.total;
  await writeFile(`${outDir}/manifest.json`, JSON.stringify({ runId, fetchedAt, resorts: res.total, modelRun: { key, sameAfterPass: same, meta },
    sources: { [SOURCE]: { ok, complete, requests: res.got, tried: res.total, rows: sink.count, failures: res.failures } } }, null, 1));
  const message = `run ${key}: ${res.got}/${res.total} resorts, ${sink.count} rows${same ? "" : "; the model run CHANGED or could not be re-read during the pass"}` +
    (res.failures.length ? `; missing: ${res.failures.slice(0, 5).join(" | ")}` : "");
  log(`${SOURCE}: ${message}`);
  if (!complete) console.log(`::warning title=open-meteo-ifs9 incomplete::${message.replace(/[\r\n]+/g, " ").slice(0, 400)}. No done marker: the next wake fetches this run again.`);
  if (!ok) console.log(`::error title=archive source ${SOURCE} failed::${message.replace(/[\r\n]+/g, " ").slice(0, 400)}`);
  return { code: ok ? 0 : 1, outputs: { collected: String(sink.count > 0), complete: String(complete), run_key: key }, message };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const outDir = process.argv[2];
  if (!outDir) { console.error("usage: om-ifs9.js <outDir>"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  const json = async (p) => JSON.parse(await readFile(`${root}${p}`, "utf8"));
  try {
    const r = await run(outDir, { flags: await json("public/flags.json"), resorts: (await json("src/data/resorts.json")).resorts,
      elevations: await json("src/data/sf-elevations.json") });
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, Object.entries(r.outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${SOURCE}: ${r.message}\n`);
    process.exit(r.code);
  } catch (e) {
    console.log(`::error title=archive source ${SOURCE} failed::${String(e.message).replace(/[\r\n]+/g, " ").slice(0, 400)}`);
    process.exit(1);
  }
}
