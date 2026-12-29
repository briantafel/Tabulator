/* Daily SNOTEL readings the archive lacks, for the ensemble-row hindcast only (amendment A1, coverage run 52463739819):
 *   - highs and lows of winters 2020-21 to 2023-24 (the archive holds water and depth there, no high or low);
 *   - this season at stations that joined the live collector in December.
 *   node scripts/ensrow/fill_awdb.mjs <station_pairs.csv, or season.json for the app's stations> <out.json>
 * Writes {station: {date: {variable: value}}} in metric. Nothing is archived. Skips when <out.json> exists (the ranges are fixed). */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { toMetric } from "../archive/snotel.js";
import { awdbFetch } from "../season/awdb-fetch.js";

const API = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data";
const NAME = { WTEQ: "swe", SNWD: "snow_depth", PREC: "precip_accum", TMAX: "temp_max", TMIN: "temp_min" };
const UNIT = { WTEQ: "in", SNWD: "in", PREC: "in", TMAX: "degF", TMIN: "degF" };
const LATE = ["1314:OR:SNTL", "655:OR:SNTL", "922:NM:SNTL", "356:CA:SNTL"];

export function readRows(json, into) {
  let n = 0;
  for (const st of json) for (const el of st.data ?? []) {
    const code = el.stationElement?.elementCode;
    if (!NAME[code]) continue;
    const unit = el.stationElement?.storedUnitCode ?? el.stationElement?.unitCode ?? UNIT[code];
    for (const v of el.values ?? []) {
      const m = toMetric(code, v.value, unit);
      if (!m) continue;
      ((into[st.stationTriplet] ??= {})[v.date.slice(0, 10)] ??= {})[NAME[code]] = m.value;
      n++;
    }
  }
  return n;
}

export function stationsOf(csv) {
  const [head, ...lines] = csv.trim().split(/\r?\n/);
  const h = head.split(",");
  const at = (k) => { const i = h.indexOf(k); if (i < 0) throw new Error(`station_pairs.csv has no ${k}`); return i; };
  const cut = (l) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((x) => x.replace(/,$/, "").replace(/^"|"$/g, ""));
  const [s, t, q, src] = ["station_id", "tier", "pair_quality", "truth_source"].map(at);
  return [...new Set(lines.map(cut).filter((c) => c[t] === "mid" && c[q] === "strict" && c[src] === "snotel").map((c) => c[s]))].sort();
}

async function main([pairs, out]) {
  if (existsSync(out)) { console.log(`${out} is already here; nothing asked of AWDB`); return; }
  const text = readFileSync(pairs, "utf8");
  const all = pairs.endsWith(".json") ? [...new Set(Object.values(JSON.parse(text).resorts).map((r) => r.station?.id).filter(Boolean))].sort() : stationsOf(text);
  const jobs = [];
  for (const y of [2020, 2021, 2022, 2023]) for (let i = 0; i < all.length; i += 20)
    jobs.push([all.slice(i, i + 20), "TMAX,TMIN,WTEQ", `${y}-10-31`, `${y + 1}-04-30`]);
  jobs.push([LATE, "WTEQ,SNWD,PREC,TMAX,TMIN", "2026-10-31", "2026-12-28"]);
  const got = {};
  const get = async (url, { timeoutMs }) => { const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) }); return { status: r.status, text: await r.text() }; };
  for (const [ids, elements, beginDate, endDate] of jobs) {
    const q = new URLSearchParams({ stationTriplets: ids.join(","), elements, duration: "DAILY", beginDate, endDate });
    const r = await awdbFetch(`${API}?${q}`, { fetchText: get, label: `${beginDate} ${ids.length} stations` });
    if (r.status !== 200) throw new Error(`AWDB HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const n = readRows(JSON.parse(r.text), got);
    if (!n) throw new Error(`AWDB gave no readings for ${beginDate}..${endDate}`);
    console.log(`${beginDate}..${endDate}: ${ids.length} stations, ${n} readings`);
    await new Promise((f) => setTimeout(f, 3000));
  }
  writeFileSync(out, JSON.stringify(got));
}
if (process.argv[1]?.endsWith("fill_awdb.mjs")) await main(process.argv.slice(2));
