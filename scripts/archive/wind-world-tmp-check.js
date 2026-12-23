// temporary: the same French automatic stations in both listings, lag by lag, to fix the clock of the Météo-France files
import { NETWORKS, loadStations, makeHttp } from "./wind-world.js";
const list = loadStations(), http = makeHttp({ cacheDir: "/tmp/cache" });
const ctx = { http, now: Date.now(), fetchedAt: new Date().toISOString(), runId: "check", fromMs: Date.parse("2025-01-01"), toMs: Date.parse("2025-02-01") };
for (const [ia, ib] of [["38191002", "FRM00007875"], ["38289401", "FRM00007582"], ["73304005", "FRM00007498"], ["74056001", "FRM00007469"], ["38567407", "FRM00007902"]]) {
  const a = list.find((s) => s.net === "mf" && s.id === ia);
  if (!a) { console.log(ia, "not in list"); continue; }
  try {
    const ra = (await NETWORKS.mf.fetch([a], ctx)).rows, rb = (await NETWORKS.ghcnh.fetch([{ net: "ghcnh", id: ib, station_id: `ghcnh:${ib}` }], ctx)).rows;
    for (const v of ["wind_speed_mean", "wind_gust_max"]) {
      const B = new Map(rb.filter((r) => r.variable === v).map((r) => [r.valid_end, r.value])), A = ra.filter((r) => r.variable === v);
      console.log(ia, ib, v, "mf", A.length, "ghcnh", B.size, [-3, -2, -1, 0, 1, 2, 3].map((h) => { let n = 0, e = 0; for (const r of A) { const t = new Date(Date.parse(r.valid_end) + h * 3600e3).toISOString(); if (B.has(t)) { n++; e += Math.abs(r.value - B.get(t)); } } return `lag${h} n=${n} mae=${n ? (e / n).toFixed(2) : "-"}`; }).join(" | "));
    }
    const hours = {}; for (const r of rb) if (r.variable === "wind_speed_mean") hours[r.valid_end.slice(11, 16)] = (hours[r.valid_end.slice(11, 16)] ?? 0) + 1;
    console.log("  ghcnh times", JSON.stringify(hours).slice(0, 200));
  } catch (e) { console.log(ia, "FAILED", e.message); }
}
