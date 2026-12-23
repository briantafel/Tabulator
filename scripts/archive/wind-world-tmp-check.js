// temporary: GeoSphere double ids (overlap) and four clock checks
import { NETWORKS, loadStations, makeHttp } from "./wind-world.js";
import { km } from "./wind-obs.js";
const list = loadStations(), http = makeHttp({ cacheDir: "/tmp/cache" });
const ctx = (a, b) => ({ http, now: Date.now(), fetchedAt: new Date().toISOString(), runId: "check", fromMs: Date.parse(a), toMs: Date.parse(b) });

console.log("== GeoSphere pairs: per id and window: speed hours, gust hours; both: hours in common, share identical");
const pairs = [["118", "12203"], ["119", "14302"], ["176", "12215"], ["83", "12302"], ["85", "12311"], ["47", "15105"], ["82", "15321"], ["28", "17002"], ["66", "17301"], ["184", "17315"]];
for (const [a, b] of pairs.flat().length ? pairs : []) {
  for (const [from, to] of [["2020-10-01", "2020-11-01"], ["2022-01-01", "2022-02-01"], ["2024-01-01", "2024-02-01"], ["2026-11-01", "2026-12-01"]]) {
    const sa = list.find((s) => s.net === "gsa" && s.id === a) ?? { id: a, station_id: `gsa:${a}` }, sb = list.find((s) => s.net === "gsa" && s.id === b) ?? { id: b, station_id: `gsa:${b}` };
    const got = await NETWORKS.gsa.fetch([sa, sb], ctx(from, to));
    const pick = (id, v) => new Map(got.rows.filter((r) => r.station_id === `gsa:${id}` && r.variable === v).map((r) => [r.valid_end, r.value]));
    const A = pick(a, "wind_speed_mean"), B = pick(b, "wind_speed_mean"), both = [...A.keys()].filter((t) => B.has(t));
    console.log(`${a}/${b} ${from.slice(0, 7)}: ${a} speed=${A.size} gust=${pick(a, "wind_gust_max").size} | ${b} speed=${B.size} gust=${pick(b, "wind_gust_max").size} | common=${both.length} identical=${both.length ? Math.round((100 * both.filter((t) => A.get(t) === B.get(t)).length) / both.length) : "-"}%`);
  }
}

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
const mch = (id) => list.find((s) => s.net === "mch" && s.id === id);
const slf = (id) => list.find((s) => s.station_id === `imis:${id}`) ?? { net: "slf", id, station_id: `imis:${id}` };
await clock("imis:GOR2 vs mch:gor", "slf", slf("GOR2"), "mch", mch("gor"), "2025-01-01", "2025-03-01");
await clock("imis:ATT2 vs mch:att", "slf", slf("ATT2"), "mch", mch("att"), "2025-01-01", "2025-03-01");
await clock("bz:00390SF vs iem:LIVE", "bz", { net: "bz", id: "00390SF", station_id: "bz:00390SF", sensors: ["WG", "WG.BOE", "WR"] }, "iem", list.find((s) => s.station_id === "iem:LIVE"), "2025-01-01", "2025-03-01");
const lomb = list.filter((s) => s.net === "lomb");
for (const l of lomb.filter((s) => s.elev > 2400)) {
  const near = list.filter((s) => s.net === "slf" && s.elev > 2400).map((s) => [km([l.lat, l.lon], [s.lat, s.lon]), s]).sort((x, y) => x[0] - y[0]).slice(0, 2);
  for (const [d, s] of near) await clock(`${l.station_id} (${l.elev} m) vs ${s.station_id} (${s.elev} m, ${d.toFixed(1)} km)`, "lomb", l, "slf", s, "2026-10-01", "2026-12-01");
}
