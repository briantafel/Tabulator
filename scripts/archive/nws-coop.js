/* ------------------------------------------------------------------ *
 * NWS Cooperative Observer (COOP) daily reports, ARCHIVE ONLY. Truth data:
 * snow measured on a board and water in a gauge, once a day.
 *
 * Service: RCC-ACIS web services, POST https://data.rcc-acis.org/MultiStnData
 * (docs.rcc-acis.org/acisws). Terms (rcc-acis.org/disclaimer.html, read
 * 2026-12-28): use of the data services accepts them; near-real-time data are
 * preliminary and may change; no restriction on automated use or redistribution
 * is stated. COOP observations are US government data. robots.txt is read at
 * the start of every pass and obeyed.
 *
 *   node scripts/archive/nws-coop.js daily    <outDir> [--dry-run]
 *   node scripts/archive/nws-coop.js backfill <outDir> [--dry-run]
 *
 * daily: the last DAYS days (late and corrected reports land; views keep the
 * newest fetch), skipped when this 12-hour slot already has a done marker.
 * backfill: one month at a time from BACKFILL_FROM, each uploaded and marked
 * before the next, so a stopped job resumes where it was.
 *
 * Stations: every station with a COOP id within RADIUS_KM of a western US app
 * resort (one request per state, a box round that state's resorts). Boxes
 * overlap, so a station is kept from the first reply that holds it, and its
 * distance is worked out against every western resort.
 *
 * NOTHING IS FILTERED. value_text carries, ";"-separated:
 *   T                 trace (value 0, as for CoCoRaHS)
 *   S                 counted in a later multi-day total (no value)
 *   flag=<x>          ACIS flag as sent (A = multi-day total)
 *   suspect=<reason>  a mark for whoever scores it, never a removal
 * Missing ("M") is no row, never a zero.
 * valid_start is EMPTY for a multi-day total and for a reading whose hour is
 * not given: neither is a known 24 h window, so neither can be paired with one.
 * ------------------------------------------------------------------ */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { coordsOf, fetchText, rowSink, saveRaw, sleep, zonedToUtc } from "./common.js";

export const SOURCE = "nws-coop";
export const PARSER_VERSION = "nws-coop-1";
export const FLAG = "ops.nwsCoopArchive";
export const API = "https://data.rcc-acis.org";
export const RADIUS_KM = 30;
export const DAYS = 10;
export const BACKFILL_FROM = "2024-10";        // winters 2024-25 and 2025-26, and this one so far
export const BUDGET_MS = 40 * 60e3;
export const MAX_LAG_DAYS = 2;                  // daily: every state must have a reading this recent

export const STATE = {
  California: "CA", Nevada: "NV", Washington: "WA", Oregon: "OR", Colorado: "CO", Utah: "UT",
  Wyoming: "WY", Idaho: "ID", Montana: "MT", "New Mexico": "NM",
};
/* element -> [variable, inches-to-metric factor, unit, instant?]. The order is the order of values in a data row. */
export const ELEMENTS = [
  ["snow", "new_snow_24h", 2.54, "cm", false],
  ["pcpn", "precip_24h", 25.4, "mm", false],
  ["snwd", "snow_depth", 2.54, "cm", true],
];

const km = ([a, b], [c, d]) => {
  const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2), y = Math.sin(((d - b) * r) / 2);
  return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y));
};

/** Western US app resorts, grouped by state. */
export function resortsByState(resorts) {
  const out = new Map();
  for (const r of resorts) {
    const st = STATE[r.region];
    if (!st || r.archiveOnly || !coordsOf(r)) continue;
    if (!out.has(st)) out.set(st, []);
    out.get(st).push(r);
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

/** west,south,east,north round the resorts, with a margin a little wider than RADIUS_KM. */
export function bboxOf(resorts) {
  const pts = resorts.map(coordsOf), lat = pts.map((p) => p[0]), lon = pts.map((p) => p[1]);
  const f = (x) => Number(x.toFixed(2));
  return [f(Math.min(...lon) - 0.45), f(Math.min(...lat) - 0.35), f(Math.max(...lon) + 0.45), f(Math.max(...lat) + 0.35)].join(",");
}

export const requestFor = (resorts, sdate, edate) => ({
  bbox: bboxOf(resorts), sdate, edate,
  elems: ELEMENTS.map(([name]) => ({ name, add: "f,t" })),
  meta: "name,sids,ll,elev,state",
});

/** One data cell: [value, flag, observation hour]. Any other shape throws: a changed reply must never be half-read. */
export function readCell(cell) {
  if (!Array.isArray(cell) || cell.length !== 3 || typeof cell[0] !== "string")
    throw new Error(`data cell is not [value, flag, hour]: ${JSON.stringify(cell)?.slice(0, 120)}; the reply's shape is not what this parser expects`);
  const raw = cell[0].trim();
  let flag = String(cell[1] ?? "").trim();
  const h = Number(cell[2]);
  const hour = Number.isInteger(h) && h >= 1 && h <= 24 ? h : null;
  if (raw === "M" || raw === "") return { kind: "missing" };
  if (raw === "S") return { kind: "subsequent", flag, hour };
  if (raw === "T") return { kind: "value", inches: 0, trace: true, flag, hour };
  const m = /^(\d+(?:\.\d+)?)(A?)$/.exec(raw);
  if (!m) throw new Error(`unreadable value "${raw}"`);
  if (m[2] && !flag.includes("A")) flag = `${flag}A`;
  return { kind: "value", inches: Number(m[1]), trace: false, flag, hour };
}

/** Marks for a day's snow against its water (inches). Archive marks only: not a scoring rule. Both must be single-day,
 *  measured values read at the same hour, and the snow at least 2 in. Daggett Pass 2026-12-21 (9 in, 0.10 in) is the case. */
export function suspectDay(snow, pcpn) {
  if (snow?.kind !== "value" || pcpn?.kind !== "value" || snow.inches < 2) return null;
  if (snow.flag.includes("A") || pcpn.flag.includes("A") || snow.hour !== pcpn.hour) return null;
  if (pcpn.inches === 0) return "snow_without_water";
  const ratio = snow.inches / pcpn.inches;
  if (ratio > 40) return "snow_water_ratio_over_40";
  if (ratio < 3) return "snow_water_ratio_under_3";   // can also be rain mixed into the gauge
  return null;
}

const coopId = (sids) => (sids ?? []).map((s) => String(s).split(" ")).find(([, type]) => type === "2")?.[0] ?? null;

/** One MultiStnData reply -> archive rows (observations and resort mappings). */
export function replyToRows(json, { resorts, fetchedAt, runId, from, to, seen = new Set(), within = resorts }) {
  if (json?.error) throw new Error(`ACIS error: ${String(json.error).slice(0, 200)}`);
  if (!Array.isArray(json?.data)) throw new Error("reply has no data array");
  const dates = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400e3) dates.push(new Date(t).toISOString().slice(0, 10));
  const rows = [], stations = [], suspects = [];
  const local = new Set(within.map((r) => r.id));
  let found = 0, newest = null;   // stations with a reading near THIS state's resorts, repeats included
  for (const st of json.data) {
    const id = coopId(st.meta?.sids), ll = st.meta?.ll;
    if (!id || !Array.isArray(ll)) continue;
    const [lon, lat] = ll;
    const near = resorts.map((r) => ({ r, d: km(coordsOf(r), [lat, lon]) })).filter((x) => x.d <= RADIUS_KM).sort((a, b) => a.d - b.d);
    if (!near.length) continue;
    // A box request returns one row per date in order, without the date. Asked for a single date, ACIS sends that day's
    // cells without the row around them.
    const byDay = dates.length === 1 && typeof st.data?.[0]?.[0] === "string" ? [st.data] : st.data;
    if (!Array.isArray(byDay) || byDay.length !== dates.length)
      throw new Error(`station ${id}: ${byDay?.length} days in the reply, ${dates.length} asked for`);
    const elevation = Number.isFinite(st.meta.elev) ? Math.round(st.meta.elev * 0.3048) : null;
    const base = { source: SOURCE, kind: "observation", station_id: `coop:${id}`, lat, lon, elevation_m: elevation,
      fetched_at: fetchedAt, run_id: runId, parser_version: PARSER_VERSION };
    let count = 0;
    const repeat = seen.has(id), mine = [], marks = [];
    byDay.forEach((day, i) => {
      if (!Array.isArray(day) || day.length !== ELEMENTS.length) throw new Error(`station ${id} ${dates[i]}: ${day?.length} elements, ${ELEMENTS.length} asked for`);
      const cells = day.map(readCell);
      const suspect = suspectDay(cells[0], cells[1]);
      if (suspect) marks.push(`${st.meta.name} ${dates[i]} ${suspect} (snow ${cells[0].inches} in, water ${cells[1].inches} in)`);
      cells.forEach((c, e) => {
        if (c.kind === "missing") return;
        const [, variable, factor, unit, instant] = ELEMENTS[e];
        // Observation hour is station-local. Unknown: the window is stamped to the end of the local date and says so.
        const end = zonedToUtc(dates[i], c.hour ?? 24, near[0].r.tz);
        const multi = c.kind === "subsequent" || c.flag.includes("A");
        // newest day with a new snow or water reading: the health of "today's reports are arriving"
        if (!instant && near.some((n) => local.has(n.r.id)) && (newest == null || dates[i] > newest)) newest = dates[i];
        const tags = [c.trace ? "T" : null, c.kind === "subsequent" ? "S" : null, c.flag ? `flag=${c.flag}` : null,
          suspect && e < 2 ? `suspect=${suspect}` : null].filter(Boolean).join(";");
        const unknown = c.hour == null;
        mine.push({ ...base,
          valid_start: instant ? end : multi || unknown ? null : new Date(Date.parse(end) - 86400e3).toISOString(), valid_end: end,
          period_label: instant ? (unknown ? "instant-hour-unknown" : "instant") : multi ? "multi-day" : unknown ? "24h-hour-unknown" : "24h",
          variable, unit, value: c.kind === "value" ? Number((c.inches * factor).toFixed(2)) : null, value_text: tags || null });
        count++;
      });
    });
    if (!count) continue;   // nothing but M: not a station we map
    if (near.some((n) => local.has(n.r.id))) found++;
    if (repeat) continue;   // already kept from another state's box
    seen.add(id);
    rows.push(...mine);
    suspects.push(...marks);
    stations.push({ id, name: st.meta.name, resorts: near.map((x) => x.r.id) });
    for (const n of near) {
      rows.push({ ...base, kind: "mapping", resort_id: n.r.id, variable: "candidate_distance", value: Number(n.d.toFixed(2)), unit: "km", value_text: st.meta.name ?? null });
    }
  }
  return { rows, stations, suspects, found, newest };
}

/** Does robots.txt forbid this path to every crawler? Only the "*" group is read. A Disallow that the path starts with
 *  counts; Allow lines are ignored, which errs on the side of not fetching. */
export function robotsForbids(text, path) {
  let inStar = false, sawRule = false;
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === "user-agent") {
      if (sawRule) { inStar = false; sawRule = false; }
      if (value === "*") inStar = true;
    } else {
      sawRule = true;
      if (inStar && key === "disallow" && value && path.startsWith(value.replace(/[*$].*$/, ""))) return true;
    }
  }
  return false;
}

async function checkRobots(fetchImpl, delayMs) {
  const { status, text } = await fetchImpl(`${API}/robots.txt`, { retries: 2, delayMs, timeoutMs: 30000 });
  if (status === 404) return;
  if (status !== 200) throw new Error(`robots.txt: HTTP ${status}. Not fetching: report this, do not work around it.`);
  if (robotsForbids(text, "/MultiStnData")) throw new Error("robots.txt disallows /MultiStnData. Stopped: do not work around it.");
}

async function postJson(body) {
  // fetchText is GET-only; ACIS takes a long query as a POSTed form field.
  const res = await fetch(`${API}/MultiStnData`, { method: "POST", signal: AbortSignal.timeout(90000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Tabulator/1.0 (forecast archive; low volume)" },
    body: new URLSearchParams({ params: JSON.stringify(body) }) });
  return { status: res.status, text: await res.text() };
}

/** Three tries for a network fault, 429 or 5xx; any other refusal is returned at once. */
export async function withRetries(post, body, delayMs, log) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await post(body);
      if (r.status !== 429 && r.status < 500) return r;
      last = new Error(`HTTP ${r.status}`);
    } catch (e) { last = e; }
    log(`  ${SOURCE}: try ${attempt} of 3 failed: ${last.message}`);
    if (attempt < 3) await sleep(delayMs * attempt * attempt);
  }
  throw last;
}

/** Fetch every state for one date span. A state that fails is named and the others carry on. */
export async function collectSpan({ byState, from, to, fetchedAt, runId, rawDir, log, post, maxLagDays = null, gapMs = 2000, retryDelayMs = 30000 }) {
  const rows = [], stations = [], suspects = [], failures = [], newest = {};
  const all = [...byState.values()].flat(), seen = new Set();
  for (const [state, resorts] of byState) {
    try {
      const body = requestFor(resorts, from, to);
      const { status, text } = await withRetries(post, body, retryDelayMs, log);
      // Whatever came back is kept, refusals included: it is uploaded even when nothing parses.
      await saveRaw(`${rawDir}/${state}-${from}-${to}.json.gz`, JSON.stringify({ request: body, status, response: text }));
      if (status !== 200) throw new Error(`HTTP ${status}: ${text.slice(0, 200)}`);
      const got = replyToRows(JSON.parse(text), { resorts: all, within: resorts, seen, fetchedAt, runId, from, to });
      if (!got.found) throw new Error(`no COOP station with a reading within ${RADIUS_KM} km of any resort`);
      for (const r of got.rows) rows.push(r);
      stations.push(...got.stations.map((s) => ({ ...s, state })));
      suspects.push(...got.suspects);
      newest[state] = got.newest;
      // Older days arriving must not hide that the newest ones have stopped.
      const oldest = maxLagDays == null ? null : new Date(Date.parse(`${to}T00:00:00Z`) - maxLagDays * 86400e3).toISOString().slice(0, 10);
      if (oldest && !(got.newest >= oldest)) failures.push(`${state}: no snow or water reading newer than ${got.newest ?? "none"} (expected ${oldest} or later)`);
    } catch (e) {
      failures.push(`${state}: ${e.message}`);
      log(`  ✗ ${SOURCE} ${state}: ${e.message}`);
    }
    await sleep(gapMs);
  }
  return { rows, stations, suspects, failures, newest };
}

export const slotKey = (iso) => `${SOURCE}/done/${iso.slice(0, 10)}-${Number(iso.slice(11, 13)) < 12 ? "a" : "b"}.json`;
export const monthKey = (month) => `${SOURCE}/backfill/${month}.json`;

export function monthsFrom(first, today) {
  const out = [];
  for (let d = new Date(`${first}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= today.slice(0, 7); d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
}

export function spanOfMonth(month, today) {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return [`${month}-01`, last < today ? last : today];
}

const s3 = (env, key) => [`s3://${env.R2_BUCKET}/${key}`, "--endpoint-url", `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`];

/** Is the key in the bucket? Only a silent exit 1 means no; anything else throws. */
export function markerExists(key, { env = process.env, exec = execFileSync } = {}) {
  try {
    return String(exec("aws", ["s3", "ls", ...s3(env, key)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).includes(key.split("/").pop());
  } catch (e) {
    if (e.status === 1 && !String(e.stderr ?? "").trim() && !String(e.stdout ?? "").trim()) return false;
    throw new Error(`could not look for the done marker: ${String(e.stderr ?? e.message).trim().slice(0, 300)}`);
  }
}

/** Parquet, raw tar and the run record, then the upload. The marker (if any) goes last. */
export function uploadRun({ dir, runId, month, marker, record }, { env = process.env, exec = execFileSync } = {}) {
  const sh = (cmd, args, extra = {}) => exec(cmd, args, { stdio: ["pipe", "inherit", "inherit"], ...extra });
  if (record.rows > 0) sh("python3", ["scripts/archive/to_parquet.py", `${dir}/rows`, `${dir}/up/archive`, runId, month]);
  const rawTo = `${dir}/up/raw/source=${SOURCE}/date=${runId.slice(0, 10)}`;
  sh("mkdir", ["-p", rawTo, `${dir}/up/runs`, `${dir}/raw`]);   // raw is empty if nothing was ever received
  sh("tar", ["-cf", `${rawTo}/${runId}.tar`, "-C", `${dir}/raw`, "."]);
  sh("cp", [`${dir}/manifest.json`, `${dir}/up/runs/${runId}.json`]);
  sh("aws", ["s3", "cp", `${dir}/up`, ...s3(env, ""), "--recursive", "--only-show-errors"]);
  sh("aws", ["s3", "ls", ...s3(env, `runs/${runId}.json`)]);
  if (marker) sh("aws", ["s3", "cp", "-", ...s3(env, marker), "--only-show-errors"], { input: JSON.stringify(record), stdio: ["pipe", "inherit", "inherit"] });
}

const oneLine = (s) => String(s).replace(/[\r\n]+/g, " ").slice(0, 600);

export async function run(mode, outDir, { flags, resorts, env = process.env, dryRun = false, post = postJson, robotsFetch = fetchText,
  hasMarker = markerExists, upload = uploadRun, log = (s) => console.error(s), now = Date.now, timing = {} }) {
  if (mode !== "daily" && mode !== "backfill") throw new Error(`mode must be daily or backfill, not "${mode}"`);
  // A dry run reads and writes nothing in the bucket, so it may run with the switch off.
  if (!dryRun && flags?.[FLAG] !== "on") { log(`${SOURCE}: switch ${FLAG} is not "on": nothing fetched`); return { code: 0, summary: `switch ${FLAG} is off` }; }
  const started = now();
  const today = new Date(started).toISOString().slice(0, 10);
  const byState = resortsByState(resorts);
  const stamp = new Date(started).toISOString().slice(0, 16).replace(":", "");
  const tag = mode === "daily" ? "nwscoop" : "nwscoopbackfill";
  const runBase = `${stamp}Z-${tag}-${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;

  const jobs = [];
  if (mode === "daily") {
    const marker = slotKey(new Date(started).toISOString());
    if (!dryRun && await hasMarker(marker, { env })) {
      log(`${SOURCE}: skip, this 12-hour slot is already collected (${marker})`);
      return { code: 0, summary: `skipped: current (${marker})` };
    }
    jobs.push({ from: new Date(started - (DAYS - 1) * 86400e3).toISOString().slice(0, 10), to: today, month: today.slice(0, 7), marker, runId: runBase });
  } else {
    for (const month of monthsFrom(BACKFILL_FROM, today)) {
      // The running month is never marked: it is not finished.
      const marker = month < today.slice(0, 7) ? monthKey(month) : null;
      if (!dryRun && marker && await hasMarker(marker, { env })) continue;
      const [from, to] = spanOfMonth(month, today);
      jobs.push({ from, to, month, marker, runId: `${runBase}-${month}` });
    }
    if (dryRun) jobs.splice(1);   // one month shows the shape
    log(`${SOURCE}: backfill, ${jobs.length} month(s) to fetch`);
  }

  await checkRobots(robotsFetch, timing.retryDelayMs ?? 5000);
  let code = 0;
  const lines = [];
  for (const job of jobs) {
    if (now() - started > BUDGET_MS) { code = 1; lines.push(`time budget spent before ${job.month}: run again to continue`); break; }
    const fetchedAt = new Date(now()).toISOString(), dir = `${outDir}/${job.month}`;
    const got = await collectSpan({ byState, from: job.from, to: job.to, fetchedAt, runId: job.runId, rawDir: `${dir}/raw`, log, post, maxLagDays: mode === "daily" ? MAX_LAG_DAYS : null, ...timing });
    await mkdir(`${dir}/rows`, { recursive: true });
    const sink = await rowSink(`${dir}/rows/${SOURCE}.ndjson.gz`);
    for (const r of got.rows) sink.write(r);
    await sink.close();
    const ok = got.failures.length === 0 && sink.count > 0;
    const record = { ok, rows: sink.count, stations: got.stations.length, from: job.from, to: job.to, suspects: got.suspects.length, newest: got.newest, failures: got.failures };
    await writeFile(`${dir}/manifest.json`, JSON.stringify({ runId: job.runId, fetchedAt, sources: { [SOURCE]: record } }, null, 1));
    lines.push(`${job.from}..${job.to}: ${got.stations.length} stations, ${sink.count} rows, ${got.suspects.length} suspect days${got.failures.length ? `; FAILED: ${got.failures.join(" | ")}` : ""}`);
    log(`${SOURCE}: ${lines.at(-1)}`);
    for (const s of got.suspects.slice(0, 20)) log(`  suspect: ${s}`);
    if (dryRun) {
      for (const s of got.stations) log(`  station ${s.state} coop:${s.id} ${s.name} -> ${s.resorts.join(",")}`);
      for (const r of got.rows.filter((r) => r.kind === "observation").slice(0, 8)) log(`  row ${JSON.stringify(r)}`);
    }
    if (!ok) { code = 1; console.log(`::error title=archive source ${SOURCE} failed::${oneLine(lines.at(-1))}`); }
    // What did arrive is uploaded (raw and the run record even with no rows); only a whole pass is marked done.
    if (!dryRun) upload({ dir, runId: job.runId, month: job.month, marker: ok ? job.marker : null, record }, { env });
  }
  return { code, summary: lines.join("\n") || "nothing to do" };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [mode, outDir, ...rest] = process.argv.slice(2);
  if (!mode || !outDir) { console.error("usage: nws-coop.js daily|backfill <outDir> [--dry-run]"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  const json = async (p) => JSON.parse(await readFile(`${root}${p}`, "utf8"));
  try {
    const r = await run(mode, outDir, { flags: await json("public/flags.json"), resorts: (await json("src/data/resorts.json")).resorts, dryRun: rest.includes("--dry-run") });
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${r.summary}\n`);
    process.exit(r.code);
  } catch (e) {
    console.log(`::error title=archive source ${SOURCE} failed::${oneLine(e.message)}`);
    process.exit(1);
  }
}
