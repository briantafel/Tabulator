/* Low-board readings the archive does not hold, through the live collectors' own parsers (cocorahs.js, nws-coop.js).
 *
 *   node fetch_boards.mjs <job.json> <outDir>
 *
 * job = { cocorahs: [{ state, from, to, stations: { id: { lat, lon, elevation_m } } }], coop: [{ state, from, to }] }
 * Writes <outDir>/<source>-<state>-<yyyy-mm>.json (archive-shaped rows) per request. Any failure exits 1 and names the source;
 * 401/403 is not retried beyond what fetchText does (it returns a 4xx at once).
 */
import { readFile, writeFile } from "node:fs/promises";
import { fetchText, sleep } from "../archive/common.js";
import { reportsUrl, parseCsv, onlyState, reportRows, REPORT_COLUMNS } from "../archive/cocorahs.js";
import { API, requestFor, replyToRows, resortsByState, robotsForbids } from "../archive/nws-coop.js";

const [jobPath, outDir] = process.argv.slice(2);
const root = new URL("../..", import.meta.url).pathname;
const job = JSON.parse(await readFile(jobPath, "utf8"));
const { resorts } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
const byState = resortsByState(resorts);
const fetchedAt = new Date().toISOString(), runId = `ewg-1-${process.env.GITHUB_RUN_ID ?? "local"}`;
const mdY = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}/${d.slice(0, 4)}`;
const save = (source, p, rows) => writeFile(`${outDir}/${source}-${p.state}-${p.from.slice(0, 7)}.json`, JSON.stringify(rows));

for (const p of job.cocorahs ?? []) {
  const res = await fetchText(reportsUrl(p.state, `StartDate=${mdY(p.from)}&EndDate=${mdY(p.to)}`), { retries: 3, delayMs: 30000 });
  if (res.status !== 200) throw new Error(`cocorahs ${p.state} ${p.from}: HTTP ${res.status}`);
  if (!res.text.trim()) throw new Error(`cocorahs ${p.state} ${p.from}: an empty reply for a whole month`);
  const failures = [], rows = [];
  for (const rep of onlyState(parseCsv(res.text, REPORT_COLUMNS), p.state, failures, "reports")) {
    const st = p.stations[rep.StationNumber];
    if (st) rows.push(...reportRows(rep, st, { fetchedAt, runId }));
  }
  if (failures.length) throw new Error(`cocorahs: ${failures.join("; ")}`);
  await save("cocorahs", p, rows);
  console.error(`cocorahs ${p.state} ${p.from.slice(0, 7)}: ${rows.length} rows`);
  await sleep(1000);
}

if (job.coop?.length) {
  const robots = await fetchText(`${API}/robots.txt`, { retries: 2 });
  if (robots.status !== 200 && robots.status !== 404) throw new Error(`nws-coop robots.txt: HTTP ${robots.status}`);
  if (robots.status === 200 && robotsForbids(robots.text, "/MultiStnData")) throw new Error("nws-coop: robots.txt forbids /MultiStnData; not requested");
}

for (const p of job.coop ?? []) {
  const here = byState.get(p.state);
  if (!here) throw new Error(`nws-coop: no western resort in ${p.state}`);
  const res = await fetch(`${API}/MultiStnData`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Tabulator/1.0 (forecast archive; low volume)" },
    body: JSON.stringify(requestFor(here, p.from, p.to)), signal: AbortSignal.timeout(120000) });
  if (res.status !== 200) throw new Error(`nws-coop ${p.state} ${p.from}: HTTP ${res.status}`);
  const all = [...byState.values()].flat();
  const { rows } = replyToRows(await res.json(), { resorts: all, within: here, fetchedAt, runId, from: p.from, to: p.to });
  await save("nws-coop", p, rows.filter((r) => r.kind === "observation"));
  console.error(`nws-coop ${p.state} ${p.from.slice(0, 7)}: ${rows.length} rows`);
  await sleep(1000);
}
