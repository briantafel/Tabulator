import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { circle, judge } from "../scripts/archive/wind-live-heights.js";

// The live-season wind test's rules. Once scripts/wind/live-prereg.json is on main neither it nor this hash ever changes.
const SHA256 = "6f1d31b22803eeef34df2b11f08c6dcfacb0172267577912f6e638d312569fde";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url));
const sha = (b) => createHash("sha256").update(b).digest("hex");
const raw = read("scripts/wind/live-prereg.json"), p = JSON.parse(raw);
const four = p.groups.colorado_four.stations, summits = p.groups.new_summits.stations;

test("the live wind rules are the ones that were fixed, and the scorer pins the same hash", () => {
  assert.equal(sha(raw), SHA256);
  assert.ok(read("scripts/wind/live_core.py").toString().includes(`PREREG_SHA256 = "${SHA256}"`));
});

test("they build on the frozen past-winter rules: same file, same Colorado positions, same line, every block taken over exists", () => {
  const base = read(p.base.file), old = JSON.parse(base);
  assert.equal(sha(base), p.base.sha256);
  assert.deepEqual(four.map((s) => [`iem:${s.id}`, s.lat, s.lon]), old.station_pool.stations.map((s) => [s.station_id, s.lat, s.lon]));
  assert.equal(p.event.threshold_kmh, old.event.threshold_kmh);
  assert.deepEqual(p.sample_rules.calls_ratio, { min: old.sample_rules.calls_ratio.min, max: old.sample_rules.calls_ratio.max });
  for (const k of p.base.taken_over) assert.ok(old[k], k);
});

test("the multiplier is the past-winter one", () => {
  assert.ok(read("claude/results-wind-past-winter-2026-12-29.md").toString().includes(String(p.candidate.multiplier)));
});

test("eleven summits, none closer than 500 m to another, every station of the test still collected live", () => {
  const live = new Set(Object.values(JSON.parse(read("src/data/wind-stations.json")).nws).flat().map((s) => s.id));
  const all = [...four, ...summits], r = Math.PI / 180;
  assert.equal(summits.length, 11);
  for (const s of all) assert.ok(live.has(s.id), `${s.id} was taken out of the live collector during the test`);
  for (const [i, a] of all.entries()) for (const b of all.slice(i + 1)) {
    const m = 6371000 * r * Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos(a.lat * r));
    assert.ok(m > 500, `${a.id} and ${b.id}`);
  }
});

test("the height check: 15 m from the listed height, 80% of the ground within 500 m lower", () => {
  const pts = circle(40, -111);
  assert.deepEqual(pts[0], [40, -111]);
  assert.equal(new Set(pts.map(String)).size, pts.length);
  assert.deepEqual([judge(3000, [2985, ...Array(8).fill(2900), 3100, 3100])].map((x) => [x.position, x.exposed]), [[true, true]]);
  assert.deepEqual([judge(3000, [2984.9, ...Array(7).fill(2900), 3100, 3100, 3100])].map((x) => [x.position, x.exposed]), [[false, false]]);
});
