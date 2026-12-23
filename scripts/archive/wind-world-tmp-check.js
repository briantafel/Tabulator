// temporary: Météo-France airport stations against the METARs of the same airfields, lag by lag, to fix the file clock
import { NETWORKS, makeHttp } from "./wind-world.js";
const http = makeHttp({ cacheDir: "/tmp/cache" });
const ctx = { http, now: Date.now(), fetchedAt: new Date().toISOString(), runId: "check", fromMs: Date.parse("2025-01-01"), toMs: Date.parse("2025-03-01") };
for (const [dept, icao] of [["73329001", "LFLB"], ["74182001", "LFLP"], ["38384001", "LFLS"]]) {
  try {
    const a = (await NETWORKS.mf.fetch([{ net: "mf", id: dept, station_id: `mf:${dept}` }], ctx)).rows;
    const b = (await NETWORKS.iem.fetch([{ net: "iem", id: icao, station_id: `iem:${icao}` }], ctx)).rows;
    for (const v of ["wind_speed_mean", "wind_dir_mean"]) {
      const B = new Map(b.filter((r) => r.variable === v).map((r) => [r.valid_end, r.value])), A = a.filter((r) => r.variable === v);
      console.log(dept, icao, v, A.length, B.size, [-2, -1, 0, 1, 2].map((h) => { let n = 0, e = 0; for (const r of A) { const t = new Date(Date.parse(r.valid_end) + h * 3600e3).toISOString(); if (B.has(t)) { let d = Math.abs(r.value - B.get(t)); if (v === "wind_dir_mean") d = Math.min(d, 360 - d); n++; e += d; } } return `lag${h} n=${n} mae=${n ? (e / n).toFixed(1) : "-"}`; }).join(" | "));
    }
  } catch (e) { console.log(dept, icao, "FAILED", e.message); }
}
