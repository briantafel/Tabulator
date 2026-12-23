#!/usr/bin/env node
/* Synoptic Weather API capture (PAID source, bought as a time-limited trial). 2026-12-22.
 *
 *   node scripts/archive/synoptic.js <probe|daily|backfill> [--max-minutes N] [--since YYYY-MM-DD]
 *
 * Stores every response AS RETURNED, gzipped, in the PRIVATE bucket under paid/synoptic/. Parses nothing into values;
 * missing stays missing. Every station within RADIUS_MILES of every resort, all elevations, all variables, QC flags.
 *
 *   paid/synoptic/raw/metadata/<runId>/<resort>.json.gz      station metadata, period of record, restricted flag
 *   paid/synoptic/raw/live/<runId>/<n>.json.gz              the daily pull (last 72 h, or since the last good one)
 *   paid/synoptic/raw/history/<from>_<to>/<runId>-<n>.json.gz  backfill, one 7-day block or part of one
 *   paid/synoptic/coverage.json   which spans of which station are stored: the ONLY thing that stops a re-ask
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
const SHORT_BY = 6 * HOUR;
const BACKOFF_S = [30, 60, 120, 240];
const FAIL_LIMIT = 5;               // resorts in a row without an answer before the station list is given up
const SAMPLE = 5;                   // stations of a refused country asked in a run
const BROKEN_LIMIT = 40;            // unanswered requests in a row that end the run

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
 *    | late (the run's time limit passed, nothing sent)
 *  Codes: docs.synopticdata.com/services/errors. Code 2 can come with HTTP 401/403/408/429/503, so HTTP is read too. */
export function client(token, { fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), clock = Date.now, deadline = Infinity } = {}) {
  const scrub = (s) => String(s).split(token).join("[token]");
  const used = { requests: 0, stationHours: 0 };
  async function call(service, params, { tries = 5 } = {}) {
    const query = new URLSearchParams(params).toString();
    let why = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      if (attempt && clock() + BACKOFF_S[attempt - 1] * 1000 <= deadline) await sleep(BACKOFF_S[attempt - 1] * 1000);
      else if (attempt) break;
      if (clock() > deadline) break;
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
    return why ? { kind: "failed", message: why, why } : { kind: "late", message: "", why: "the run's time limit passed" };
  }
  return { call, used, scrub };
}

const stamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, "");
const unstamp = (s) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00Z`);
const minute = (ms) => unstamp(stamp(ms));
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
    if (r.kind === "ok" && typeof said === "number" && said !== stations.length) return { ...r, kind: "failed", why: "shorter than it says", stations: [] };
    for (const s of stations) {
      const info = ctx.roster?.stations[s.STID];
      if (ctx.canary.size < 5 && info?.country === "US" && !info.restricted && hasObs(s)) ctx.canary.add(s.STID);
    }
    return { ...r, stations };
  }
}

/** Is the token alive? Ask, ONE station per request, for stations that have returned data before and a few other US ones
 *  (rotating by day); one answer of any kind that is data proves it. Only when every one is refused (or says "nothing",
 *  which is also how lost access is reported) is the token dead. Before any station is known: US station metadata. */
export async function alive(ctx, { fresh = false } = {}) {
  if (!fresh && ctx.aliveAt != null && ctx.clock() - ctx.aliveAt < 5 * 60e3) return;
  const others = Object.entries(ctx.roster?.stations ?? getJson(ctx.store, `${PREFIX}roster.json`)?.stations ?? {})
    .filter(([id, s]) => s.country === "US" && !s.restricted && !ctx.canary.has(id)).map(([id]) => id).sort();
  const shift = others.length ? Math.floor(ctx.now / DAY) % others.length : 0;
  const asked = ctx.canary.size ? [...ctx.canary, ...[...others.slice(shift), ...others.slice(0, shift)].slice(0, 3)] : [];
  let last = null, unsure = null;
  for (const id of asked) {
    last = await timeseries(ctx, [id], ctx.now - 24 * HOUR, ctx.now, { tries: 2 });
    if (last.kind === "ok") { ctx.aliveAt = ctx.clock(); return; }
    if (last.kind !== "refused" && last.kind !== "empty") unsure = last;
  }
  if (!asked.length) {
    const [lat, lon] = coordsOf(ctx.resorts.find((x) => countryOf(x) === "US"));
    last = await ctx.api.call("stations/metadata", { radius: `${lat},${lon},${RADIUS_MILES}`, limit: "1", country: "us" });
    if (last.kind === "ok") { ctx.aliveAt = ctx.clock(); return; }
    if (last.kind !== "refused" && last.kind !== "empty") unsure = last;
  }
  if (unsure) throw new RunStop(`cannot tell whether the token works: a known US request got ${unsure.why}`);
  ctx.note({ kind: "token", why: last.why, message: last.message });
  throw new TokenRefused(`every known US request was refused (${last.why})`);
}

/* ------------------------------------------------------------ roster */
const countryOf = (resort) => (resort.region === "Canada" ? "CA" : resort.nws ? "US" : "other");

/** Metadata for every station near every resort, stored raw. A resort that is refused or fails is listed and asked again
 *  on every run; the others carry on. */
export async function refreshRoster(ctx) {
  if (ctx.rosterDone) return ctx.roster;
  const { api, store, resorts, runId, now } = ctx;
  const roster = ctx.roster ?? getJson(store, `${PREFIX}roster.json`) ?? { stations: {}, counts: {}, missingResorts: [] };
  const stale = !roster.refreshed || now - Date.parse(roster.refreshed) >= 7 * DAY;
  const knownMissing = new Set(roster.missingResorts);
  // Every station list first (a station near a resort across the border is still a US station), US resorts before others.
  // Shuffled within each part, so that a run of failures does not cut off the same resorts every time.
  const due = new Map(resorts.filter((r) => stale || knownMissing.has(r.id)).map((r) => [r.id, r]));
  const wanted = shuffled(ctx, [...due.keys()]).map((id) => due.get(id)).sort((a, b) => Number(countryOf(a) !== "US") - Number(countryOf(b) !== "US"));
  const fresh = new Map(), missing = new Set();
  let failedInRow = 0, late = false;
  ctx.roster = roster;
  const skip = (resort) => { missing.add(resort.id); if (!knownMissing.has(resort.id)) ctx.count.newMissing++; };
  for (const [n, resort] of wanted.entries()) {
    const [lat, lon] = coordsOf(resort) ?? [];
    if (lat == null) throw new RunStop(`resort ${resort.id} has no coordinates`);
    const ask = (more) => api.call("stations/metadata", { radius: `${lat},${lon},${RADIUS_MILES}`, complete: "1", sensorvars: "1", ...more });
    let r = await ask({});
    if (r.kind === "refused") {
      await alive(ctx);
      // A radius that crosses a border may be refused for the other side's stations: ask for the resort's own country.
      if (countryOf(resort) !== "other") r = await ask({ country: countryOf(resort).toLowerCase() });
    }
    if (r.kind === "late") { late = true; skip(resort); continue; }
    const stations = r.kind === "ok" && Array.isArray(r.json.STATION) ? r.json.STATION : [];
    const said = r.json?.SUMMARY?.NUMBER_OF_OBJECTS;
    if (r.kind !== "ok" || (typeof said === "number" && said !== stations.length)) {
      skip(resort);
      ctx.gap({ what: "no station list", resort: resort.id, country: countryOf(resort), why: r.why, message: r.message });
      if (r.kind === "failed" && ++failedInRow >= FAIL_LIMIT) {
        // With a saved roster the run goes on to the data; only with no station at all is there nothing to do.
        if (!fresh.size && !Object.keys(roster.stations).length) throw new RunStop(`stations/metadata: ${failedInRow} resorts in a row got ${r.why}`);
        for (const rest of wanted.slice(n + 1)) skip(rest);
        late = true;
        break;
      }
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
  for (const [id, info] of fresh) roster.stations[id] = info;
  ctx.rosterDone = true;
  if (!Object.keys(roster.stations).length) throw new RunStop(late ? "time limit reached before any station list was fetched" : "no station was returned near any resort");
  roster.missingResorts = [...missing];
  if (stale && !late) roster.refreshed = new Date(now).toISOString();
  putJson(store, `${PREFIX}roster.json`, roster);
  return roster;
}

/** Stations that may share a request: same priority, hemisphere, country and restricted flag, so that a refusal of one
 *  kind does not take the other kinds with it. In the order they should be asked for. */
export function groups(roster) {
  const out = new Map();
  for (const id of Object.keys(roster.stations).sort()) {
    const { tier, south, country, restricted = false } = roster.stations[id];
    const k = `${tier} ${restricted ? 1 : 0} ${country} ${south ? 1 : 0}`;
    if (!out.has(k)) out.set(k, { tier, south, country, restricted, ids: [] });
    out.get(k).ids.push(id);
  }
  return [...out.keys()].sort().map((k) => out.get(k));
}

/* ------------------------------------------------------------ probe */
const inStage = (country, us) => (country === "US") === us;

export async function probe(ctx, us) {
  const roster = await refreshRoster(ctx);
  const { now } = ctx;
  const history = ctx.probeHistory;
  const countries = [...new Set(Object.values(roster.stations).map((s) => s.country))].filter((c) => inStage(c, us)).sort();
  for (const country of countries) {
    // Stations said to be reporting come first; PERIOD_OF_RECORD can be empty or stale, so others are tried too.
    const recent = ([, s]) => Number(!(s.until && now - Date.parse(s.until) < 3 * DAY));
    const ids = Object.entries(roster.stations).filter(([, s]) => s.country === country)
      .sort((a, b) => Number(a[1].restricted) - Number(b[1].restricted) || recent(a) - recent(b) || String(a[1].since ?? "9").localeCompare(String(b[1].since ?? "9")))
      .map(([id]) => id);
    const ask = async (list, age) => {
      const r = await timeseries(ctx, list, now - age * DAY, now - age * DAY + 3 * HOUR);
      if (r.kind === "late") throw new RunStop("time limit reached during the probe");
      if (r.kind === "refused") await alive(ctx);
      return { ...r, withData: r.stations?.filter(hasObs).map((s) => s.STID) ?? [] };
    };
    const out = { at: new Date(now).toISOString(), sampleStations: 0, days: 0, firstRefusedDays: null, why: null, failedAges: [], refused: false };
    const youngest = HISTORY_AGES_DAYS[0];
    let sample = [], last = null;
    for (const list of [ids.slice(0, 10), ids.slice(10, 20), ids.slice(-10)]) {
      if (!list.length) continue;
      last = await ask(list, youngest);
      sample = last.withData;
      if (sample.length) break;
    }
    // One bad station can refuse or empty a whole request: find stations that answer on their own.
    if (!sample.length) {
      for (const id of ids.slice(0, 10)) {
        last = await ask([id], youngest);
        sample.push(...last.withData);
        if (sample.length >= 3) break;
      }
    }
    out.sampleStations = sample.length;
    out.refused = !sample.length && last?.kind === "refused";
    for (const age of HISTORY_AGES_DAYS) {
      const r = sample.length ? (age === youngest ? { withData: sample } : await ask(sample, age)) : last;
      if (r.withData?.length) { out.days = age; continue; }
      // A request that failed says nothing about how far back the token reaches: go on to the next age.
      if (r.kind === "failed" || r.kind === "rejected") { out.failedAges.push(age); out.why = r.why; continue; }
      out.firstRefusedDays = age; out.why = r.why;
      ctx.note({ kind: "history", country, age, why: r.why, message: r.message });
      break;
    }
    history[country] = out;
  }
  if (countries.some((c) => history[c].failedAges.length)) ctx.count.probeFailed++;
  saveProbe(ctx);
  for (const [c, h] of countries.map((c) => [c, history[c]])) {
    const n = Object.values(roster.stations).filter((s) => s.country === c).length;
    ctx.say(!h.days ? `${c} (${n} stations): listed but NO observations in the sample (${h.why})`
      : `${c} (${n} stations): observations returned back to ${h.days} days${h.firstRefusedDays ? `; none at ${h.firstRefusedDays} days (${h.why})` : ""}`);
  }
  if (us) return;                                  // the totals follow the other countries
  ctx.say(`stations within ${RADIUS_MILES} miles of a resort: ${Object.keys(roster.stations).length}`);
  if (roster.missingResorts.length) ctx.say(`resorts with NO station list (refused, empty or failed): ${roster.missingResorts.join(", ")}`);
  ctx.say("stations per resort (all / with a snow sensor / restricted):");
  for (const [id, c] of Object.entries(roster.counts)) ctx.say(`  ${id}: ${c.stations} / ${c.snowSensor} / ${c.restricted}`);
}

const depthUnknown = (history) => Object.values(history).some((h) => h.failedAges?.length);
const saveProbe = (ctx) => putJson(ctx.store, `${PREFIX}probe.json`, { at: new Date(ctx.now).toISOString(), history: ctx.probeHistory,
  incomplete: depthUnknown(ctx.probeHistory), stations: Object.keys(ctx.roster.stations).length });
/** Probe this stage's countries again if any has no result under a day old without failed requests. */
async function probeIfStale(ctx, us) {
  const roster = await refreshRoster(ctx);
  const stale = (h) => !h?.at || h.failedAges?.length || ctx.now - Date.parse(h.at) > DAY;
  if (Object.values(roster.stations).some((s) => inStage(s.country, us) && stale(ctx.probeHistory[s.country]))) await probe(ctx, us);
}

/* ------------------------------------------------------------ pulls */
/* The only record that anything is done: which spans of which station have been STORED (coverage.json). Nothing is ever
 * marked done for a gap or for a station that was not asked, so every gap is asked for again by the next run. */
export function addSpan(spans, from, to) {
  const all = [...spans, [from, to]].sort((a, b) => a[0] - b[0]);
  const out = [all[0].slice()];
  for (const [a, b] of all.slice(1)) {
    const last = out.at(-1);
    if (a <= last[1] + 60e3) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}
export const covers = (spans = [], from, to) => spans.some(([a, b]) => a <= from && b >= to);

const saveCoverage = (ctx) => { if (ctx.unsaved) { putJson(ctx.store, `${PREFIX}coverage.json`, ctx.coverage); ctx.unsaved = 0; } };

/** Ask for one batch of stations over one span. What comes is stored; a refused, rejected or unanswered request (and, in
 *  the daily pull, an empty one) is halved down to single stations, so one bad station costs only itself. Only the run's
 *  time limit stops the splitting. */
async function fetchBatch(ctx, group, ids, from, to, { prefix, live }) {
  let got = 0;
  const gap = (what, stations, r) => {
    ctx.gap({ what, country: group.country, from: stamp(from), to: stamp(to), stations, why: r.why, message: r.message });
    for (const id of stations) ctx.gapped.add(id);
    if (what === "refused" || what === "left out") for (const id of stations) ctx.lost.add(id);
    if (what === "no data" && live) for (const id of stations) ctx.silent.add(id);
    if (what === "request failed") ctx.count.broken += stations.length;
    ctx.count[what] = (ctx.count[what] ?? 0) + stations.length;
  };
  async function get(part, depth) {
    if (ctx.clock() > ctx.deadline) return void (ctx.count.notReached += part.length);
    const r = await timeseries(ctx, part, from, to, depth ? { tries: 2 } : undefined);
    if (r.kind === "late") return void (ctx.count.notReached += part.length);
    for (const id of part) ctx.asked.add(id);
    // An empty answer for several stations is looked into in the daily pull, and in history if any of them has delivered.
    const lookInto = r.kind === "empty" && part.length > 1 && (live || part.some((id) => ctx.got.has(id) || ctx.delivered.has(id)));
    if (r.kind === "ok" || (r.kind === "empty" && !lookInto)) {
      ctx.brokenRow = 0;
      const stored = r.stations.filter(hasObs);
      if (stored.length) {
        ctx.store.put(`${prefix}${ctx.seq++}.json.gz`, gzipSync(r.raw));
        got += stored.length;
        ctx.count.stored++;
        for (const s of stored) {
          ctx.got.add(s.STID);
          // Counted only: does the data start late or end early compared with what was asked for?
          const times = s.OBSERVATIONS.date_time;
          if (Date.parse(times[0]) > from + SHORT_BY || Date.parse(times.at(-1)) < to - SHORT_BY) ctx.count.short++;
        }
        if (!live) {
          for (const s of stored) ctx.coverage[s.STID] = addSpan(ctx.coverage[s.STID] ?? [], from, to);
          if (++ctx.unsaved >= 10) saveCoverage(ctx);
        }
      }
      const back = new Set(r.stations.map((s) => s.STID));
      const left = part.filter((id) => !back.has(id));
      const silent = part.filter((id) => back.has(id) && !stored.some((s) => s.STID === id));
      if (r.kind === "empty") gap("no data", part, r);
      else {
        if (left.length) gap("left out", left, r);
        if (silent.length) gap("no data", silent, r);
      }
      return;
    }
    if (r.kind === "refused") await alive(ctx);
    if (r.kind !== "failed") ctx.brokenRow = 0;
    else if (++ctx.brokenRow >= BROKEN_LIMIT) throw new RunStop(`the service keeps failing (${r.why})`);
    if (part.length === 1) {
      if (r.kind === "refused") ctx.refusedNow.add(part[0]);
      return void gap(r.kind === "refused" ? "refused" : "request failed", part, r);
    }
    await get(part.slice(0, part.length >> 1), depth + 1);
    await get(part.slice(part.length >> 1), depth + 1);
  }
  await get(ids, 0);
  if (!got) for (const id of ids) ctx.blank.add(id);
}

/** A different order each run, so that neighbours in the alphabet do not share a request (or a cut-off) every time. */
const shuffled = (ctx, ids) => ids.map((id) => [createHash("sha256").update(`${ctx.runId} ${id}`).digest("hex"), id]).sort().map((x) => x[1]);
/** Stations refused on their own before are asked apart, and after everything else: they cannot take good ones with them. */
const PASSES = [false, true];
const inPass = (ctx, ids, refused) => shuffled(ctx, ids.filter((id) => (ctx.refusedBefore.has(id) || ctx.refusedNow.has(id)) === refused));

/** A country (not the US) whose probe was refused gets a small sample, a different one each run, instead of everything.
 *  If the sample delivers, the country is asked in full again, at once, and probed anew by the next backfill. */
async function onlySampled(ctx, roster, country, from, to, opts) {
  const h = ctx.probeHistory[country];
  if (country === "US" || !h?.refused) return false;
  if (!ctx.sampled.has(country)) {
    ctx.sampled.add(country);
    const ids = shuffled(ctx, Object.keys(roster.stations).filter((id) => roster.stations[id].country === country)).slice(0, SAMPLE);
    await fetchBatch(ctx, { country }, ids, from, to, opts);
    if (ids.some((id) => ctx.got.has(id))) { h.refused = false; h.at = null; saveProbe(ctx); }
  }
  return h.refused;
}
const batchesOf = (ids) => Array.from({ length: Math.ceil(ids.length / BATCH) }, (_, i) => ids.slice(i * BATCH, (i + 1) * BATCH));

/** The window the daily pull should cover now, or null when the last one is recent enough. */
function liveWindow(ctx) {
  const { store, now } = ctx;
  const state = getJson(store, `${PREFIX}state.json`) ?? {};
  if (state.lastLive && now - Date.parse(state.lastLive) < 20 * HOUR) {
    ctx.say(`skip: the last daily pull is ${Math.round((now - Date.parse(state.lastLive)) / HOUR)} h old (under 20 h); nothing fetched`);
    return null;
  }
  // Overlap: always 72 h; after a longer break, from the last good pull, as far back as the probe found data.
  const depth = ctx.probeHistory.US?.days || LIVE_HOURS / 24;
  const from = minute(Math.max(Math.min(now - LIVE_HOURS * HOUR, state.lastLive ? Date.parse(state.lastLive) - DAY : now), now - Math.max(depth * DAY, LIVE_HOURS * HOUR)));
  if (state.lastLive && from > Date.parse(state.lastLive)) ctx.gap({ what: "older than the token reaches", from: state.lastLive, to: new Date(from).toISOString() });
  return { from, to: minute(now) };
}

async function livePhase(ctx, us, { from, to }) {
  const roster = await refreshRoster(ctx);
  const opts = { prefix: `${PREFIX}raw/live/${ctx.runId}/`, live: true };
  ctx.liveRan = true;
  const had = ctx.count.stored, missed = ctx.count.notReached, asked = new Set();
  for (const refused of PASSES) {
    for (const group of groups(roster).filter((g) => inStage(g.country, us))) {
      if (await onlySampled(ctx, roster, group.country, from, to, opts)) continue;
      for (const ids of batchesOf(inPass(ctx, group.ids.filter((id) => !asked.has(id) && !ctx.got.has(id)), refused))) {
        for (const id of ids) asked.add(id);
        await fetchBatch(ctx, group, ids, from, to, opts);
      }
    }
  }
  const cut = ctx.count.notReached - missed;
  if (cut) ctx.count.liveCut += cut;
  else if (ctx.count.stored > had) putJson(ctx.store, `${PREFIX}state.json`, { ...getJson(ctx.store, `${PREFIX}state.json`), lastLive: new Date(ctx.now).toISOString() });
  ctx.say(`daily pull, ${us ? "US" : "other countries"}: ${asked.size} stations asked for, ${ctx.count.stored - had} responses stored, ${Math.round((to - from) / HOUR)} h window`);
}

export async function daily(ctx) {
  const window = liveWindow(ctx);
  if (!window) return;
  for (const us of [true, false]) await livePhase(ctx, us, window);
}

/** Block starts (Mondays 00:00 UTC), newest first. */
export function blocks(now, since) {
  const size = BLOCK_DAYS * DAY, offset = 4 * DAY;   // 1970-01-05 was a Monday
  const out = [];
  for (let t = Math.floor((now - offset) / size) * size + offset; t + size > since; t -= size) out.push(t);
  return out;
}

/** What backfill wants, most valuable first: the last two weeks, then near and snow stations back in time (winter months
 *  first), then everything else. Clipped to what the probe says the token reaches; a country the probe could not measure
 *  is asked as far back as the best one. */
export function plan(roster, history, now, since) {
  const items = [];
  const best = Math.max(0, ...Object.values(history).map((h) => h.days ?? 0));
  for (const [n, group] of groups(roster).entries()) {
    const h = history[group.country];
    const depth = h?.days || best || (h?.failedAges?.length ? LIVE_HOURS / 24 : 0);   // failed probe: ask at least the live window
    if (!depth) continue;
    const reach = Math.max(since, now - depth * DAY);
    for (const start of blocks(now, reach)) {
      const from = minute(Math.max(start, reach)), to = minute(Math.min(start + BLOCK_DAYS * DAY, now));
      if (to <= from) continue;
      const month = new Date(start).getUTCMonth() + 1;
      const winter = group.south ? month >= 5 && month <= 10 : month >= 11 || month <= 4;
      const recent = now - start < 14 * DAY;
      items.push({ group, start, from, to, order: [recent ? 0 : 1, group.tier, recent || winter ? 0 : 1, -start, n] });
    }
  }
  return items.sort((a, b) => { for (let k = 0; k < a.order.length; k++) if (a.order[k] !== b.order[k]) return a.order[k] - b.order[k]; return 0; });
}

const need = (ctx, item) => item.group.ids.filter((id) => !covers(ctx.coverage[id], item.from, item.to));

async function historyPhase(ctx, us, items) {
  const roster = ctx.roster, asked = ctx.askedSpans;
  for (const refused of PASSES) {
    for (const item of items) {
      const opts = { prefix: `${PREFIX}raw/history/${stamp(item.from)}_${stamp(item.to)}/${ctx.runId}-`, live: false };
      if (await onlySampled(ctx, roster, item.group.country, item.from, item.to, opts)) continue;
      for (const ids of batchesOf(inPass(ctx, need(ctx, item).filter((id) => !asked.has(`${item.from} ${item.to} ${id}`)), refused))) {
        for (const id of ids) asked.add(`${item.from} ${item.to} ${id}`);
        await fetchBatch(ctx, item.group, ids, item.from, item.to, opts);
      }
      if (ctx.clock() > ctx.deadline) return;
    }
  }
}

/** All the US work (newest data, probe, history), then the other countries. */
export async function backfill(ctx, { since }) {
  const window = liveWindow(ctx), items = [];
  const before = ctx.count.notReached;
  const roster = await refreshRoster(ctx);
  const planned = (us) => plan(roster, ctx.probeHistory, ctx.now, since).filter((i) => inStage(i.group.country, us));
  const hasUS = Object.values(roster.stations).some((s) => s.country === "US");
  for (const us of [true, false]) {
    if (!us) await probeIfStale(ctx, us);          // first, so a refused country is only sampled
    if (window) await livePhase(ctx, us, window);
    if (us) await probeIfStale(ctx, us);
    const mine = planned(us);
    items.push(...mine);
    await historyPhase(ctx, us, mine);
  }
  // The US probe measured nothing: ask the US stations again as far back as the other countries showed.
  const usUnknown = hasUS && !ctx.probeHistory.US?.days;
  if (usUnknown) {
    const again = planned(true);
    items.splice(0, items.length, ...again, ...items.filter((i) => i.group.country !== "US"));
    await historyPhase(ctx, true, again);
  }
  if (!items.length) throw new RunStop("backfill has nothing it can ask for: the probe found no history");
  const left = items.reduce((n, i) => n + need(ctx, i).length, 0);
  const total = items.reduce((n, i) => n + i.group.ids.length, 0);
  ctx.say(`backfill: ${total - left} of ${total} station-weeks in reach are stored`);
  // A US resort without a station list has stations nobody knows about: the count above cannot include them.
  const usMissing = ctx.resorts.filter((r) => countryOf(r) === "US" && ctx.roster.missingResorts.includes(r.id)).length;
  ctx.say(ctx.clock() > ctx.deadline || ctx.count.notReached > before ? `backfill: time limit reached; ${left} station-weeks not stored yet, run backfill again`
    : usMissing ? `backfill: ${usMissing} US resort station list(s) MISSING: there is more to fetch, run backfill again`
    : usUnknown ? "backfill: US history DEPTH UNKNOWN (the US probe got no data): there may be more to fetch, run backfill again"
      : depthUnknown(ctx.probeHistory) ? "backfill: history DEPTH UNKNOWN (some probe requests failed): there may be more to fetch, run backfill again"
        : left ? `backfill: NOTHING LEFT except ${left} station-weeks of gaps or refused countries (run backfill again to ask again)`
          : "backfill: NOTHING LEFT to fetch");
}

/* ------------------------------------------------------------ run */
export async function run({ mode, env = process.env, store, resorts, fetchImpl, sleep, now = Date.now(), clock = Date.now, maxMinutes = 300,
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
  const deadline = clock() + maxMinutes * 60e3;
  const api = client(token, { fetchImpl, sleep, clock, deadline });
  const runId = `${stamp(now)}-${env.GITHUB_RUN_ID ?? "local"}-${mode}`;
  const notes = [], gaps = [];
  const ctx = { api, store, resorts, runId, now, clock, deadline, say, note: (x) => notes.push(x), gap: (x) => gaps.push(x),
    count: { stored: 0, broken: 0, notReached: 0, liveCut: 0, newMissing: 0, probeFailed: 0, short: 0 },
    asked: new Set(), got: new Set(), gapped: new Set(), lost: new Set(), silent: new Set(), blank: new Set(), refusedNow: new Set(), refusedBefore: new Set(),
    brokenRow: 0, seq: 0, rosterDone: false, sampled: new Set(), askedSpans: new Set(), delivered: new Set(), probeHistory: {}, coverage: {}, unsaved: 0, canary: new Set() };
  const fingerprint = createHash("sha256").update(token).digest("hex").slice(0, 12);
  const readState = () => getJson(store, `${PREFIX}state.json`) ?? {};
  let code = 0, error = null, known = new Set(), newLost = 0, newSilent = 0;
  try {
    const state = readState();
    known = new Set(state.knownGaps ?? []);
    ctx.canary = new Set(state.canary ?? []);
    ctx.refusedBefore = new Set(state.refusedStations ?? []);
    ctx.delivered = new Set(state.delivered ?? []);
    ctx.probeHistory = getJson(store, `${PREFIX}probe.json`)?.history ?? {};
    const probeRefused = Object.keys(ctx.probeHistory).filter((c) => ctx.probeHistory[c].refused);
    const silentBefore = new Set(state.silent ?? []);
    ctx.coverage = getJson(store, `${PREFIX}coverage.json`) ?? {};
    // A token found dead is checked again by every run; while the answer is no, the daily schedule stays green.
    if (state.refused?.token === fingerprint) await alive(ctx, { fresh: true });
    if (mode === "probe") {
      for (const us of [true, false]) await probe(ctx, us);
      if (!Object.values(ctx.probeHistory).some((h) => h.days)) {
        throw new RunStop(depthUnknown(ctx.probeHistory) ? "the probe's data requests failed: how far back the token reaches is unknown; run it again"
          : "no observations were returned for any station at any age: the token gives metadata only");
      }
    }
    else if (mode === "daily") await daily(ctx);
    else await backfill(ctx, { since: Date.parse(since) });
    // A country that was already refused before this run (its probe, or refusals and never any data) is not news again.
    const countryOfId = (id) => ctx.roster?.stations[id]?.country;
    const hadData = new Set([...ctx.delivered].map(countryOfId));
    const refusedCountries = new Set([...probeRefused, ...[...ctx.refusedBefore].map(countryOfId).filter((c) => !hadData.has(c))]);
    refusedCountries.delete("US");
    const isNews = (id) => !known.has(id) && !refusedCountries.has(countryOfId(id));
    newLost = [...ctx.lost].filter(isNews).length;
    // Nothing from a station that delivered before, or from a whole batch, is news the first time.
    newSilent = [...ctx.silent].filter((id) => !silentBefore.has(id) && (ctx.delivered.has(id) || ctx.blank.has(id))).length;
    // Asked for data and stored none: either the token is dead (alive throws) or something is wrong. Never a quiet green,
    // except a backfill (with no daily pull in it) that only asked again for gaps already reported.
    if (ctx.asked.size && !ctx.count.stored) {
      await alive(ctx, { fresh: true });
      const news = [...ctx.asked].filter(isNews).length;
      if (news || ctx.liveRan) { code = 1; say(`::error title=Synoptic stored nothing::${news} new and ${ctx.asked.size - news} already-listed station(s) asked for and nothing stored, although the token works.`); }
      else say("::warning title=Synoptic::nothing stored: only stations already listed as gaps were asked for");
    }
    const after = readState();
    delete after.refused;
    const knownGaps = [...new Set([...[...known].filter((id) => !ctx.got.has(id)), ...ctx.gapped])].sort();
    const without = (ids) => [...new Set(ids)].filter((id) => !ctx.got.has(id)).sort();
    putJson(store, `${PREFIX}state.json`, { ...after, knownGaps,
      silent: without([...silentBefore, ...ctx.silent]), delivered: [...new Set([...ctx.delivered, ...ctx.got])].sort(), worked: after.worked ?? new Date(now).toISOString(), canary: [...ctx.canary] });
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
  // Everything below runs after a stop too; the time limit leaves room for it before GitHub ends the job.
  saveCoverage(ctx);
  // The refused list only orders requests; it is kept even when the run stopped early.
  if (ctx.refusedNow.size || ctx.refusedBefore.size) {
    const refusedStations = [...new Set([...ctx.refusedBefore, ...ctx.refusedNow])].filter((id) => !ctx.got.has(id)).sort();
    putJson(store, `${PREFIX}state.json`, { ...readState(), refusedStations });
  }
  const c = ctx.count;
  if (c.broken) { code = 1; say(`::error title=Synoptic requests failed::${c.broken} station request(s) failed even after splitting. Anything else was stored; run backfill to fetch them (another daily pull within 20 h is skipped).`); }
  if (c.liveCut) { code = 1; say(`::error title=Synoptic daily pull cut short::time limit reached with ${c.liveCut} station(s) not asked; run backfill`); }
  if (!error && (newLost || c.newMissing)) { code = 1; say(`::error title=Synoptic refused or incomplete::${newLost} station(s) newly refused or left out, ${c.newMissing} resort(s) newly without a station list. The same gap next time is a warning, not a failure.`); }
  if (newSilent) { code = 1; say(`::error title=Synoptic stations went quiet::${newSilent} station(s) that delivered before, or a whole batch, newly returned nothing. The same gap next time is a warning.`); }
  if (c.probeFailed) { code = 1; say("::error title=Synoptic probe incomplete::some history-depth requests failed, so the depth may be underestimated; the next backfill probes again."); }
  if (c.short) say(`::warning title=Synoptic short series::${c.short} stored station span(s) start late or end early by more than 6 h`);
  if (ctx.gapped.size) say(`::warning title=Synoptic gaps::stations refused ${c.refused ?? 0}, left out ${c["left out"] ?? 0}, no data ${c["no data"] ?? 0} (counted per request; details in the private gap record)`);
  if (ctx.roster?.missingResorts.length) say(`::warning title=Synoptic::no station list for ${ctx.roster.missingResorts.length} resort(s); asked again every run`);
  if (ctx.noPrecip) say("::warning title=Synoptic::this account has no derived precipitation: asked without it");
  if (ctx.noQc) say("::warning title=Synoptic::this account has no QC service: values stored without QC flags");
  say(`requests ${api.used.requests}, station-hours asked for ${api.used.stationHours}, responses stored ${c.stored}, gaps ${gaps.length}`);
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
    process.exit(await run({ mode, store: r2Store(), resorts, maxMinutes: Number(opt("--max-minutes", 300)), since: opt("--since", DEFAULT_SINCE) }));
  } catch (e) {
    console.log(`::error title=Synoptic::the run stopped (${e.name})`);   // never the message or stack
    process.exit(1);
  }
}
