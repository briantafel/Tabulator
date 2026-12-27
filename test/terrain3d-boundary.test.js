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

test("the cut says what it is and how loose it is", () => {
  assert.ok(cfg.official_line.margin_m >= 100);
  assert.match(cfg.official_line.what, /NOT a surveyed line/);
  assert.ok(cfg.open_issues.length >= 2);
});
