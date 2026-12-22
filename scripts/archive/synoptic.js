#!/usr/bin/env node
/* Synoptic Weather API capture (PAID source, bought as a time-limited trial). 2026-12-22.
 *
 *   node scripts/archive/synoptic.js <probe|daily|backfill> [--max-minutes N] [--since YYYY-MM-DD]
 *
 * Stores every response AS RETURNED, gzipped, in the PRIVATE bucket under paid/synoptic/. Parses nothing into values;
 * missing stays missing. Every station within RADIUS_MILES of every resort, all elevations, all variables, QC flags.
 *
 *   paid/synoptic/raw/metadata/<runId>/<resort>.json.gz      station metadata, period of record, restricted flag
 *   paid/synoptic/raw/live/<runId>/b<batch>.json.gz          the daily pull (last 72 h, or since the last good one)
 *   paid/synoptic/raw/history/<from>_<to>/b<batch>.json.gz   backfill, one 7-day block per batch of stations
 *   paid/synoptic/roster.json  probe.json  state.json
 *   paid/synoptic/manifest/<runId>.json  gaps/<runId>.json
 *
 * The repo and its logs are PUBLIC: this prints counts only. The token goes only into the request URL; no URL, message
 * from the service or station id is ever printed. Docs read 2026-12-22 (docs.synopticdata.com/services/: metadata,
 * time-series, json-output-format, api-performance-and-limits). */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { coordsOf } from "./common.js";

export const API = "https://api.synopticdata.com/v2/";
export const PREFIX = "paid/synoptic/";
export const RADIUS_MILES = 25;      // about 40 km: the mountain, its valleys and the passes around it
export const NEAR_MILES = 10;        // fetched first, with every station that has a snow sensor
export const BATCH = 50;             // stations per request: 50 x 7 days = 8,400 station-hours (limit 100,000)
export const BLOCK_DAYS = 7;
export const LIVE_HOURS = 72;
export const DEFAULT_SINCE = "2022-11-01";
export const HISTORY_AGES_DAYS = [1, 3, 6, 6.9, 8, 13, 30, 90, 365, 730, 1095, 1460];
const HOUR = 3600e3, DAY = 24 * HOUR;
const BACKOFF_S = [30, 60, 120, 240];

/* ------------------------------------------------------------ storage */
export function r2Store({ env = process.env, exec = execFileSync } = {}) {
  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const aws = (args) => exec("aws", [...args, "--endpoint-url", endpoint], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
  const withTmp = (fn) => {
    const dir = mkdtempSync(join(tmpdir(), "syn-"));
    try { return fn(join(dir, "o")); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  return {
    list(prefix) {
      const out = String(aws(["s3api", "list-objects-v2", "--bucket", env.R2_BUCKET, "--prefix", prefix, "--query", "Contents[].Key", "--output", "json"])).trim();
      return (out ? JSON.parse(out) : null) ?? [];
    },
    get(key) {
      if (!this.list(key).includes(key)) return null;    // absent; a failed call throws
      return withTmp((f) => { aws(["s3api", "get-object", "--bucket", env.R2_BUCKET, "--key", key, f]); return readFileSync(f); });
    },
    put(key, body) {
      withTmp((f) => { writeFileSync(f, body); aws(["s3api", "put-object", "--bucket", env.R2_BUCKET, "--key", key, "--body", f, "--metadata", "paid=true"]); });
    },
  };
}

const getJson = (store, key) => { const b = store.get(key); return b ? JSON.parse(b.toString()) : null; };
const putJson = (store, key, obj) => store.put(key, Buffer.from(JSON.stringify(obj)));

/* ------------------------------------------------------------ requests */
export class TokenRefused extends Error {}
export class RunStop extends Error {}

/** One API client. The token is added at the last moment and scrubbed from anything that could be stored or thrown. */
export function client(token, { fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const scrub = (s) => String(s).split(token).join("[token]");
  const used = { requests: 0, stationHours: 0 };
  async function call(service, params) {
    const query = new URLSearchParams(params).toString();
    let last = "no answer";
    for (let attempt = 0; attempt <= BACKOFF_S.length; attempt++) {
      if (attempt) await sleep(BACKOFF_S[attempt - 1] * 1000);
      used.requests++;
      let status, text;
      try {
        const res = await fetchImpl(`${API}${service}?${query}&token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(180e3) });
        status = res.status;
        text = await res.text();
      } catch (e) { last = `network (${scrub(e.cause?.code ?? e.name)})`; continue; }   // never e.message: it can hold the URL
      if (status === 401 || status === 403) throw new TokenRefused(`HTTP ${status}`);
      if (status === 429 || status >= 500) { last = `HTTP ${status}`; continue; }
      let json;
      try { json = JSON.parse(text); } catch { last = `HTTP ${status}, a cut or non-JSON body`; continue; }
      const code = json?.SUMMARY?.RESPONSE_CODE;
      if (code === 200) throw new TokenRefused("response code 200");
      if (typeof code !== "number") { last = `HTTP ${status}, no response code`; continue; }
      return { code, json, raw: scrub(text), message: scrub(json.SUMMARY.RESPONSE_MESSAGE ?? "") };
    }
    throw new RunStop(`${service}: ${last} after ${BACKOFF_S.length + 1} tries`);
  }
  return { call, used, scrub };
}

const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, "");
const unstamp = (s) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00Z`);
export const hasObs = (s) => (s.OBSERVATIONS?.date_time?.length ?? 0) > 0;

export async function timeseries(api, stids, from, to) {
  api.used.stationHours += Math.ceil(stids.length * (to - from) / HOUR);
  const r = await api.call("stations/timeseries", { stid: stids.join(","), start: stamp(from), end: stamp(to), units: "metric",
    qc: "on", qc_flags: "on", qc_remove_data: "off", precip: "1", showemptystations: "1", showemptyvars: "1" });
  const stations = Array.isArray(r.json.STATION) ? r.json.STATION : [];
  if (r.code === 1 && r.json.SUMMARY.NUMBER_OF_OBJECTS !== stations.length) throw new RunStop("stations/timeseries: the response is shorter than it says");
  const got = new Set(stations.map((s) => s.STID));
  return { ...r, stations, missing: r.code === 1 ? stids.filter((id) => !got.has(id)) : stids };
}

/* ------------------------------------------------------------ roster */
const countryOf = (resort) => (resort.region === "Canada" ? "CA" : resort.nws ? "US" : "other");

/** Metadata for every station near every resort, stored raw; the roster only ever appends batches, so chunk names stay true. */
export async function refreshRoster(ctx) {
  const { api, store, resorts, runId, now } = ctx;
  const roster = getJson(store, `${PREFIX}roster.json`) ?? { stations: {}, batches: [] };
  if (roster.refreshed && now - Date.parse(roster.refreshed) < 7 * DAY) return roster;
  const counts = {};
  const fresh = new Map();
  for (const resort of resorts) {
    const [lat, lon] = coordsOf(resort) ?? [];
    if (lat == null) throw new RunStop(`resort ${resort.id} has no coordinates`);
    const r = await api.call("stations/metadata", { radius: `${lat},${lon},${RADIUS_MILES}`, complete: "1", sensorvars: "1" });
    if (r.code !== 1 && r.code !== 2) { ctx.note({ kind: "metadata", resort: resort.id, code: r.code, message: r.message }); throw new RunStop(`stations/metadata refused (response code ${r.code})`); }
    const stations = r.code === 1 ? r.json.STATION : [];
    if (r.code === 1 && r.json.SUMMARY.NUMBER_OF_OBJECTS !== stations.length) throw new RunStop("stations/metadata: the response is shorter than it says");
    store.put(`${PREFIX}raw/metadata/${runId}/${resort.id}.json.gz`, gzipSync(r.raw));
    counts[resort.id] = { stations: stations.length, restricted: stations.filter((s) => s.RESTRICTED === true).length,
      snowSensor: stations.filter((s) => Object.keys(s.SENSOR_VARIABLES ?? {}).some((v) => v.startsWith("snow"))).length };
    for (const s of stations) {
      const snow = Object.keys(s.SENSOR_VARIABLES ?? {}).some((v) => v.startsWith("snow"));
      const near = Number(s.DISTANCE) <= NEAR_MILES;
      const was = fresh.get(s.STID);
      fresh.set(s.STID, { tier: snow || near || was?.tier === 1 ? 1 : 2, south: lat < 0, country: countryOf(resort),
        since: s.PERIOD_OF_RECORD?.start ?? null, until: s.PERIOD_OF_RECORD?.end ?? null, restricted: s.RESTRICTED === true });
    }
  }
  if (!fresh.size) throw new RunStop("no station was returned near any resort");
  const added = [...fresh.keys()].filter((id) => !roster.stations[id]).sort();
  for (const [id, info] of fresh) roster.stations[id] = info;
  for (const tier of [1, 2]) for (const south of [false, true]) {
    const ids = added.filter((id) => fresh.get(id).tier === tier && fresh.get(id).south === south);
    for (let i = 0; i < ids.length; i += BATCH) roster.batches.push({ tier, south, stids: ids.slice(i, i + BATCH) });
  }
  roster.refreshed = new Date(now).toISOString();
  roster.counts = counts;
  putJson(store, `${PREFIX}roster.json`, roster);
  return roster;
}

/* ------------------------------------------------------------ probe */
export async function probe(ctx) {
  const roster = await refreshRoster(ctx);
  const { api, store, now } = ctx;
  const history = {};
  for (const country of ["US", "CA", "other"]) {
    const sample = Object.entries(roster.stations).filter(([, s]) => s.country === country && s.until && now - Date.parse(s.until) < 3 * DAY)
      .sort(([, a], [, b]) => Number(a.restricted) - Number(b.restricted) || String(a.since).localeCompare(String(b.since))).slice(0, 10).map(([id]) => id);
    const out = { sampleStations: sample.length, days: 0, firstRefusedDays: null, code: null };
    for (const age of sample.length ? HISTORY_AGES_DAYS : []) {
      let r;
      try { r = await timeseries(api, sample, now - age * DAY, now - age * DAY + 3 * HOUR); }
      catch (e) {
        if (!(e instanceof TokenRefused) || !out.days) throw e;   // refused only for older data: that is the history limit
        r = { code: "refused", stations: [], message: e.message };
      }
      if (r.code === 1 && r.stations.some(hasObs)) { out.days = age; continue; }
      out.firstRefusedDays = age; out.code = r.code;
      ctx.note({ kind: "history", country, age, code: r.code, message: r.message });
      break;
    }
    history[country] = out;
  }
  const result = { at: new Date(now).toISOString(), history, stations: Object.keys(roster.stations).length, batches: roster.batches.length };
  putJson(store, `${PREFIX}probe.json`, result);
  const by = (c) => Object.values(roster.stations).filter((s) => s.country === c).length;
  ctx.say(`stations within ${RADIUS_MILES} miles of a resort: ${result.stations} (near US resorts ${by("US")}, Canadian ${by("CA")}, other ${by("other")})`);
  for (const [c, h] of Object.entries(history)) {
    ctx.say(!h.sampleStations ? `${c}: no station reporting in the last 3 days, so its data cannot be tested`
      : !h.days ? `${c}: stations listed but NO observations returned (response code ${h.code})`
        : `${c}: observations returned back to ${h.days} days${h.firstRefusedDays ? `; none at ${h.firstRefusedDays} days (response code ${h.code})` : ""}`);
  }
  ctx.say("stations per resort (all / with a snow sensor / restricted):");
  for (const [id, c] of Object.entries(roster.counts)) ctx.say(`  ${id}: ${c.stations} / ${c.snowSensor} / ${c.restricted}`);
  if (!Object.values(history).some((h) => h.days)) throw new RunStop("no observations were returned for any station at any age: the token gives metadata only");
  return result;
}

/* ------------------------------------------------------------ pulls */
/** Fetch one batch and store it. A station left out of a response is a gap: the first time it fails the run and the chunk is
 *  asked again later; one already recorded in an earlier run is accepted (state.json "omitted"), so it cannot keep every
 *  day red. */
async function pull(ctx, { key, batch, from, to }) {
  const { api, store } = ctx;
  const r = await timeseries(api, batch.stids, from, to);
  if (r.code !== 1) {
    ctx.gap({ key, code: r.code, stations: batch.stids.length, message: r.message });
    if (r.code !== 2) throw new RunStop(`stations/timeseries refused (response code ${r.code}): a limit or a rule; see the private manifest`);
    ctx.count.empty++;
    return;
  }
  const final = r.missing.length > 0 && r.missing.every((id) => ctx.omittedBefore.has(id));
  store.put(`${key}${r.missing.length ? (final ? ".partial-final" : ".partial") : ""}.json.gz`, gzipSync(r.raw));
  ctx.count.stored++;
  if (!r.missing.length) return;
  ctx.gap({ key, code: r.code, missing: r.missing, final });
  for (const id of r.missing) ctx.omitted.add(id);
  ctx.count[final ? "acceptedShort" : "short"]++;
}

export async function daily(ctx) {
  const { store, now } = ctx;
  const state = getJson(store, `${PREFIX}state.json`) ?? {};
  if (state.lastLive && now - Date.parse(state.lastLive) < 20 * HOUR) {
    ctx.say(`skip: the last daily pull is ${Math.round((now - Date.parse(state.lastLive)) / HOUR)} h old (under 20 h); nothing fetched`);
    return;
  }
  const roster = await refreshRoster(ctx);
  // Overlap: always 72 h; after a longer break, from the last good pull, as far back as the probe found data.
  const depth = getJson(store, `${PREFIX}probe.json`)?.history?.US?.days || LIVE_HOURS / 24;
  const from = Math.max(Math.min(now - LIVE_HOURS * HOUR, state.lastLive ? Date.parse(state.lastLive) - DAY : now), now - Math.max(depth * DAY, LIVE_HOURS * HOUR));
  if (state.lastLive && from > Date.parse(state.lastLive)) ctx.gap({ key: "live", from: state.lastLive, to: new Date(from).toISOString(), reason: "older than the token reaches" });
  const before = ctx.count.stored;
  for (const [i, batch] of roster.batches.entries()) await pull(ctx, { key: `${PREFIX}raw/live/${ctx.runId}/b${i}`, batch, from, to: now });
  // Every batch empty is how an ended trial could also look: never a quiet success.
  if (ctx.count.stored === before) throw new TokenRefused("no data for any station");
  putJson(store, `${PREFIX}state.json`, { ...getJson(store, `${PREFIX}state.json`), lastLive: new Date(now).toISOString() });
  ctx.say(`daily pull: ${roster.batches.length} batches, ${Math.round((now - from) / HOUR)} h window`);
}

/** Block starts (Mondays 00:00 UTC), newest first. */
export function blocks(now, since) {
  const size = BLOCK_DAYS * DAY, offset = 4 * DAY;   // 1970-01-05 was a Monday
  const out = [];
  for (let t = Math.floor((now - offset) / size) * size + offset; t + size > since; t -= size) out.push(t);
  return out;
}

/** What to fetch, most valuable first: the last two weeks, then near and snow stations back in time (winter months
 *  first), then everything else. Each item is clipped to what the probe says the token reaches and to each batch. */
export function plan(roster, history, now, since) {
  const items = [];
  for (const [i, batch] of roster.batches.entries()) {
    const info = batch.stids.map((id) => roster.stations[id]);
    const depth = Math.max(...info.map((s) => history[s.country]?.days ?? 0));
    if (!depth) continue;
    const reach = Math.max(since, now - depth * DAY);
    const begun = Math.min(...info.map((s) => (s.since ? Date.parse(s.since) : 0)));
    for (const start of blocks(now, reach)) {
      const from = Math.max(start, reach), to = Math.min(start + BLOCK_DAYS * DAY, now);
      if (to <= from || to <= begun) continue;
      const month = new Date(start).getUTCMonth() + 1;
      const winter = batch.south ? month >= 5 && month <= 10 : month >= 11 || month <= 4;
      const recent = now - start < 14 * DAY;
      items.push({ batch: i, start, from, to, complete: start + BLOCK_DAYS * DAY <= now,
        order: [recent ? 0 : 1, batch.tier, recent || winter ? 0 : 1, -start, i] });
    }
  }
  return items.sort((a, b) => { for (let k = 0; k < a.order.length; k++) if (a.order[k] !== b.order[k]) return a.order[k] - b.order[k]; return 0; });
}

/** True when a stored chunk already covers this item. */
export function covered(item, keys) {
  return keys.some((k) => {
    const m = k.match(/history\/(\d{12})_(\d{12})\/b(\d+)(\.partial-final)?\.json\.gz$/);
    if (!m || Number(m[3]) !== item.batch) return false;
    const from = unstamp(m[1]), to = unstamp(m[2]);
    return from <= item.from + HOUR && to >= (item.complete ? item.to : item.to - DAY) - 60e3 && from < item.to;
  });
}

export async function backfill(ctx, { since, deadline }) {
  const { store, now } = ctx;
  await daily(ctx);                                   // the newest data first
  let found = getJson(store, `${PREFIX}probe.json`);
  if (!found || now - Date.parse(found.at) > DAY) found = await probe(ctx);
  const roster = await refreshRoster(ctx);
  const items = plan(roster, found.history, now, since);
  const keys = store.list(`${PREFIX}raw/history/`);
  const todo = items.filter((i) => !covered(i, keys));
  ctx.say(`backfill: ${items.length} chunks in reach, ${items.length - todo.length} already stored, ${todo.length} to fetch`);
  let done = 0;
  for (const item of todo) {
    if (Date.now() > deadline) { ctx.say(`backfill: time limit reached with ${todo.length - done} chunks left; run backfill again to carry on`); break; }
    await pull(ctx, { key: `${PREFIX}raw/history/${stamp(item.from)}_${stamp(item.to)}/b${item.batch}`, batch: roster.batches[item.batch], from: item.from, to: item.to });
    done++;
  }
  ctx.say(`backfill: ${done} chunks fetched this run`);
}

/* ------------------------------------------------------------ run */
export async function run({ mode, env = process.env, store, resorts, fetchImpl, sleep, now = Date.now(), maxMinutes = 300,
  since = DEFAULT_SINCE, log = console.log }) {
  const scheduled = env.GITHUB_EVENT_NAME === "schedule";
  const summary = [];
  const say = (s) => { summary.push(s); log(s); };
  const finish = (code) => {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Synoptic ${mode}\n\n\`\`\`\n${summary.join("\n")}\n\`\`\`\n`);
    return code;
  };
  if (!["probe", "daily", "backfill"].includes(mode)) { say("::error::mode must be probe, daily or backfill"); return finish(2); }
  if (!Number.isFinite(Date.parse(since))) { say("::error::--since must be a date, YYYY-MM-DD"); return finish(2); }
  const token = (env.SYNOPTIC_TOKEN ?? "").trim();
  if (!token) {
    if (scheduled) { say("No SYNOPTIC_TOKEN secret: nothing to collect. This is not a failure."); return finish(0); }
    say("::error::No SYNOPTIC_TOKEN secret. Add the Synoptic PUBLIC TOKEN under Settings, Secrets and variables, Actions.");
    return finish(1);
  }
  const api = client(token, { fetchImpl, sleep });
  const runId = `${stamp(now)}-${env.GITHUB_RUN_ID ?? "local"}-${mode}`;
  const notes = [], gaps = [];
  const ctx = { api, store, resorts, runId, now, say, note: (x) => notes.push(x), gap: (x) => gaps.push(x), count: { stored: 0, empty: 0, short: 0, acceptedShort: 0 },
    omittedBefore: new Set(), omitted: new Set() };
  const fingerprint = createHash("sha256").update(token).digest("hex").slice(0, 12);
  let code = 0, error = null;
  try {
    const state = getJson(store, `${PREFIX}state.json`) ?? {};
    ctx.omittedBefore = new Set(state.omitted ?? []);
    // A token already found dead: the daily schedule asks once, cheaply, and stays green while the answer is no.
    if (scheduled && state.refused?.token === fingerprint) {
      try { await api.call("stations/metadata", { radius: "40.59,-111.65,5", limit: "1" }); }
      catch (e) {
        if (!(e instanceof TokenRefused)) throw e;
        say(`::warning title=Synoptic::the token has been refused since ${state.refused.since.slice(0, 10)} (trial ended?). Nothing collected. To stop these runs, disable the workflow "Synoptic capture".`);
        return finish(0);
      }
    }
    if (mode === "probe") await probe(ctx);
    else if (mode === "daily") await daily(ctx);
    else await backfill(ctx, { since: Date.parse(since), deadline: Date.now() + maxMinutes * 60e3 });
    const after = getJson(store, `${PREFIX}state.json`) ?? {};
    if (after.refused || !after.worked) { delete after.refused; after.worked = after.worked ?? new Date(now).toISOString(); putJson(store, `${PREFIX}state.json`, after); }
  } catch (e) {
    code = 1;
    if (e instanceof TokenRefused && scheduled && getJson(store, `${PREFIX}state.json`)?.refused?.token === fingerprint) {
      code = 0;   // already reported once; the daily schedule does not turn red again
      say('::warning title=Synoptic::still no data (trial ended or a usage limit). To stop these runs, disable the workflow "Synoptic capture".');
    } else if (e instanceof TokenRefused) {
      const state = getJson(store, `${PREFIX}state.json`) ?? {};
      putJson(store, `${PREFIX}state.json`, { ...state, refused: { token: fingerprint, since: state.refused?.since ?? new Date(now).toISOString() } });
      error = `token refused (${api.scrub(e.message)})`;
      say(state.worked || ctx.count.stored
        ? "::error title=Synoptic token stopped working::The token worked before and is now refused: the trial has most likely ended (or a usage limit was hit). Scheduled runs stay green from now on. To stop them: Actions, Synoptic capture, Disable workflow."
        : "::error title=Synoptic token refused::Synoptic refused this token. Check that SYNOPTIC_TOKEN is the PUBLIC TOKEN (32 characters), not the private API key, and that the trial has started.");
    } else {
      // Only our own messages are printed; anything else (an aws error, a bug) is named by its type.
      error = e instanceof RunStop ? api.scrub(e.message) : `${e.name}${e.status != null ? ` (exit ${e.status})` : ""}`;
      say(`::error title=Synoptic ${mode} failed::${error}`);
    }
  }
  if (ctx.count.empty) say(`::warning title=Synoptic::${ctx.count.empty} request(s) returned no data; recorded as gaps.`);
  if (ctx.omitted.size) {
    const state = getJson(store, `${PREFIX}state.json`) ?? {};
    putJson(store, `${PREFIX}state.json`, { ...state, omitted: [...new Set([...(state.omitted ?? []), ...ctx.omitted])] });
  }
  if (ctx.count.short) {
    code = 1;
    say(`::error title=Synoptic partial responses::${ctx.count.short} response(s) left stations out; what came was stored and the next run asks again.`);
  }
  if (ctx.count.acceptedShort) say(`::warning title=Synoptic::${ctx.count.acceptedShort} response(s) left out stations already known to be left out; recorded as gaps.`);
  say(`requests ${api.used.requests}, station-hours asked for ${api.used.stationHours}, responses stored ${ctx.count.stored}, gaps ${gaps.length}`);
  // A failure to write the record is a failure of the run (the put throws).
  putJson(store, `${PREFIX}manifest/${runId}.json`, { paid: true, source: "synoptic", runId, mode, at: new Date(now).toISOString(), ok: code === 0, error,
    requests: api.used.requests, stationHours: api.used.stationHours, ...ctx.count, notes });
  if (gaps.length) putJson(store, `${PREFIX}gaps/${runId}.json`, { paid: true, source: "synoptic", runId, gaps });
  return finish(code);
}

export const readGz = (buf) => gunzipSync(buf).toString();

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, ...rest] = process.argv.slice(2);
  const opt = (name, fallback) => { const i = rest.indexOf(name); return i >= 0 && rest[i + 1] ? rest[i + 1] : fallback; };
  try {
    const missing = ["R2_ACCOUNT_ID", "R2_BUCKET"].filter((v) => !process.env[v]);
    if (process.env.SYNOPTIC_TOKEN && missing.length) { console.log(`::error::Missing ${missing.join(", ")}: nothing can be saved, so nothing is fetched`); process.exit(1); }
    const { resorts } = JSON.parse(readFileSync(new URL("../../src/data/resorts.json", import.meta.url), "utf8"));
    process.exit(await run({ mode, store: r2Store(), resorts, maxMinutes: Number(opt("--max-minutes", 300)), since: opt("--since", DEFAULT_SINCE) }));
  } catch (e) {
    console.log(`::error title=Synoptic::the run stopped (${e.name})`);   // never the message or stack
    process.exit(1);
  }
}
