/* Observed snow depth at BC snow pillows for season.json `bcDepth` (BC River
 * Forecast Centre, Open Government Licence - British Columbia). Read by
 * src/lib/observed.js only; Shaping up does not use it.
 *
 * Same station pairing as the archive (scripts/archive/bc-asws.js): up to
 * three within 30 km, and as with SNOTEL the highest with a current reading
 * speaks. One reading a day, 08:00 UTC (about midnight Pacific, like SNOTEL's
 * daily value). A missing or negative reading is missing, never 0.
 *
 * Skips the download when the previous file's copy is under FRESH_MS old. A
 * failure throws; build.js keeps the previous copy and raises the alert, and
 * the app blanks any reading over two days old. */
import { parseStations, parseWide, pickStations, STATIONS_URL, currentUrl, checkUnits } from "../archive/bc-asws.js";
import { UA } from "../archive/common.js";

export const FRESH_MS = 12 * 3600e3;
const HOUR = "T08:00";

/** readings: Map(stationId → Map(date → cm)). */
export function bcDepths(picks, readings, { today }) {
  const out = {};
  const floor = new Date(Date.parse(`${today}T12:00:00Z`) - 2 * 86400e3).toISOString().slice(0, 10);
  for (const p of picks) {
    const days = [...(readings.get(p.station.id) ?? [])].sort(([a], [b]) => a.localeCompare(b));
    const [asOf, depth] = days.at(-1) ?? [];
    if (!asOf || asOf < floor) continue;
    const best = out[p.resort];
    if (best && (best.station.elevationM ?? -1) >= (p.station.elevation_m ?? -1)) continue;
    out[p.resort] = {
      station: { id: p.station.id, name: p.station.name, elevationM: p.station.elevation_m, km: p.km },
      asOf, depthCm: Math.round(depth),
      depthSeries: days.slice(-10).map(([d, v]) => [d, Math.round(v)]),
    };
  }
  return out;
}

export async function readDaily(lines, wanted, { from, fetchedAt }) {
  const readings = new Map();
  const values = [];
  await parseWide(lines, "SD", { wanted, from, fetchedAt, runId: "season", onRow: (r) => {
    if (!r.valid_start.includes(HOUR) || r.value < 0) return;
    values.push(r.value);
    if (!readings.has(r.station_id)) readings.set(r.station_id, new Map());
    readings.get(r.station_id).set(r.valid_start.slice(0, 10), r.value);
  } });
  checkUnits("SD", values);
  return readings;
}

export async function collectBcDepth(resorts, prevDoc, { now = new Date(), timeoutMs = 40_000, fetchImpl = fetch, log = console.log } = {}) {
  const age = now - Date.parse(prevDoc?.bcDepthFetchedAt ?? "");
  if (age >= 0 && age < FRESH_MS) {
    log(`bc depth: skipped, the copy from ${prevDoc.bcDepthFetchedAt} is under ${FRESH_MS / 3600e3} h old`);
    return { bcDepth: prevDoc.bcDepth ?? {}, bcDepthFetchedAt: prevDoc.bcDepthFetchedAt };
  }
  if (!(timeoutMs > 1000)) throw new Error("no time left for the BC depth download");
  const signal = AbortSignal.timeout(timeoutMs);
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: { "User-Agent": UA }, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return res.text();
  };
  const picks = pickStations(parseStations(JSON.parse(await get(STATIONS_URL))), resorts);
  const wanted = new Map(picks.map((p) => [p.station.id, p.station]));
  if (!wanted.size) throw new Error("no BC ASWS station near any Canadian resort");
  const from = new Date(now.getTime() - 10 * 86400e3).toISOString();
  const readings = await readDaily((await get(currentUrl("SD"))).split("\n"), wanted, { from, fetchedAt: now.toISOString() });
  const bcDepth = bcDepths(picks, readings, { today: now.toISOString().slice(0, 10) });
  log(`bc depth: ${Object.keys(bcDepth).length} resorts with a current pillow reading (${wanted.size} stations near ${new Set(picks.map((p) => p.resort)).size} resorts)`);
  if (!Object.keys(bcDepth).length) throw new Error("no BC station has a depth reading in the last two days");
  return { bcDepth, bcDepthFetchedAt: now.toISOString() };
}
