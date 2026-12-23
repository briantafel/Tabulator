/* Third pass of the 2026-12-23 North America probe (read-only): a road station can report 0 knots for ever when its
 * anemometer is missing or dead. For every RWIS station in the list, count readings with a real speed in two weeks. */
import { readFileSync } from "node:fs";
import { UA, sleep } from "./common.js";
const file = JSON.parse(readFileSync("src/data/wind-stations.json", "utf8"));
const by = new Map();
for (const list of [file.nws, file.iem]) for (const ss of Object.values(list)) for (const s of ss) if (s.net?.endsWith("_RWIS")) (by.get(s.net) ?? by.set(s.net, new Set()).get(s.net)).add(s.iem);
for (const [net, ids] of by) for (const [a, b] of [["2025-01-10", "2025-01-17"], ["2025-07-10", "2025-07-17"]]) {
  const q = new URLSearchParams({ network: net, src: "atmos", vars: "sknt,gust,drct", what: "txt", delim: "comma", tz: "UTC", sts: `${a}T00:00`, ets: `${b}T00:00` });
  for (const id of ids) q.append("stations", id);
  const res = await fetch(`https://mesonet.agron.iastate.edu/cgi-bin/request/rwis.py?${q}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(240000) });
  const L = (await res.text()).split("\n").filter((l) => l.trim()), H = (L.shift() ?? "").split(",").map((h) => h.trim());
  const [i, s, g, d] = ["station", "sknt", "gust", "drct"].map((k) => H.indexOf(k));
  const n = new Map([...ids].map((id) => [id, [0, 0, 0]]));
  for (const l of L) { const c = l.split(","), e = n.get(c[i]); if (!e) continue; e[0]++; if (Number(c[s]) > 0 || Number(c[g]) > 0) e[1]++; if (c[d]?.trim()) e[2]++; }
  for (const [id, [rows, moving, dir]] of n) console.log(`RW ${net} ${id} ${a.slice(5, 7)} rows=${rows} moving=${moving} dir=${dir} status=${res.status}`);
  await sleep(2500);
}
