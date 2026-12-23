// temporary: GeoSphere double ids (overlap) and four clock checks
import { NETWORKS, loadStations, makeHttp } from "./wind-world.js";
import { km } from "./wind-obs.js";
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
for (const [from, to] of [["2025-01-01", "2025-03-01"]]) {
  for (const [n, s] of [["bz", bz], ["ghcnh", gh]]) {
    const r = (await NETWORKS[n].fetch([s], ctx(from, to))).rows;
    console.log(s.station_id, "rows", r.length, JSON.stringify(r.reduce((a, x) => ((a[x.variable] = (a[x.variable] ?? 0) + 1), a), {})), r[0]?.valid_end, r.at(-1)?.valid_end);
  }
  await clock("bz:00390SF vs LIVE (NOAA copy of the METARs)", "bz", bz, "ghcnh", gh, from, to);
}
const lomb = list.filter((s) => s.net === "lomb");
for (const l of lomb.filter((s) => s.elev > 2400)) for (const s of ["BER1", "OFE1"]) {
  await clock(`${l.station_id} vs imis:${s}, summer time (1-24 Oct)`, "lomb", l, "slf", slf(s), "2026-10-01", "2026-10-25");
  await clock(`${l.station_id} vs imis:${s}, winter time (26 Oct-20 Dec)`, "lomb", l, "slf", slf(s), "2026-10-26", "2026-12-20");
}
