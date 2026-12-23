// temporary: compare national-network series with the NOAA / METAR listing of the same site (units and clock)
import { NETWORKS, loadStations, makeHttp } from "./wind-world.js";
const list = loadStations(), http = makeHttp({ cacheDir: "/tmp/cache" });
const ctx = { http, now: Date.now(), fetchedAt: new Date().toISOString(), runId: "check", fromMs: Date.parse("2025-01-01"), toMs: Date.parse("2025-02-01") };
const pairs = [["mf", "73257400", "ghcnh", "FRM00007889"], ["mf", "74056417", "ghcnh", "FRM00007470"]];
for (const [na, ia, nb, ib] of pairs) {
  try {
    const a = list.find((s) => s.net === na && s.id === ia), b = { net: nb, id: ib, station_id: `${nb}:${ib}` };
    if (!a) { console.log(na, ia, "not in list"); continue; }
    const ra = (await NETWORKS[na].fetch([a], ctx)).rows, rb = (await NETWORKS[nb].fetch([b], ctx)).rows;
    for (const v of ["wind_speed_mean", "wind_gust_max", "wind_dir_mean"]) {
      const B = new Map(rb.filter((r) => r.variable === v).map((r) => [r.valid_end, r.value]));
      const A = ra.filter((r) => r.variable === v);
      const out = [-2, -1, 0, 1, 2].map((h) => {
        let n = 0, sum = 0, sa = 0, sb = 0;
        for (const r of A) { const t = new Date(Date.parse(r.valid_end) + h * 3600e3).toISOString(); if (!B.has(t)) continue; let d = Math.abs(r.value - B.get(t)); if (v === "wind_dir_mean") d = Math.min(d, 360 - d); n++; sum += d; sa += r.value; sb += B.get(t); }
        return `lag${h}h n=${n} mae=${n ? (sum / n).toFixed(1) : "-"}${h === 0 && n && v !== "wind_dir_mean" ? ` ratio=${(sa / sb).toFixed(2)}` : ""}`;
      });
      console.log(`${na}:${ia} vs ${ib} ${v}: ${out.join(" | ")}`);
    }
  } catch (e) { console.log(na, ia, "FAILED", e.message); }
}
