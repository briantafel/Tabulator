import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Big Sky's ring lives in two files: scripts/maps/boundaries/big-sky.json (lat/lon, the Snow by terrain map) and
// public/terrain3d/boundary.json (metres from Lone Peak, the 3D viewer). They must stay one ring (2026-12-27).
const json = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
const R = 6378137, LAT0 = 45.2775, LON0 = -111.4506, CF = Math.cos((LAT0 * Math.PI) / 180);
const merc = (lat) => R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const toXY = (lat, lon) => [R * ((lon - LON0) * Math.PI / 180) * CF, (merc(lat) - merc(LAT0)) * CF];
const cfg = json("scripts/maps/boundaries/big-sky.json");
const flat = json("public/terrain3d/boundary.json");
const view = [];
for (let i = 0; i < flat.length; i += 2) view.push([flat[i], flat[i + 1]]);
const inside = (pt, poly) => {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};

test("the viewer ring and the map ring are the same ring", () => {
  assert.equal(cfg.ring.length, view.length);
  cfg.ring.forEach(([la, lo], i) => {
    const [x, y] = toXY(la, lo);
    assert.ok(Math.hypot(x - view[i][0], y - view[i][1]) < 1.5, `vertex ${i} differs`);
  });
});

test("the cut is only near Dakota 3: every ring vertex outside that stretch is the untouched OSM vertex", () => {
  const osm = new Set(cfg.ring_osm.map((p) => p.join(",")));
  const kept = cfg.ring.filter((p) => osm.has(p.join(",")));
  assert.ok(kept.length >= 124, `only ${kept.length} OSM vertices kept`);
  const gone = cfg.ring_osm.filter((p) => !cfg.ring.some((q) => q.join(",") === p.join(",")));
  assert.ok(gone.length <= 4);
  for (const [la, lo] of gone) {                                  // vertices removed all lie west of Dakota 3 and above its bottom terminal
    const [x, y] = toXY(la, lo);
    assert.ok(x < -500 && y > -1500 && y < 0, `removed vertex ${la},${lo} is outside the Dakota Bowl stretch`);
  }
});

test("ground the official map prints as backcountry is outside the ring; Dakota 3 and its runs are inside", () => {
  const out = [[-600, -500], [-450, -200], [-900, -1000], [-700, -760]];  // Dakota Bowl, Hanging Valley, Wyoming Bowl side, west leg
  for (const p of out) assert.ok(!inside(p, view), `${p} is back inside the ring`);
  const ins = [[-240, -747], [-293, -1702], [-200, -400], [-300, -1000]];   // Dakota 3 top and bottom, Liberty Bowl, Badlands
  for (const p of ins) assert.ok(inside(p, view), `${p} fell outside the ring`);
});

const dseg = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
  const u = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
  return Math.hypot(p[0] - (a[0] + u * dx), p[1] - (a[1] + u * dy));
};
const distLine = (p, line) => Math.min(...line.slice(1).map((q, i) => dseg(p, line[i], q)));

test("the new stretch really sits inside the fitted official line by the clearance the file states", () => {
  const official = cfg.official_line.line.map(([la, lo]) => toXY(la, lo));
  const oldXY = cfg.ring_osm.map(([la, lo]) => toXY(la, lo));
  const ring = cfg.ring.map(([la, lo]) => toXY(la, lo));
  const dOld = (p) => Math.min(...oldXY.slice(1).map((q, i) => dseg(p, oldXY[i], q)));
  const d = [];
  for (let i = 1; i < ring.length; i++) {                         // sample every ~5 m along the segments that are not on the OSM ring
    const [a, b] = [ring[i - 1], ring[i]], n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 5));
    for (let k = 0; k <= n; k++) {
      const p = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      if (dOld(p) > 0.7) d.push(distLine(p, official));
    }
  }
  d.sort((x, y) => x - y);
  const stated = cfg.official_line.result.clearance_to_fitted_line_m;
  assert.ok(d.length > 300, `only ${d.length} samples on the new stretch`);
  assert.ok(d[0] >= stated.min - 1, `closest approach ${d[0].toFixed(1)} m is under the stated minimum ${stated.min} m`);
  assert.ok(Math.abs(d[Math.floor(d.length / 2)] - stated.median) <= 3, "stated median clearance is not what the ring has");
  assert.ok(stated.min >= 10, "the stated minimum clearance fell below 10 m: the cut no longer errs inward");
});

test("the margin is stated as an aim, with the real clearance and the fit error beside it, and the south edge is left to Brian", () => {
  assert.match(cfg.official_line.what, /ESTIMATE/);
  assert.match(cfg.official_line.margin_note, /aim/);
  assert.match(cfg.official_line.margin_basis, /median about 10 px/);
  assert.ok(cfg.open_issues.some((t) => /YOUR CALL, NOT CHANGED/.test(t) && /south edge/.test(t)));
});

test("no bundled run or lift lies mostly outside the ring, bar two unnamed stubs that were outside before the cut", () => {
  const share = (pts) => {
    let inn = 0, n = 0;
    for (let i = 1; i < pts.length; i++) {
      const [a, b] = [pts[i - 1], pts[i]], k = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 5));
      for (let j = 0; j < k; j++, n++) if (inside([a[0] + ((b[0] - a[0]) * j) / k, a[1] + ((b[1] - a[1]) * j) / k], view)) inn++;
    }
    return inn / n;
  };
  const out = json("public/terrain3d/trails.json").filter((t) => {
    const p = []; for (let i = 0; i < t.p.length; i += 2) p.push([t.p[i], t.p[i + 1]]);
    return p.length > 1 && share(p) < 0.5;
  });
  // the two unnamed intermediate stubs by the Shedhorn side were already outside the old ring; the two expert lines across Dakota Bowl are gone
  assert.deepEqual(out.map((t) => [t.d, t.n, t.p[0], t.p[1]]), [["i", "", 1105, -1694], ["i", "", 1205, -1838]]);
});

test("the viewer's live/saved OSM merge clips by LENGTH inside the ring, so the Dakota Bowl lines cannot come back", () => {
  const src = readFileSync(new URL("../public/terrain3d/index.html", import.meta.url), "utf8");
  const grab = (re) => { const m = src.match(re); assert.ok(m, `index.html no longer has ${re}`); return m[0]; };
  const code = [grab(/function inPoly\(x,y\)\{.*\}\n/), grab(/const KEEP_OUT=\[.*\];/), grab(/function shareIn\(p\)\{[\s\S]*?return tot\?ins\/tot:0;\}/)].join("\n");
  const { inPoly, shareIn, KEEP_OUT } = new Function("bnd", `${code}\nreturn {inPoly,shareIn,KEEP_OUT};`)(flat);
  assert.deepEqual(KEEP_OUT, cfg.keep);                              // same keep list as the map ring file
  // eastRuns() must really use this rule (a vertex-count clip there once let the Dakota Bowl lines back in)
  assert.ok(src.includes("if(!KEEP_OUT.includes(tg.name)&&shareIn(p)<.5)continue;"), "eastRuns() no longer clips fetched OSM ways by length with shareIn()");
  assert.ok(!/ins<p\.length\/4/.test(src), "the old vertex-count clip is back in index.html");
  assert.ok(inPoly(-240, -747) && !inPoly(-600, -500));
  const toM = (g) => g.flatMap(({ lat, lon }) => { const [x, y] = toXY(lat, lon); return [Math.round(x), Math.round(y)]; });
  const ways = json("public/terrain3d/osm_bigsky.json").elements.filter((w) => w.geometry && w.geometry.length > 1);
  const gone = new Set(), kept = [];
  for (const w of ways) {
    const s = shareIn(toM(w.geometry));
    if (!KEEP_OUT.includes((w.tags || {}).name) && s < 0.5) gone.add(w.id); else kept.push([w, s]);
  }
  assert.ok(gone.has(1461982321) && gone.has(1461982322), "the two unnamed Dakota Bowl expert ways are drawn again");
  for (const [w, s] of kept) assert.ok(s >= 0.5 || KEEP_OUT.includes(w.tags.name), `${w.id} ${w.tags.name} is mostly outside the ring and still drawn`);
  assert.ok(kept.some(([w]) => w.tags.name === "One and Only"), "the One and Only gondola must stay drawn");
});
