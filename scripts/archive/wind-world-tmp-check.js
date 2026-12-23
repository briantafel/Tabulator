// temporary: GeoSphere double ids (overlap) and four clock checks
import { NETWORKS, loadStations, makeHttp } from "./wind-world.js";
const list = loadStations(), http = makeHttp({ cacheDir: "/tmp/cache" });
const ctx = (a, b) => ({ http, now: Date.now(), fetchedAt: new Date().toISOString(), runId: "check", fromMs: Date.parse(a), toMs: Date.parse(b) });

console.log("== clock checks: correlation of hourly means of A(t + lag) with B(t); the peak should be at lag 0");
const HOUR = 3600e3, HALF = 1800e3;
/** Mean of the values whose period ends inside (t - 1h, t]. */
function hourly(rows, v) {
  const m = new Map();
  for (const r of rows) if (r.variable === v) { const t = Math.ceil(Date.parse(r.valid_end) / HALF) * HALF; (m.get(t) ?? m.set(t, []).get(t)).push(r.value); }
  return (t) => { const x = [...(m.get(t) ?? []), ...(m.get(t - HALF) ?? [])]; return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null; };
}
function corr(p) { const n = p.length, mx = p.reduce((a, [x]) => a + x, 0) / n, my = p.reduce((a, [, y]) => a + y, 0) / n; let s = 0, sx = 0, sy = 0; for (const [x, y] of p) { s += (x - mx) * (y - my); sx += (x - mx) ** 2; sy += (y - my) ** 2; } return s / Math.sqrt(sx * sy); }
async function clock(label, netA, a, netB, b, from, to) {
  try {
    const ra = (await NETWORKS[netA].fetch([a], ctx(from, to))).rows, rb = (await NETWORKS[netB].fetch([b], ctx(from, to))).rows;
    for (const v of ["wind_speed_mean", "wind_gust_max"]) {
      const A = hourly(ra, v), B = hourly(rb, v), out = [];
      for (let lag = -6; lag <= 6; lag++) {
        const p = [];
        for (let t = Date.parse(from) + HOUR; t <= Date.parse(to); t += HOUR) { const x = A(t + lag * HALF), y = B(t); if (x !== null && y !== null) p.push([x, y]); }
        out.push([lag / 2, p.length > 20 ? corr(p) : NaN, p.length]);
      }
      const best = out.filter((o) => Number.isFinite(o[1])).sort((x, y) => y[1] - x[1])[0];
      console.log(`${label} ${v}: best lag ${best ? `${best[0]} h (r=${best[1].toFixed(3)}, n=${best[2]})` : "none"} | ${out.map((o) => `${o[0]}:${Number.isFinite(o[1]) ? o[1].toFixed(3) : "-"}`).join(" ")}`);
    }
  } catch (e) { console.log(label, "FAILED", e.message); }
}
const slf = (id) => ({ net: "slf", id, station_id: `imis:${id}` });
const bz = { net: "bz", id: "00390SF", station_id: "bz:00390SF", sensors: ["WG", "WG.BOE", "WR"] };
const gh = { net: "ghcnh", id: "ITI0000LIVE", station_id: "ghcnh:ITI0000LIVE" };
for (const y of [2021, 2022, 2023, 2024, 2026]) {
  const from = `${y}-01-01`, to = `${y}-03-01`;
  const r = (await NETWORKS.ghcnh.fetch([gh], ctx(from, to))).rows;
  console.log(gh.station_id, y, "Jan-Feb rows", r.length);
  if (r.length > 200) { await clock(`bz:00390SF vs LIVE (NOAA copy of the METARs) ${y}`, "bz", bz, "ghcnh", gh, from, to); break; }
}
