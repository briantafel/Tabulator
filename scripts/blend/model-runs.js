/* Has any model the blend uses issued a run since the last blend? (2026-11-22, Brian: blend every ~3 h, timed to model updates.)
 *
 *   node scripts/blend/model-runs.js <prevBlendJson> <outJson>      -> prints new=true|false (and GITHUB_OUTPUT)
 *
 * The blend's three models issue a run every 6-12 h, so a blend every 3 h would mostly re-fetch the same runs. The workflow
 * wakes every 3 h and this decides whether there is anything to build. Each model's newest run (Open-Meteo's own
 * meta.json: last_run_initialisation_time) is compared with the ones stored in the last blend-forecast.json.
 * Signal: last_run_initialisation_time (the run's own cycle time). Open-Meteo's meta.json also has last_run_availability_time
 * (when it finished ingesting that run, e.g. HRRR 20Z cycle ingested 21:28Z); the init time changes exactly when a run lands, so
 * it is the honest trigger and needs no extra field. Fails open, never quiet: a model whose meta can't be read (2 tries) counts as NEW (a redundant blend costs minutes; a skipped
 * one shows a stale forecast), and the reason is printed. When NO model can be read the process exits 1 (after writing new=true). */
import { readFile, writeFile, appendFile } from "node:fs/promises";

// hrrr (2026-11-22, plan-near-term-models): gfs_seamless takes in each hourly HRRR run over the US, so a new HRRR run is a
// new day-1 forecast even when GFS itself has not moved (lead-1 correlation gfs_seamless vs HRRR 0.94).
// gem: Open-Meteo renamed its GEM domains; cmc_gem_gdps's meta.json froze at 2026-05-26, so the old id never showed a new run.
// STALE_DAYS: a model whose newest run is older than this is a dead id or a stalled feed. Warned loudly every wake.
export const STALE_DAYS = 3;
export const META_MODELS = { ecmwf_ifs025: "ecmwf_ifs025", gfs: "ncep_gfs025", gem: "cmc_gem_gdps_15km", hrrr: "ncep_hrrr_conus" };

/** prev/cur: {model: isoInit|null}. Returns {changed:[models], reasons:[...]}; null/missing current counts as changed. */
export function compare(prev, cur) {
  const changed = [], reasons = [];
  for (const m of Object.keys(META_MODELS)) {
    if (!cur?.[m]) { changed.push(m); reasons.push(`${m}: could not read its latest run, counted as new`); }
    else if (cur[m] !== prev?.[m]) { changed.push(m); reasons.push(`${m}: ${prev?.[m] ?? "none stored"} -> ${cur[m]}`); }
  }
  return { changed, reasons };
}

/** Models whose newest run is more than `days` old at `now` (ms). cur: {model: isoInit|null}. Null is handled by compare. */
export function stale(cur, now = Date.now(), days = STALE_DAYS) {
  return Object.entries(cur ?? {}).filter(([, t]) => t && now - Date.parse(t) > days * 864e5).map(([m, t]) => `${m}: newest run ${t} is over ${days} days old (dead meta id or stalled feed?)`);
}

export async function latest(id, fetchImpl = fetch) {
  const r = await fetchImpl(`https://api.open-meteo.com/data/${id}/static/meta.json`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  const t = j.last_run_initialisation_time;   // unix seconds
  if (!Number.isFinite(t)) throw new Error("no last_run_initialisation_time");
  return new Date(t * 1000).toISOString();
}

/** One model's newest run, with `tries` attempts and a short pause between them (2026-12-21: a single blip used to count as "unreadable").
 *  Returns {run, error}: run is null only after every attempt failed. */
export async function latestWithRetry(id, { fetchImpl = fetch, tries = 2, backoffMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let error = null;
  for (let a = 1; a <= tries; a++) {
    try { return { run: await latest(id, fetchImpl), error: null }; } catch (e) { error = e.message; }
    if (a < tries) await sleep(backoffMs * a);
  }
  return { run: null, error };
}

/** True when NO model's run could be read: Open-Meteo's metadata endpoint is down or unreachable, not one model's id. */
export function allUnreadable(cur) {
  const v = Object.values(cur ?? {});
  return v.length > 0 && v.every((t) => !t);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [prevPath, outPath] = process.argv.slice(2);
  let prev = {};
  try { prev = JSON.parse(await readFile(prevPath, "utf8")).modelRuns ?? {}; } catch { /* first run: everything is new */ }
  const cur = {};
  for (const [m, id] of Object.entries(META_MODELS)) {
    const { run, error } = await latestWithRetry(id);
    cur[m] = run;
    if (!run) console.error(`::warning::${m} (${id}): ${error} (after 2 tries)`);
  }
  for (const w of stale(cur)) console.error(`::warning::${w}`);
  const { changed, reasons } = compare(prev, cur);
  console.error(reasons.length ? `new model runs:\n  ${reasons.join("\n  ")}` : "no model has a new run since the last blend");
  await writeFile(outPath, JSON.stringify(cur));
  const line = `new=${changed.length > 0}\n`;
  process.stdout.write(line);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, line);
  // 2026-12-21: every model unreadable = the metadata endpoint is down. new=true is already written (the blend still builds: a
  // redundant blend costs minutes, a skipped one shows a stale forecast), but the check job goes RED so the outage is seen
  // and the alert job opens an issue; it used to be one warning per model in a green run.
  if (allUnreadable(cur)) {
    console.error("::error title=blend: Open-Meteo run metadata unreadable::none of the models' latest run could be read after 2 tries each (api.open-meteo.com/data/<model>/static/meta.json). The blend is built anyway this wake; the 'is there a new run?' gate is blind until this clears.");
    process.exitCode = 1;
  }
}
