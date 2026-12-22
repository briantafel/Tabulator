#!/usr/bin/env node
/* Synoptic Weather API capture (PAID source, bought as a time-limited trial). 2026-12-22.
 *
 *   node scripts/archive/synoptic.js <probe|daily|backfill> [--max-minutes N] [--since YYYY-MM-DD] [--retry-gaps]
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
 * time-series, json-output-format, api-performance-and-limits, errors). */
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
export const FAIL_LIMIT = 5;        // failures in a row, with no success, that set a country aside for the run
const SPLIT_LIMIT = 200;            // requests a run may spend cornering what breaks a batch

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

/** One API client. The token is added at the last moment and scrubbed from anything that could be stored or thrown.
 *  call() never throws for an answer from the service; it says what kind it was:
 *    ok | empty (code 2) | refused (HTTP 401/403, code 200 or 403) | rejected (the request itself) | failed (no usable answer)
 *  Codes: docs.synopticdata.com/services/errors. Code 2 can come with HTTP 401/403/408/429/503, so HTTP is read too. */
export function client(token, { fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const scrub = (s) => String(s).split(token).join("[token]");
  const used = { requests: 0, stationHours: 0 };
  async function call(service, params, { tries = 5 } = {}) {
    const query = new URLSearchParams(params).toString();
    let why = "no answer";
    for (let attempt = 0; attempt < tries; attempt++) {
      if (attempt) await sleep(BACKOFF_S[attempt - 1] * 1000);
      used.requests++;
      let status, text;
      try {
        // the service gives up at 360 s
        const res = await fetchImpl(`${API}${service}?${query}&token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(370e3) });
        status = res.status;
        text = await res.text();
      } catch (e) { why = `network (${scrub(e.cause?.code ?? e.name)})`; continue; }   // never e.message: it can hold the URL
      let json = null;
      try { json = JSON.parse(text); } catch { /* judged below */ }
      const code = json?.SUMMARY?.RESPONSE_CODE;
      const answer = (kind) => ({ kind, json, raw: scrub(text), message: scrub(json?.SUMMARY?.RESPONSE_MESSAGE ?? ""), why: `HTTP ${status}, code ${code ?? "none"}` });
      if (status === 401 || status === 403 || code === 200 || code === 403) return answer("refused");
      if (status === 408 || status === 429 || status >= 500 || code === 500) { why = `HTTP ${status}`; continue; }
      if (status >= 400 || code === -1 || code === 400 || code === 404) return answer("rejected");
      if (code === 1) return answer("ok");
      if (code === 2) return answer("empty");
      why = json ? `HTTP ${status}, no known response code` : `HTTP ${status}, a cut or non-JSON body`;
    }
    return { kind: "failed", message: why, why };
  }
  return { call, used, scrub };
}

const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, "");
const unstamp = (s) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00Z`);
export const hasObs = (s) => (s.OBSERVATIONS?.date_time?.length ?? 0) > 0;

/** One timeseries request. If the account lacks derived precipitation or the QC service (a refusal that says which), it is
 *  asked again without, and the run says so: the raw observations matter most. */
export async function timeseries(ctx, stids, from, to, opts) {
  for (;;) {
    ctx.api.used.stationHours += Math.ceil(stids.length * (to - from) / HOUR);
    const r = await ctx.api.call("stations/timeseries", { stid: stids.join(","), start: stamp(from), end: stamp(to), units: "metric",
      showemptystations: "1", showemptyvars: "1", ...(ctx.noQc ? { qc: "off" } : { qc: "on", qc_flags: "on", qc_remove_data: "off" }), ...(ctx.noPrecip ? {} : { precip: "1" }) }, opts);
    if (r.kind === "refused" && !ctx.noPrecip && /precip/i.test(r.message)) { ctx.noPrecip = true; continue; }
    if (r.kind === "refused" && !ctx.noQc && /\bQC\b|quality control/i.test(r.message)) { ctx.noQc = true; continue; }
    const stations = r.kind === "ok" && Array.isArray(r.json.STATION) ? r.json.STATION : [];
    const said = r.json?.SUMMARY?.NUMBER_OF_OBJECTS;
    if (r.kind === "ok" && typeof said === "number" && said !== stations.length) return { ...r, kind: "failed", why: "shorter than it says", stations: [], missing: stids };
    const got = new Set(stations.map((s) => s.STID));
    for (const s of stations) if (ctx.canary.size < 5 && ctx.roster?.stations[s.STID]?.country === "US" && hasObs(s)) ctx.canary.add(s.STID);
    return { ...r, stations, missing: stids.filter((id) => !got.has(id)) };
  }
}

/** Is the token alive? Ask for something known to work: US stations that have returned data, else US station metadata.
 *  Only this may call the token dead: a refusal of anything else is a refusal of that thing. */
export async function alive(ctx, { fresh = false } = {}) {
  if (!fresh && ctx.aliveAt && Date.now() - ctx.aliveAt < 5 * 60e3) return;
  let r = null;
  // Stations that have returned data and now answer "nothing" (code 2 is also how lost access is reported) count as refused.
  if (ctx.canary.size) r = await timeseries(ctx, [...ctx.canary], ctx.now - 24 * HOUR, ctx.now);
  if (!r || (r.kind === "ok" && !r.stations.some(hasObs))) {   // nothing to go on, or the stations are merely silent
    const [lat, lon] = coordsOf(ctx.resorts.find((x) => countryOf(x) === "US"));
    r = await ctx.api.call("stations/metadata", { radius: `${lat},${lon},${RADIUS_MILES}`, limit: "1", country: "us" });
  }
  if (r.kind === "failed" || r.kind === "rejected") throw new RunStop(`cannot tell whether the token works: a known US request got ${r.why}`);
  if (r.kind !== "ok") { ctx.note({ kind: "token", why: r.why, message: r.message }); throw new TokenRefused(`a known US request got ${r.why}`); }
  ctx.aliveAt = Date.now();
}

/* ------------------------------------------------------------ roster */
const countryOf = (resort) => (resort.region === "Canada" ? "CA" : resort.nws ? "US" : "other");

/** Metadata for every station near every resort, stored raw. Batches are only ever appended, so chunk names stay true.
 *  A resort that is refused or fails is listed and asked again on every run; the others carry on. */
export async function refreshRoster(ctx) {
  if (ctx.roster) return ctx.roster;
  const { api, store, resorts, runId, now } = ctx;
  const roster = getJson(store, `${PREFIX}roster.json`) ?? { stations: {}, batches: [], counts: {}, missingResorts: [] };
  const stale = !roster.refreshed || now - Date.parse(roster.refreshed) >= 7 * DAY;
  const knownMissing = new Set(roster.missingResorts);
  const wanted = stale ? resorts : resorts.filter((r) => knownMissing.has(r.id));
  const fresh = new Map(), missing = new Set();
  let failedInRow = 0;
  ctx.roster = roster;
  for (const resort of wanted) {
    const [lat, lon] = coordsOf(resort) ?? [];
    if (lat == null) throw new RunStop(`resort ${resort.id} has no coordinates`);
    const ask = (more) => api.call("stations/metadata", { radius: `${lat},${lon},${RADIUS_MILES}`, complete: "1", sensorvars: "1", ...more });
    let r = await ask({});
    if (r.kind === "refused") {
      await alive(ctx);
      // A radius that crosses a border may be refused for the other side's stations: ask for the resort's own country.
      if (countryOf(resort) !== "other") r = await ask({ country: countryOf(resort).toLowerCase() });
    }
    const stations = r.kind === "ok" && Array.isArray(r.json.STATION) ? r.json.STATION : [];
    const said = r.json?.SUMMARY?.NUMBER_OF_OBJECTS;
    if (r.kind !== "ok" || (typeof said === "number" && said !== stations.length)) {
      missing.add(resort.id);
      ctx.gap({ kind: "metadata", resort: resort.id, country: countryOf(resort), why: r.why, message: r.message });
      if (!knownMissing.has(resort.id)) ctx.count.newProblems++;
      if (r.kind === "failed" && ++failedInRow >= FAIL_LIMIT && !fresh.size) throw new RunStop(`stations/metadata: ${failedInRow} resorts in a row got ${r.why}`);
      continue;
    }
    failedInRow = 0;
    store.put(`${PREFIX}raw/metadata/${runId}/${resort.id}.json.gz`, gzipSync(r.raw));
    const snowy = (s) => Object.keys(s.SENSOR_VARIABLES ?? {}).some((v) => v.startsWith("snow"));
    roster.counts[resort.id] = { stations: stations.length, restricted: stations.filter((s) => s.RESTRICTED === true).length, snowSensor: stations.filter(snowy).length };
    for (const s of stations) {
      const tier = snowy(s) || Number(s.DISTANCE) <= NEAR_MILES || fresh.get(s.STID)?.tier === 1 ? 1 : 2;
      fresh.set(s.STID, { tier, south: Number(s.LATITUDE ?? lat) < 0, country: String(s.COUNTRY || countryOf(resort)).toUpperCase(),
        since: s.PERIOD_OF_RECORD?.start ?? null, until: s.PERIOD_OF_RECORD?.end ?? null, restricted: s.RESTRICTED === true });
    }
  }
  const added = [...fresh.keys()].filter((id) => !roster.stations[id]).sort();
  for (const [id, info] of fresh) roster.stations[id] = info;
  if (!Object.keys(roster.stations).length) throw new RunStop("no station was returned near any resort");
  // One country per batch: a refusal for one country must not take another's stations with it.
  const groups = new Map();
  for (const id of added) {
    const { tier, south, country } = fresh.get(id);
    const k = `${tier} ${south ? 1 : 0} ${country}`;
    if (!groups.has(k)) groups.set(k, { tier, south, country, ids: [] });
    groups.get(k).ids.push(id);
  }
  for (const k of [...groups.keys()].sort()) {
    const { tier, south, country, ids } = groups.get(k);
    for (let i = 0; i < ids.length; i += BATCH) roster.batches.push({ tier, south, country, stids: ids.slice(i, i + BATCH) });
  }
  roster.missingResorts = [...missing];
  if (stale) roster.refreshed = new Date(now).toISOString();
  putJson(store, `${PREFIX}roster.json`, roster);
  return roster;
}

/* ------------------------------------------------------------ probe */
export async function probe(ctx) {
  const roster = await refreshRoster(ctx);
  const { store, now } = ctx;
  const before = getJson(store, `${PREFIX}probe.json`)?.history ?? {};
  const history = {};
  const countries = [...new Set(Object.values(roster.stations).map((s) => s.country))].sort();
  for (const country of countries) {
    // Stations said to be reporting come first; PERIOD_OF_RECORD can be empty or stale, so others are tried too.
    const recent = ([, s]) => Number(!(s.until && now - Date.parse(s.until) < 3 * DAY));
    const ids = Object.entries(roster.stations).filter(([, s]) => s.country === country)
      .sort((a, b) => recent(a) - recent(b) || Number(a[1].restricted) - Number(b[1].restricted) || String(a[1].since ?? "9").localeCompare(String(b[1].since ?? "9")))
      .map(([id]) => id);
    const samples = [ids.slice(0, 10), ids.slice(10, 20), ids.slice(-10)].filter((x) => x.length);
    const out = { sampleStations: 0, days: 0, firstRefusedDays: null, why: null, refused: false };
    let sample = null;
    for (const age of HISTORY_AGES_DAYS) {
      let r, data = false;
      for (const tryIds of sample ? [sample] : samples) {
        r = await timeseries(ctx, tryIds, now - age * DAY, now - age * DAY + 3 * HOUR);
        out.sampleStations = tryIds.length;
        if (r.kind === "refused") await alive(ctx);
        data = r.kind === "ok" && r.stations.some(hasObs);
        if (data) { sample = tryIds; break; }
      }
      if (data) { out.days = age; continue; }
      out.firstRefusedDays = age; out.why = r.why; out.refused = !out.days && r.kind === "refused";
      ctx.note({ kind: "history", country, age, why: r.why, message: r.message });
      break;
    }
    if (out.refused && !before[country]?.refused) ctx.count.newProblems++;
    history[country] = out;
  }
  const result = { at: new Date(now).toISOString(), history, stations: Object.keys(roster.stations).length, batches: roster.batches.length };
  putJson(store, `${PREFIX}probe.json`, result);
  ctx.say(`stations within ${RADIUS_MILES} miles of a resort: ${result.stations}`);
  for (const [c, h] of Object.entries(history)) {
    const n = Object.values(roster.stations).filter((s) => s.country === c).length;
    ctx.say(h.refused ? `${c} (${n} stations): data REFUSED (${h.why})`
      : !h.days ? `${c} (${n} stations): listed but no observations in the sample (${h.why})`
        : `${c} (${n} stations): observations returned back to ${h.days} days${h.firstRefusedDays ? `; none at ${h.firstRefusedDays} days (${h.why})` : ""}`);
  }
  if (roster.missingResorts.length) ctx.say(`resorts with NO station list (refused, empty or failed): ${roster.missingResorts.join(", ")}`);
  ctx.say("stations per resort (all / with a snow sensor / restricted):");
  for (const [id, c] of Object.entries(roster.counts)) ctx.say(`  ${id}: ${c.stations} / ${c.snowSensor} / ${c.restricted}`);
  if (!Object.values(history).some((h) => h.days)) throw new RunStop("no observations were returned for any station at any age: the token gives metadata only");
  return result;
}

/* ------------------------------------------------------------ pulls */
const tally = (ctx, country, outcome) => {
  const t = (ctx.tally[country] ??= { ok: 0, run: 0, last: null });
  if (outcome === "ok") { t.ok++; t.run = 0; } else t.run++;
  t.last = outcome;
};
/** A country that keeps failing is set aside for the rest of the run, so it cannot hold up the others.
 *  `patience` is larger while splitting, where several failures in a row are how the bad station is found. */
const aside = (ctx, country, patience = 1) => {
  const t = ctx.tally[country];
  return !!t && ((t.ok === 0 && t.run >= patience * FAIL_LIMIT) || t.run >= 5 * FAIL_LIMIT);
};

/** Record what a chunk did not give. item.seen: an earlier run already found the same gap (then it is not news, and a
 *  history chunk is settled so backfill can finish; "retry gaps" asks again). */
function shortfall(ctx, item, what, { raw = null, settle = true, missing, ...detail }) {
  const known = item.seen(what, missing);
  const final = !item.live && settle && known;
  if (!item.live) ctx.store.put(`${item.key}.${what}${final ? "-final" : ""}.json.gz`, gzipSync(raw ?? JSON.stringify({ paid: true, noData: what })));
  ctx.gap({ key: item.key, country: item.batch.country, what, final, missing, ...detail });
  if (what !== "empty" && !known) ctx.count.newProblems++;
  ctx.count[what]++;
  if (item.live) ctx.liveGaps[item.index] = { what, missing: missing ?? item.batch.stids };
}

/** Fetch one batch and store it. A request that is rejected or gets no answer is queued and retried, split, at the end. */
async function pull(ctx, item) {
  const { batch, from, to } = item;
  if (aside(ctx, batch.country)) {
    if (ctx.tally[batch.country].last === "refused") return shortfall(ctx, item, "refused", { why: "not asked: this country is being refused" });
    ctx.count.skipped++;
    return ctx.gap({ key: item.key, country: batch.country, what: "skipped" });
  }
  ctx.count.attempted++;
  const r = await timeseries(ctx, batch.stids, from, to);
  if (r.kind === "ok" && r.stations.length) {
    tally(ctx, batch.country, "ok");
    ctx.count.stored++;
    if (!r.missing.length) return ctx.store.put(`${item.key}.json.gz`, gzipSync(r.raw));
    if (item.live) ctx.store.put(`${item.key}.partial.json.gz`, gzipSync(r.raw));
    shortfall(ctx, item, "partial", { raw: r.raw, missing: r.missing });
  } else if (r.kind === "ok") {            // answered, with every requested station left out
    shortfall(ctx, item, "partial", { raw: r.raw, missing: r.missing });
  } else if (r.kind === "empty") {
    shortfall(ctx, item, "empty", { raw: r.raw, why: r.why, message: r.message });
  } else if (r.kind === "refused") {
    await alive(ctx);
    tally(ctx, batch.country, "refused");
    shortfall(ctx, item, "refused", { why: r.why, message: r.message });
  } else {
    tally(ctx, batch.country, "failed");
    ctx.retry.push({ item, first: r });
  }
}

/** The end-of-run retry: halve the batch until the stations that break a request are cornered; keep everything else. */
async function retrySplit(ctx, { item, first }) {
  const broken = [], omitted = [];
  const country = item.batch.country;
  let piece = 0, rejected = first.kind === "rejected";
  async function get(ids) {
    if (ctx.splits <= 0 || aside(ctx, country, 3)) return broken.push(...ids);
    ctx.splits--;
    const r = await timeseries(ctx, ids, item.from, item.to, { tries: 2 });
    if (r.kind === "ok" || r.kind === "empty") {
      tally(ctx, country, "ok");
      if (r.stations.length) ctx.store.put(`${item.key}.split${piece++}.json.gz`, gzipSync(r.raw));
      return omitted.push(...r.missing);
    }
    if (r.kind === "refused") await alive(ctx);
    if (r.kind === "rejected") rejected = true;
    tally(ctx, country, "failed");
    if (ids.length === 1) return broken.push(...ids);
    await halves(ids);
  }
  async function halves(ids) {
    await get(ids.slice(0, ids.length >> 1));
    await get(ids.slice(ids.length >> 1));
  }
  if (item.batch.stids.length === 1) await get(item.batch.stids);
  else await halves(item.batch.stids);
  if (piece) ctx.count.stored++;
  const missing = [...broken, ...omitted];
  if (!missing.length) {
    if (!item.live) ctx.store.put(`${item.key}.json.gz`, gzipSync(JSON.stringify({ paid: true, split: piece })));
    return;
  }
  if (broken.length) ctx.count.failed++;
  // A timeout or a server error is always asked again; only an answer the service gave about the request can be settled.
  shortfall(ctx, item, "partial", { missing, why: first.why, settle: rejected || !broken.length });
}

async function pullAll(ctx, items, deadline = Infinity) {
  let done = 0;
  for (const item of items) {
    if (Date.now() > deadline) break;
    await pull(ctx, item);
    done++;
  }
  for (const failed of ctx.retry.splice(0)) await retrySplit(ctx, failed);
  return done;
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
  if (state.lastLive && from > Date.parse(state.lastLive)) ctx.gap({ key: "live", from: state.lastLive, to: new Date(from).toISOString(), what: "older than the token reaches" });
  const before = state.liveGaps ?? {};
  const items = roster.batches.map((batch, index) => ({ live: true, index, batch, from, to: now, key: `${PREFIX}raw/live/${ctx.runId}/b${index}`,
    seen: (what, missing) => before[index]?.what === what && (missing ?? batch.stids).every((id) => before[index].missing.includes(id)) }));
  const had = ctx.count.stored;
  await pullAll(ctx, items);
  const got = ctx.count.stored - had;
  if (got) putJson(store, `${PREFIX}state.json`, { ...getJson(store, `${PREFIX}state.json`), lastLive: new Date(now).toISOString(), liveGaps: ctx.liveGaps });
  ctx.say(`daily pull: ${got} of ${items.length} batches stored, ${Math.round((now - from) / HOUR)} h window`);
}

/** Block starts (Mondays 00:00 UTC), newest first. */
export function blocks(now, since) {
  const size = BLOCK_DAYS * DAY, offset = 4 * DAY;   // 1970-01-05 was a Monday
  const out = [];
  for (let t = Math.floor((now - offset) / size) * size + offset; t + size > since; t -= size) out.push(t);
  return out;
}

/** What to fetch, most valuable first: the last two weeks, then near and snow stations back in time (winter months
 *  first), then everything else. Clipped to what the probe says the token reaches. A country the probe was refused is
 *  left out until a later probe gets data (or "retry gaps"); one it could not measure is asked as far back as the best. */
export function plan(roster, history, now, since, retryGaps = false) {
  const items = [];
  const best = Math.max(0, ...Object.values(history).map((h) => h.days ?? 0));
  for (const [i, batch] of roster.batches.entries()) {
    const h = history[batch.country];
    const depth = h?.days || (h?.refused && !retryGaps ? 0 : best);
    if (!depth) continue;
    const reach = Math.max(since, now - depth * DAY);
    const begun = Math.min(...batch.stids.map((id) => (roster.stations[id].since ? Date.parse(roster.stations[id].since) : 0)));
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

/** A stored history key, read: which batch, which block, what kind. Split pieces are not listed. */
function chunk(k) {
  const m = k.match(/history\/(\d{12})_(\d{12})\/b(\d+)(?:\.(partial|empty|refused)(-final)?)?\.json\.gz$/);
  if (!m) return null;
  const from = unstamp(m[1]), to = unstamp(m[2]);
  return { from, to, batch: Number(m[3]), what: m[4] ?? null, final: !!m[5], block: blocks(to - 1, to - 1)[0] };
}

/** "data": stored whole. "partial"/"empty"/"refused": asked twice, settled without. null: still to fetch. */
export function covered(item, keys, retryGaps = false) {
  let settled = null;
  for (const c of keys.map(chunk)) {
    if (!c || c.batch !== item.batch) continue;
    if (!c.what && c.from <= item.from + HOUR && c.to >= (item.complete ? item.to : item.to - DAY) - 60e3 && c.from < item.to) return "data";
    if (c.final && !retryGaps && c.block === item.start) settled = c.what;
  }
  return settled;
}

export async function backfill(ctx, { since, deadline, retryGaps }) {
  const { store, now } = ctx;
  await daily(ctx);                                   // the newest data first
  let found = getJson(store, `${PREFIX}probe.json`);
  if (!found || now - Date.parse(found.at) > DAY) found = await probe(ctx);
  const roster = await refreshRoster(ctx);
  const items = plan(roster, found.history, now, since, retryGaps);
  if (!items.length) throw new RunStop("backfill has nothing it can ask for: the probe found no history");
  const keys = store.list(`${PREFIX}raw/history/`);
  const marks = keys.map(chunk).filter((c) => c?.what);
  const todo = items.filter((i) => !covered(i, keys, retryGaps)).map((i) => ({ live: false, index: i.batch, batch: roster.batches[i.batch],
    from: i.from, to: i.to, key: `${PREFIX}raw/history/${stamp(i.from)}_${stamp(i.to)}/b${i.batch}`,
    seen: (what) => marks.some((c) => c.batch === i.batch && c.block === i.start && c.what === what) }));
  ctx.say(`backfill: ${items.length} chunks in reach, ${items.length - todo.length} already settled, ${todo.length} to fetch`);
  const done = await pullAll(ctx, todo, deadline);
  const after = store.list(`${PREFIX}raw/history/`);
  const state = items.map((i) => covered(i, after));
  const count = (w) => state.filter((s) => s === w).length;
  ctx.say(done < todo.length ? `backfill: time limit reached with ${todo.length - done} chunks not asked; run backfill again`
    : count(null) ? `backfill: ${count(null)} chunks still to fetch; run backfill again` : "backfill: NOTHING LEFT to fetch");
  ctx.say(`of ${items.length} chunks: ${count("data")} stored whole, ${count("empty")} settled with no data, ${count("refused")} settled as refused, `
    + `${count("partial")} settled with stations left out`);
  if (count("empty") + count("refused") + count("partial")) ctx.say('to ask for the settled chunks again, run backfill with "retry gaps" ticked');
  for (const [c, h] of Object.entries(found.history)) if (h.refused && !retryGaps) ctx.say(`${c} history not asked: the probe was refused. It is tried again by each new probe.`);
}

/* ------------------------------------------------------------ run */
export async function run({ mode, env = process.env, store, resorts, fetchImpl, sleep, now = Date.now(), maxMinutes = 300,
  since = DEFAULT_SINCE, retryGaps = false, log = console.log }) {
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
  const ctx = { api, store, resorts, runId, now, say, note: (x) => notes.push(x), gap: (x) => gaps.push(x),
    count: { attempted: 0, stored: 0, empty: 0, partial: 0, refused: 0, failed: 0, skipped: 0, newProblems: 0 },
    tally: {}, retry: [], splits: SPLIT_LIMIT, liveGaps: {}, canary: new Set() };
  const fingerprint = createHash("sha256").update(token).digest("hex").slice(0, 12);
  const readState = () => getJson(store, `${PREFIX}state.json`) ?? {};
  let code = 0, error = null;
  try {
    const state = readState();
    ctx.canary = new Set(state.canary ?? []);
    // A token already found dead: the daily schedule asks once, cheaply, and stays green while the answer is no.
    if (scheduled && state.refused?.token === fingerprint) await alive(ctx, { fresh: true });
    if (mode === "probe") await probe(ctx);
    else if (mode === "daily") await daily(ctx);
    else await backfill(ctx, { since: Date.parse(since), deadline: Date.now() + maxMinutes * 60e3, retryGaps });
    // Asked for data and stored none: either the token is dead (alive throws) or something is wrong. Never a quiet green.
    if (ctx.count.attempted && !ctx.count.stored) {
      await alive(ctx, { fresh: true });
      code = 1;
      say(`::error title=Synoptic stored nothing::${ctx.count.attempted} request(s) for data and nothing stored, although a known US request works.`);
    }
    const after = readState();
    delete after.refused;
    putJson(store, `${PREFIX}state.json`, { ...after, worked: after.worked ?? new Date(now).toISOString(), canary: [...ctx.canary] });
  } catch (e) {
    code = 1;
    const state = readState();
    if (e instanceof TokenRefused && scheduled && state.refused?.token === fingerprint) {
      code = 0;   // already reported once; the daily schedule does not turn red again
      say(`::warning title=Synoptic::still no data: refused since ${state.refused.since.slice(0, 10)} (trial ended or a usage limit). To stop these runs, disable the workflow "Synoptic capture".`);
    } else if (e instanceof TokenRefused) {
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
  const c = ctx.count;
  if (c.failed || c.skipped) { code = 1; say(`::error title=Synoptic requests failed::${c.failed} batch(es) still incomplete after splitting, ${c.skipped} not asked because that country kept failing. Anything else was stored; run again.`); }
  if (c.newProblems && !error) { code = 1; say(`::error title=Synoptic refused or incomplete::${c.newProblems} new gap(s): refused, or stations left out. The same gap next time is a warning, not a failure.`); }
  if (c.refused || c.partial || c.empty) say(`::warning title=Synoptic gaps::refused ${c.refused}, stations left out ${c.partial}, no data ${c.empty} (details in the private gap record)`);
  if (ctx.roster?.missingResorts.length) say(`::warning title=Synoptic::no station list for ${ctx.roster.missingResorts.length} resort(s); asked again every run`);
  if (ctx.noPrecip) say("::warning title=Synoptic::this account has no derived precipitation: asked without it");
  if (ctx.noQc) say("::warning title=Synoptic::this account has no QC service: values stored without QC flags");
  say(`requests ${api.used.requests}, station-hours asked for ${api.used.stationHours}, batches stored ${c.stored}, gaps ${gaps.length}`);
  // A failure to write the record is a failure of the run (the put throws).
  putJson(store, `${PREFIX}manifest/${runId}.json`, { paid: true, source: "synoptic", runId, mode, at: new Date(now).toISOString(), ok: code === 0, error,
    requests: api.used.requests, stationHours: api.used.stationHours, ...c, notes });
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
    process.exit(await run({ mode, store: r2Store(), resorts, maxMinutes: Number(opt("--max-minutes", 300)), since: opt("--since", DEFAULT_SINCE), retryGaps: rest.includes("--retry-gaps") }));
  } catch (e) {
    console.log(`::error title=Synoptic::the run stopped (${e.name})`);   // never the message or stack
    process.exit(1);
  }
}
