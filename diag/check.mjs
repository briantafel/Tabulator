import { readFileSync } from "node:fs";
import { inGeometry, zoneFor, nearestZone } from "../scripts/season/avalanche.js";
const layer = JSON.parse(readFileSync("diag/layer.json", "utf8"));
const sacAll = layer.features.filter((f) => f.properties?.center_id === "SAC");
console.log("SAC features:", sacAll.map((f) => `${f.properties.name} (${f.geometry?.type})`).join("; "));
const sac = sacAll.filter((f) => /central sierra/i.test(f.properties.name));
if (sac.length !== 1) throw new Error(`expected one Central Sierra feature, got ${sac.length}`);
const g = sac[0].geometry, only = { features: sac };
const inside = (lat, lon) => inGeometry([lon, lat], g);
const km = (lat, lon) => nearestZone([lat, lon], only).km;
const row = (label, lat, lon) => console.log(`POINT ${label} | ${lat.toFixed(5)}, ${lon.toFixed(5)} | ${inside(lat, lon) ? "INSIDE" : "OUTSIDE"} | ${km(lat, lon).toFixed(2)} km from outline | any zone: ${zoneFor([lat, lon], layer)?.zone ?? "none"}`);
row("our lookup point", 39.266, -120.128);
row("Mt Pluto summit (Wikipedia)", 39.2415733, -120.1396385);
row("resort point (Wikipedia)", 39.264, -120.125);
const t = JSON.parse(readFileSync("diag/terrain.json", "utf8"));
const lines = (x) => x.type === "LineString" ? [x.coordinates] : x.type === "MultiLineString" || x.type === "Polygon" ? x.coordinates
  : x.type === "MultiPolygon" ? x.coordinates.flat() : x.type === "GeometryCollection" ? x.geometries.flatMap(lines) : x.type === "Point" ? [[x.coordinates]] : [];
const dist = (a, b) => Math.hypot((b[0] - a[0]) * 111.32 * Math.cos(a[1] * Math.PI / 180), (b[1] - a[1]) * 110.57);
const tot = {};
for (const f of t.features) {
  let len = 0, inLen = 0, v = 0, vin = 0;
  for (const l of lines(f.geometry)) {
    for (const c of l) { v++; if (inside(c[1], c[0])) vin++; }
    for (let i = 1; i < l.length; i++) {
      const d = dist(l[i - 1], l[i]), n = Math.max(1, Math.ceil(d / 0.01));
      for (let k = 0; k < n; k++) {
        const s = (k + 0.5) / n; len += d / n;
        if (inside(l[i - 1][1] + s * (l[i][1] - l[i - 1][1]), l[i - 1][0] + s * (l[i][0] - l[i - 1][0]))) inLen += d / n;
      }
    }
  }
  const a = (tot[f.kind] ??= { len: 0, inLen: 0, v: 0, vin: 0, n: 0 });
  a.len += len; a.inLen += inLen; a.v += v; a.vin += vin; a.n++;
  if (f.kind === "ski_areas") console.log(`SKIAREA ${f.name} geometry=${f.geometry.type} vertices inside ${vin}/${v}`);
  if (f.kind === "lifts") {
    const l = lines(f.geometry)[0], end = (c) => `${c[1].toFixed(4)},${c[0].toFixed(4)}${c[2] != null ? ` ${Math.round(c[2])}m` : ""} ${inside(c[1], c[0]) ? "IN" : "OUT"} ${km(c[1], c[0]).toFixed(2)}km`;
    console.log(`LIFT ${f.name} [${f.type}, ${f.status}] inside ${len ? Math.round(100 * inLen / len) : 0}% of ${len.toFixed(2)} km | start ${end(l[0])} | end ${end(l.at(-1))}`);
  }
}
for (const [k, a] of Object.entries(tot)) console.log(`TOTAL ${k}: ${a.n} features, length inside ${a.len ? (100 * a.inLen / a.len).toFixed(1) : "n/a"}% of ${a.len.toFixed(1)} km, vertices inside ${a.vin}/${a.v}`);
