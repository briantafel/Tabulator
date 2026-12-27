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
import { km, swobRows, swobExtraRows, swobWindow, getJson as getJsonForProbe } from "./wind-obs.js";

const SWOB = "https://api.weather.gc.ca/collections/swob-realtime/items";
const RADIUS_KM = 40, LIMIT = 2000, HOUR = 3600e3;
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");

export function recoverWindows(fromMs, toMs, windowH) {
  const out = [];
  for (let t = fromMs; t < toMs; t += windowH * HOUR) out.push([t, Math.min(t + windowH * HOUR, toMs)]);
  return out;
}

export const RETENTION_DAYS = 28;   // SWOB-ML origin retention as documented in wind-obs.js; unproven to the day
export const END_LAG_H = 8;         // `end` is capped this far before now: hourly runs re-take the last 6 h (more after an outage) and one may
                                    // upload while this job runs (up to 80 min) after its archive snapshot, so newer data would be written twice

/** ISO date check for the env-var inputs. Throws a plain Error naming the bad value. */
export function parseDay(name, v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) throw new Error(`${name} must be a real YYYY-MM-DD date, got "${v}"`);
  return Date.parse(`${v}T00:00:00Z`);
}
/** End of range: a date, or the exact whole-hour UTC timestamp that --plan prints (so the Recover step can take the plan's own output back). */
export function parseEnd(v) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):00:00Z$/.exec(v);
  if (!m) return parseDay("end", v);
  const ms = Date.parse(v);
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== `${m[1]}T${m[2]}:00:00.000Z`) throw new Error(`end must be a real YYYY-MM-DD date or whole-hour UTC timestamp, got "${v}"`);
  return ms;
}
/** Validate the range. Returns { fromMs, toMs, capped, warnings, months } or throws. months = every archive partition that can hold a row
 *  for the range: the hourly job files rows under the month they were FETCHED, which is the observation month or any later month up to now. */
export function planRange({ start, end, nowMs }) {
  const fromMs = parseDay("start", start || "2026-11-23");
  const lagged = Math.floor((nowMs - END_LAG_H * HOUR) / HOUR) * HOUR;
  let toMs = end ? parseEnd(end) : lagged, capped = false;
  if (toMs > lagged) { toMs = lagged; capped = true; }
  if (!(fromMs < toMs)) throw new Error(`start ${iso(fromMs)} is not before end ${iso(toMs)} (end is capped ${END_LAG_H} h before now)`);
  const warnings = [];
  if (fromMs < nowMs - RETENTION_DAYS * 24 * HOUR) warnings.push(`start ${iso(fromMs)} is older than ~${RETENTION_DAYS} days: part of the range is probably gone from SWOB (the run will measure it and fail naming the lost range)`);
  const months = [];
  for (let d = new Date(Date.UTC(new Date(fromMs).getUTCFullYear(), new Date(fromMs).getUTCMonth(), 1)); d.getTime() <= nowMs; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.push(d.toISOString().slice(0, 7));
  return { fromMs, toMs, capped, warnings, months };
}

/** First time at or after fromMs (to 6 h resolution) at which the resort's box has any item; null if none before toMs. A fetch failure
 *  throws (a FetchError): it is NOT read as "expired". */
export async function earliestAvailable(base, fromMs, toMs, id, stats, net) {
  for (let t = fromMs; t < toMs; t += 6 * HOUR) {
    const { json } = await getJsonForProbe(`${base}&datetime=${iso(t)}/${iso(Math.min(t + 2 * HOUR, toMs))}`, stats, net);
    if ((json.features?.length ?? 0) > 0) return t;
  }
  return null;
}

/** Re-take [fromMs, toMs) for each resort. Returns { rows, windows, failures, empty, perResort }. */
export async function recover({ resorts, fromMs, toMs, windowH = 2, sink, rawDir, fetchedAt, runId, log, net = {}, deadline = Infinity, pause = 200 }) {
  const stats = {}, failures = [], empty = [], perResort = {}, warnings = [], rejected = [];
  let rows = 0, windows = 0, extraFails = 0;
  const written = new Set();
  for (const r of resorts) {
    const c = coordsOf(r); if (!c) { failures.push(`${r.id}: no coordinates`); continue; }
    const d = 0.45, bbox = [c[1] - d, c[0] - d, c[1] + d, c[0] + d].join(",");
    const base = `${SWOB}?f=json&limit=${LIMIT}&bbox=${bbox}`;
    const mine = perResort[r.id] = { windows: 0, ok: 0, rows: 0, features: 0, splits: 0 };
    // Retention: if the start is already gone from SWOB, say exactly which range is unrecoverable (distinct from a fetch failure).
    let startMs = fromMs;
    try {
      const first = await earliestAvailable(base, fromMs, toMs, r.id, stats, net);
      if (first === null) { failures.push(`${r.id}: UNRECOVERABLE: SWOB holds nothing for ${iso(fromMs)}/${iso(toMs)} (past its ~${RETENTION_DAYS} day retention, or an outage)`); mine.unrecoverable = [iso(fromMs), iso(toMs)]; continue; }
      if (first > fromMs) { startMs = first; mine.unrecoverable = [iso(fromMs), iso(first)]; failures.push(`${r.id}: UNRECOVERABLE: SWOB no longer holds ${iso(fromMs)}/${iso(first)} (zero items; ~${RETENTION_DAYS} day retention); recovering from ${iso(first)}`); }
    } catch (e) { failures.push(`${r.id}: could not tell what SWOB still holds (${e.message}); nothing recovered for this resort, rerun`); continue; }
    for (const [t0, t1] of recoverWindows(startMs, toMs, windowH)) {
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
          const out = swobRows(f, { fetchedAt, runId, onReject: (msg) => { const w = `${r.id} ${iso(t0)}/${iso(t1)} feature ${f.id ?? "?"}: impossible value dropped: ${msg}`; rejected.push(w); log(`::warning title=wind-eccc-recover impossible reading::${w.slice(0, 300)}`); } });
          // Same rule as the hourly job: a feature whose partner/gust fields cannot be read keeps its base 10-minute rows, is counted and
          // listed loudly, and does NOT fail the window (only a failed base fetch does). Nothing is written in place of the missing fields.
          try { out.push(...swobExtraRows(f, { fetchedAt, runId })); }
          catch (e) {
            extraFails++;
            const w = `${r.id} ${iso(t0)}/${iso(t1)} feature ${f.id ?? f.properties?.["msc_id-value"] ?? "?"}: extra (partner/gust) fields not read: ${e.message}`;
            warnings.push(w); log(`::warning title=wind-eccc-recover extra fields::${w.slice(0, 300)}`);
          }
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
  return { rows, windows, failures, empty, warnings, rejected, extraFails, perResort, netStats: stats };
}

/** The run summary. Dropped readings are listed on their own, whether or not anything else went wrong. */
export function summaryText(res, { fromMs, toMs, ids }) {
  const list = (items) => items.slice(0, 60).map((f) => `- ${f}`).join("\n") + (items.length > 60 ? `\n- and ${items.length - 60} more (see manifest.json)` : "");
  return `### wind-eccc-recover\n\nrange ${iso(fromMs)} to ${iso(toMs)}, resorts ${ids.join(", ")}\n\n\`\`\`\n${JSON.stringify(res.perResort, null, 1)}\n\`\`\`\n\n`
    + `${res.failures.length ? `**NOT recovered:**\n${list(res.failures)}` : "every window recovered"}\n`
    + (res.extraFails ? `\n**WARNING: ${res.extraFails} features had unreadable partner/gust fields (base 10-minute rows kept, extra rows NOT written for them):**\n${list(res.warnings)}\n` : "")
    + (res.rejected.length ? `\n**WARNING: ${res.rejected.length} impossible reading(s) dropped (not written):**\n${list(res.rejected)}\n` : "");
}

async function main() {
  const outDir = process.argv[2];
  if (!outDir) { console.error("usage: wind-eccc-recover.js <outDir>"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  const ids = (process.env.WE_RESORTS || "cypress,mont-sainte-anne").split(",").map((x) => x.trim()).filter(Boolean);
  const { resorts: all } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
  let plan;
  try { plan = planRange({ start: process.env.WE_START || "2026-11-23", end: process.env.WE_END || "", nowMs: Date.now() }); }
  catch (e) { console.error(`wind-eccc-recover: ${e.message}`); process.exit(2); }
  if (!/^[a-z0-9-]+(,[a-z0-9-]+)*$/.test(ids.join(","))) { console.error("resorts must be comma separated ids"); process.exit(2); }
  const wh = Number(process.env.WE_WINDOW_H || 2);
  if (!(wh >= 0.5 && wh <= 6)) { console.error("window_h must be between 0.5 and 6"); process.exit(2); }
  if (process.argv.includes("--plan")) {   // used by the workflow: validated values for later steps, no shell interpolation of inputs
    if (process.env.GITHUB_OUTPUT) { const { appendFileSync } = await import("node:fs"); appendFileSync(process.env.GITHUB_OUTPUT, `months=${plan.months.join(" ")}\nend=${iso(plan.toMs)}\n`); }
    console.log(`plan: ${iso(plan.fromMs)} to ${iso(plan.toMs)}${plan.capped ? ` (end capped ${END_LAG_H} h before now so this job cannot overlap hourly runs)` : ""}; archive months to compare against: ${plan.months.join(", ")}`);
    for (const w of plan.warnings) console.log(`::warning title=wind-eccc-recover::${w}`);
    return;
  }
  const resorts = ids.map((id) => all.find((r) => r.id === id && r.region === "Canada")).map((r, i) => { if (!r) { console.error(`unknown or non-Canadian resort ${ids[i]}`); process.exit(2); } return r; });
  const fetchedAt = new Date().toISOString();
  const { fromMs, toMs } = plan;
  const runId = `${fetchedAt.slice(0, 16).replace(/:/g, "")}Z-wind-recover-${process.env.GITHUB_RUN_ID ?? "local"}`;
  await mkdir(outDir, { recursive: true });
  const sink = await rowSink(`${outDir}/rows/wind-obs.ndjson.gz`);
  const log = (s) => console.error(s);
  const res = await recover({ resorts, fromMs, toMs, windowH: wh, sink, rawDir: `${outDir}/raw/wind-obs`, fetchedAt, runId, log, deadline: Date.now() + 80 * 60e3 });
  await sink.close();
  await writeFile(`${outDir}/manifest.json`, JSON.stringify({ runId, fetchedAt, sources: { "wind-obs": { ok: res.failures.length === 0, rows: sink.count, range: [iso(fromMs), iso(toMs)], resorts: ids, partitions_compared: plan.months, ...res } } }, null, 1));
  log(`wind-eccc-recover: ${res.windows} windows, ${sink.count} rows before de-duplication against the archive, ${res.failures.length} windows NOT recovered; network ${JSON.stringify(res.netStats)}`);
  for (const f of res.failures.slice(0, 40)) log(`  ✗ ${f}`);
  if (res.extraFails) log(`wind-eccc-recover: ${res.extraFails} features had unreadable partner/gust fields (base rows kept)`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summaryText(res, { fromMs, toMs, ids }));
  }
  if (res.failures.length) { if (process.env.GITHUB_ACTIONS) console.log(`::error title=wind-eccc-recover::${res.failures.length} windows not recovered, first: ${res.failures[0].slice(0, 300)}`); process.exit(1); }
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
