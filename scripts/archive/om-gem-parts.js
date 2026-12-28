/* ------------------------------------------------------------------ *
 * GEM's three component models from Open-Meteo, asked apart, ARCHIVE ONLY.
 *
 * 2026-12-27: `gem_seamless` (what the blend reads, om-forecast.js) is a splice
 * of HRDPS (to ~48 h), RDPS (to ~84 h) and GDPS, and the pieces disagree (GEM
 * check, run 52136414034). The pieces can only be scored later if they are
 * saved as issued. Nothing reads these sources; the blend still reads
 * gem_seamless exactly as before (test/om-gem-parts.test.js).
 *
 *   node scripts/archive/om-gem-parts.js <outDir>
 *
 * ONE model per request, on purpose (probe run 52181052028): in a multi-model
 * request where only one model covers the point, the series come back WITHOUT a
 * model suffix, so they could be filed under the wrong model. Asked alone, the
 * series are that model's, lat/lon are that model's own cell, and a point
 * outside the domain (HRDPS / RDPS outside North America, HRDPS south of about
 * 40 N) is HTTP 400 "No data is available for this location": not a failure,
 * no rows.
 *
 * Once per model run: each model's meta.json names its newest run; if the
 * bucket has om-gem-parts/done/<model>/<run>.json that model is skipped. The
 * workflow (om-gem-parts.yml) uploads a marker only after the data, and the
 * script writes one only when every resort inside the domain was fetched and
 * the run did not change during the pass.
 *
 * App resorts only (the ones om-forecast.js fetches), same requested elevation,
 * same row shape: 6-hour blocks plus hourly `temp`. Added: hourly `precip_1h`
 * (a separate variable, so summing `precip` never counts water twice).
 *
 * No model run is asked for more than MAX_TRIES times. Each pass writes
 * om-gem-parts/tries/<model>/<run>/<runId>.json BEFORE its first request, so a
 * pass that dies or cannot upload still counts, and a bucket that cannot be
 * written stops the model before anything is requested.
 *
 * Requests, one weighted call each: 70 (app resorts today) per model run, HRDPS
 * and RDPS 4 runs a day, GDPS 2: 700 a day (free tier 10,000; 600 a minute,
 * 5,000 an hour), at most 210 in one pass, one every ~3 s. Worst case, every run
 * incomplete three times and each pass going round twice: about 4,200 a day.
 * ------------------------------------------------------------------ */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { toBlocks } from "./ensembles.js";
import { coordsOf, fetchText, rowSink, saveRaw, sleep } from "./common.js";

export const PARSER_VERSION = "om-gem-parts-1";
export const FLAG = "ops.gemPartsArchive";
export const URL_BASE = "https://api.open-meteo.com/v1/forecast";
// Shortest horizon first: its runs are replaced soonest. `meta` = Open-Meteo's run-metadata id for the same model.
export const PARTS = [
  { model: "gem_hrdps_continental", meta: "cmc_gem_hrdps", regional: true },
  { model: "gem_regional", meta: "cmc_gem_rdps_10km", regional: true },
  { model: "gem_global", meta: "cmc_gem_gdps_15km", regional: false },
];
// Which resorts a regional model MUST cover. For these, "no data for this location" is a failure, never "outside".
// RDPS covers all of the North American ski country. HRDPS stops somewhere south of 45 N; the named resorts south of that
// line are inside it (the first four are on its grid in our own msc-hrdps records; the rest sit well inside the published
// grid, verifier check 2026-12-27).
export const HRDPS_SOUTH_OF_45 = new Set(["big-sky", "jackson-hole", "grand-targhee", "sun-valley",
  "mt-bachelor", "blue-mountain", "whiteface", "gore", "stowe", "killington", "pico", "jay-peak", "stratton", "sugarbush",
  "smugglers-notch", "mount-snow"]);
export function mustCover(model, resort, [lat, lon]) {
  if (!(lat >= 30 && lat <= 70 && lon >= -170 && lon <= -50)) return model === "gem_global";
  return model !== "gem_hrdps_continental" || lat >= 45 || HRDPS_SOUTH_OF_45.has(resort.id);
}
export const sourceOf = (model) => `open-meteo-${model}`;
export const HOURLY = ["precipitation", "temperature_2m"];
export const FORECAST_DAYS = 11;
export const SETTLE_S = 600;               // Open-Meteo: its servers agree on a new run about 10 min after it is available
export const STALE_H = 36;                 // GDPS runs are 12 h apart and arrive hours late; older than this is a dead id or feed
export const MIN_OK_RATIO = 0.9;
export const BUDGET_MS = 20 * 60e3;        // the pass stops here and uploads what it has (the job limit is 30 min)
export const MAX_TRIES = 3;                // passes that may ask for one model run; then it is left as it is
const OUTSIDE = "No data is available for this location";

const iso = (unix) => new Date(unix * 1000).toISOString();
export const runKey = (meta) => iso(meta.last_run_initialisation_time).slice(0, 13).replace(/[-T]/g, "");   // yyyymmddHH
export const runLabel = (meta) => `latest_run=${iso(meta.last_run_initialisation_time).slice(0, 13)}Z`;
export const markerKey = (model, run) => `om-gem-parts/done/${model}/${run}.json`;
export const triesPrefix = (model, run) => `om-gem-parts/tries/${model}/${run}/`;

export async function readMeta(part, fetchImpl = fetchText, delayMs = 5000) {
  const { status, text } = await fetchImpl(`https://api.open-meteo.com/data/${part.meta}/static/meta.json`, { retries: 3, delayMs, timeoutMs: 30000 });
  if (status !== 200) throw new Error(`${part.meta} meta.json: HTTP ${status}`);
  const m = JSON.parse(text);
  if (!Number.isFinite(m.last_run_initialisation_time) || !Number.isFinite(m.last_run_availability_time))
    throw new Error(`${part.meta} meta.json has no run initialisation / availability time`);
  return m;
}

/** One single-model response (series come back without a model suffix) -> archive rows. A missing hour is no row, never
 *  zero. Throws rather than archive a response that lacks either variable. An hour's precipitation is the hour ENDING at
 *  its stamp (as in toBlocks); temp is the value AT its stamp, written like om-forecast.js writes it. */
export function partToRows(json, { model, resort, elevation, fetchedAt, runId }) {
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
  const base = { source: sourceOf(model), kind: "forecast", resort_id: resort.id, tier: "mid", model,
    elevation_m: elevation ?? json.elevation ?? null, lat: json.latitude, lon: json.longitude,
    issued_at: fetchedAt, fetched_at: fetchedAt, run_id: runId, parser_version: PARSER_VERSION };
  const rows = [];
  for (const b of toBlocks(h.time, series)) {
    for (const [variable, value, unit] of b.values) {
      if (value != null) rows.push({ ...base, valid_start: b.valid_start, valid_end: b.valid_end, variable, value, unit });
    }
  }
  h.time.forEach((t, i) => {
    const at = Date.parse(`${t}Z`), temp = series.temperature_2m[i], mm = series.precipitation[i];
    const span = (from) => ({ valid_start: new Date(from).toISOString(), valid_end: new Date(from + 3600e3).toISOString() });
    if (typeof temp === "number" && Number.isFinite(temp)) rows.push({ ...base, ...span(at), variable: "temp", value: temp, unit: "C" });
    if (typeof mm === "number" && Number.isFinite(mm)) rows.push({ ...base, ...span(at - 3600e3), variable: "precip_1h", value: mm, unit: "mm" });
  });
  return rows;
}

/** One paced pass for one model, a second try at the end for whatever failed. A rate limit stops the whole run. */
export async function collectPart({ part, resorts, elevations, rawDir, fetchedAt, runId, log, fetchImpl = fetchText,
  gapMs = 3000, pauseMs = 30000, retryDelayMs = 5000, deadline = Infinity, now = Date.now }) {
  const source = sourceOf(part.model), rows = [], done = new Set(), outside = new Set(), errors = new Map();
  let stopped = null, rateLimited = false;
  for (let pass = 1; pass <= 2 && !stopped; pass++) {
    const todo = resorts.filter((r) => !done.has(r.id) && !outside.has(r.id));
    if (!todo.length) break;
    if (pass === 2) { log(`${source}: ${todo.length} resort(s) failed the first pass; retrying after ${pauseMs / 1000} s`); await sleep(pauseMs); }
    for (const resort of todo) {
      if (now() > deadline) { stopped = "time budget spent"; break; }
      const c = coordsOf(resort);
      if (!c) { errors.set(resort.id, "no coordinates"); continue; }
      const elevation = elevations[resort.id] ?? null;
      const q = new URLSearchParams({ latitude: c[0], longitude: c[1], models: part.model, hourly: HOURLY.join(","),
        forecast_days: String(FORECAST_DAYS), timezone: "GMT", timeformat: "iso8601" });
      if (elevation) q.set("elevation", String(elevation));
      try {
        const { status, text } = await fetchImpl(`${URL_BASE}?${q}`, { retries: 2, delayMs: retryDelayMs, retry429: false, timeoutMs: 30000 });
        if (status === 400 && part.regional && text.includes(OUTSIDE) && !mustCover(part.model, resort, c)) {
          outside.add(resort.id);
          errors.delete(resort.id);
        } else {
          if (status !== 200) throw new Error(`HTTP ${status}: ${text.slice(0, 200)}`);
          const got = partToRows(JSON.parse(text), { model: part.model, resort, elevation, fetchedAt, runId });
          await saveRaw(`${rawDir}/${resort.id}.json.gz`, text);
          for (const r of got) rows.push(r);
          done.add(resort.id);
          errors.delete(resort.id);
        }
      } catch (e) {
        errors.set(resort.id, e.message);
        log(`  ✗ ${source} ${resort.id}: ${e.message}`);
        if (e.rateLimited) { stopped = `RATE LIMITED at ${resort.id}`; rateLimited = true; break; }
      }
      await sleep(gapMs);
    }
  }
  const failures = resorts.filter((r) => !done.has(r.id) && !outside.has(r.id)).map((r) => `${r.id}: ${errors.get(r.id) ?? "not fetched"}`);
  if (stopped) failures.unshift(`stopped: ${stopped}`);
  return { rows, got: done.size, inDomain: resorts.length - outside.size, outside: [...outside], failures, rateLimited };
}

/** Is the marker for this model run in the bucket? `aws s3 ls` of a key that is not there exits 1 and prints nothing;
 *  anything else (credentials, network) throws, so a broken check is never read as "not collected" or as "collected". */
export function markerExists(key, { env = process.env, exec = execFileSync } = {}) {
  try {
    const out = exec("aws", ["s3", "ls", `s3://${env.R2_BUCKET}/${key}`,
      "--endpoint-url", `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return String(out).includes(key.split("/").pop());
  } catch (e) {
    if (e.status === 1 && !String(e.stderr ?? "").trim() && !String(e.stdout ?? "").trim()) return false;
    throw new Error(`could not look for the done marker: ${String(e.stderr ?? e.message).trim().slice(0, 300)}`);
  }
}

const s3 = (env, key) => [`s3://${env.R2_BUCKET}/${key}`, `--endpoint-url`, `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`];

/** How many passes have already asked for this model run. Same rule as markerExists: only a silent exit 1 means none. */
export function countTries(prefix, { env = process.env, exec = execFileSync } = {}) {
  const [url, ...rest] = s3(env, prefix);
  try {
    const out = exec("aws", ["s3", "ls", url, ...rest], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return String(out).split("\n").filter((l) => l.trim().endsWith(".json")).length;
  } catch (e) {
    if (e.status === 1 && !String(e.stderr ?? "").trim() && !String(e.stdout ?? "").trim()) return 0;
    throw new Error(`could not count earlier tries: ${String(e.stderr ?? e.message).trim().slice(0, 300)}`);
  }
}

export function recordTry(key, { env = process.env, exec = execFileSync } = {}) {
  const [url, ...rest] = s3(env, key);
  exec("aws", ["s3", "cp", "-", url, ...rest, "--only-show-errors"], { input: "{}", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
}

const oneLine = (s) => String(s).replace(/[\r\n]+/g, " ").slice(0, 400);

/** Every model on its own: one that fails or has nothing new never stops the others. Returns { code, outputs, message }. */
export async function run(outDir, { flags, resorts: all, elevations, env = process.env, fetchImpl = fetchText, hasMarker = markerExists,
  triesSoFar = countTries, noteTry = recordTry,
  log = (s) => console.error(s), now = Date.now, timing = {} }) {
  if (flags?.[FLAG] !== "on") {
    const message = `switch ${FLAG} is not "on": nothing fetched`;
    log(`om-gem-parts: ${message}`);
    return { code: 0, outputs: { collected: "false" }, message };
  }
  const resorts = all.filter((r) => !r.archiveOnly);
  const fetchedAt = new Date(now()).toISOString();
  const runId = `${fetchedAt.slice(0, 16).replace(/:/g, "")}Z-gemparts-${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
  const deadline = now() + (timing.budgetMs ?? BUDGET_MS);
  const sources = {}, messages = [];
  let code = 0, total = 0, rateLimited = false;

  const fail = (source, message) => {
    code = 1;
    console.log(`::error title=archive source ${source} failed::${oneLine(message)}`);
  };

  for (const [at, part] of PARTS.entries()) {
    const source = sourceOf(part.model);
    const say = (m) => { log(`${source}: ${m}`); messages.push(`${source}: ${m}`); };
    try {
      if (rateLimited) throw new Error("not asked: an earlier model in this pass was rate limited");
      const meta = await readMeta(part, fetchImpl, timing.retryDelayMs);
      const ageH = (now() / 1000 - meta.last_run_initialisation_time) / 3600;
      if (ageH > STALE_H) throw new Error(`newest run is ${runLabel(meta).slice(11)}, ${ageH.toFixed(0)} h old: a dead model id or a stalled feed`);
      if (now() / 1000 - meta.last_run_availability_time < SETTLE_S) { say(`skip: ${runLabel(meta)} became available under ${SETTLE_S / 60} min ago, the next pass takes it`); continue; }
      const key = runKey(meta);
      if (await hasMarker(markerKey(part.model, key), { env })) { say(`skip: run ${key} is already archived (${markerKey(part.model, key)})`); continue; }
      const tries = await triesSoFar(triesPrefix(part.model, key), { env });
      if (tries >= MAX_TRIES) {
        say(`skip: run ${key} was asked for ${tries} times and is still incomplete: no more requests for it`);
        console.log(`::warning title=${source} gave up::run ${key} is incomplete after ${tries} tries and will not be asked for again.`);
        continue;
      }
      // A try is charged only when requests can follow. Each model gets an equal share of the time left, so a slow one
      // cannot use up the others' turns; time it does not use passes on.
      if (now() >= deadline) throw new Error("not asked: the pass's time budget was spent before this model's turn");
      const partDeadline = now() + (deadline - now()) / (PARTS.length - at);
      await noteTry(`${triesPrefix(part.model, key)}${runId}.json`, { env });

      const res = await collectPart({ part, resorts, elevations, rawDir: `${outDir}/raw/${source}`, fetchedAt, runId, log, fetchImpl, now, deadline: partDeadline, ...timing });
      rateLimited = res.rateLimited;
      // The label says which run Open-Meteo called newest. If that changed (or cannot be re-read) during the pass, rows may
      // be from either run: keep them, unlabelled, and leave the marker off so the next pass fetches the new run whole.
      let same = false;
      try { same = runKey(await readMeta(part, fetchImpl, timing.retryDelayMs)) === key; }
      catch (e) { log(`  ✗ ${source}: could not re-read meta.json after the pass: ${e.message}`); }
      let count = 0;
      if (res.rows.length) {
        await mkdir(`${outDir}/rows`, { recursive: true });
        const sink = await rowSink(`${outDir}/rows/${source}.ndjson.gz`);
        for (const r of res.rows) sink.write({ ...r, period_label: same ? runLabel(meta) : null });
        await sink.close();
        count = sink.count;
      }
      total += count;
      const ok = res.got > 0 && res.got / res.inDomain >= MIN_OK_RATIO && !res.rateLimited;
      const complete = ok && same && res.got === res.inDomain;
      sources[source] = { ok, complete, requests: res.got, tried: res.inDomain, outsideDomain: res.outside, rows: count,
        modelRun: { key, sameAfterPass: same, meta: { last_run_initialisation_time: meta.last_run_initialisation_time, last_run_availability_time: meta.last_run_availability_time } },
        failures: res.failures };
      const message = `run ${key}: ${res.got}/${res.inDomain} resorts (${res.outside.length} outside the model's domain), ${count} rows` +
        `${same ? "" : "; the model run CHANGED or could not be re-read during the pass"}${res.failures.length ? `; missing: ${res.failures.slice(0, 5).join(" | ")}` : ""}`;
      say(message);
      if (complete) {
        await mkdir(`${outDir}/done/${part.model}`, { recursive: true });
        await writeFile(`${outDir}/done/${part.model}/${key}.json`, JSON.stringify({ runId, fetchedAt, ...sources[source] }));
      } else console.log(`::warning title=${source} incomplete::${oneLine(message)}. No done marker: ${tries + 1 < MAX_TRIES ? "the next pass fetches this run again" : `that was try ${MAX_TRIES} of ${MAX_TRIES}, the run is left as it is`}.`);
      // The last try is red even when most resorts came: what is missing now stays missing.
      if (!ok || (!complete && tries + 1 >= MAX_TRIES)) fail(source, message);
    } catch (e) {
      sources[source] = { ok: false, complete: false, rows: 0, failures: [e.message] };
      say(`FAILED: ${e.message}`);
      fail(source, e.message);
    }
  }

  const fetched = Object.values(sources).some((s) => s.rows > 0 || !s.ok);
  if (fetched) {   // a pass that only skipped leaves no run record
    await mkdir(outDir, { recursive: true });
    await writeFile(`${outDir}/manifest.json`, JSON.stringify({ runId, fetchedAt, resorts: resorts.length, sources }, null, 1));
  }
  return { code, outputs: { collected: String(total > 0), record: String(fetched), run_id: runId }, message: messages.join("\n") };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const outDir = process.argv[2];
  if (!outDir) { console.error("usage: om-gem-parts.js <outDir>"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  const json = async (p) => JSON.parse(await readFile(`${root}${p}`, "utf8"));
  try {
    const r = await run(outDir, { flags: await json("public/flags.json"), resorts: (await json("src/data/resorts.json")).resorts,
      elevations: await json("src/data/sf-elevations.json") });
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, Object.entries(r.outputs).map(([k, v]) => `${k}=${v}\n`).join(""));
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${r.message}\n`);
    process.exit(r.code);
  } catch (e) {
    console.log(`::error title=archive source om-gem-parts failed::${oneLine(e.message)}`);
    process.exit(1);
  }
}
