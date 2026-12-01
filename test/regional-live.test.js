import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readPng } from "../scripts/maps/png.mjs";
import { readGrids } from "../src/lib/terrainField.js";
import { computeRegionalField, solveExact, capWeight } from "../src/lib/regionalField.js";

const FX = new URL("./fixtures/regional-live/", import.meta.url).pathname;
const L = JSON.parse(readFileSync(FX + "index.json", "utf8"));
const exp = JSON.parse(readFileSync(FX + "expected.json", "utf8"));
const g = readGrids(L, readPng(readFileSync(FX + "grid.png")), readPng(readFileSync(FX + "days.png")));

test("every day: the app's field equals the Python twin (regional_live.field_day) on the same bytes, to 1e-6 in", () => {
  for (let k = 0; k < L.dates.length; k++) {
    const r = computeRegionalField(L, g, k);
    assert.ok(!r.hidden, r.hidden);
    let worst = 0;
    for (let i = 0; i < exp.days[k].F.length; i++) worst = Math.max(worst, Math.abs(r.F[i] - exp.days[k].F[i]));
    assert.ok(worst < 1e-6, `day ${k}: max difference ${worst} in`);
    exp.days[k].scales.forEach((s, i) => assert.ok(Math.abs(r.a[i] - s) < 1e-3, `scale ${i}`));
  }
});

test("every day: the field at each chip equals that resort's blend running total (exact)", () => {
  for (let k = 0; k < L.dates.length; k++) {
    const r = computeRegionalField(L, g, k);
    L.resorts.forEach((c, i) => {
      assert.ok(Math.abs(r.F[c.chip[0] * L.gw + c.chip[1]] - c.totals_cm[k] / 2.54) < 1e-9, `${c.id} day ${k}`);
      assert.equal(Math.round(r.totalsIn[i]), c.chip_in[k]);
    });
  }
});

test("the last day is the whole window: running total through day k only uses days 0..k", () => {
  const a = computeRegionalField(L, g, 0), b = computeRegionalField(L, g, 2);
  assert.ok(Math.max(...b.F) > Math.max(...a.F), "more snow by the last day");
  assert.ok(computeRegionalField(L, g, 7).hidden && computeRegionalField(L, g, -1).hidden, "a day the map does not have is hidden");
});

test("hidden, never guessed: a scale outside 0.5-2 on a day with colour, a profile that lacks a day, a chip total the field cannot reach", () => {
  const bad = { ...L, resorts: L.resorts.map((r, i) => (i ? r : { ...r, totals_cm: r.totals_cm.map((v) => v * 6) })) };
  assert.match(computeRegionalField(bad, g, 2).hidden, /outside|blend/, "a blend 6x the pattern is refused");
  const nop = { ...L, resorts: L.resorts.map((r, i) => (i ? r : { ...r, prof: { ...r.prof, cm: { [L.dates[0]]: r.prof.cm[L.dates[0]] } } })) };
  assert.match(computeRegionalField(nop, g, 2).hidden, /lacks a day/);
  const nan = { ...L, resorts: L.resorts.map((r, i) => (i ? r : { ...r, ref_a: r.ref_a.map(() => NaN) })) };
  assert.ok(computeRegionalField(nan, g, 1).hidden, "NaN is refused, not drawn as zero");
});

test("the distance cap: full anchoring within 25 km of a chip, NBM's own field beyond 35 km, smooth between", () => {
  assert.equal(capWeight(0, 25000, 10000), 1);
  assert.equal(capWeight(25000, 25000, 10000), 1);
  assert.equal(capWeight(35000, 25000, 10000), 0);
  assert.equal(capWeight(60000, 25000, 10000), 0);
  let prev = 1;
  for (let d = 25000; d <= 35000; d += 250) { const c = capWeight(d, 25000, 10000); assert.ok(c <= prev + 1e-12); prev = c; }
  assert.ok(Math.abs(capWeight(30000, 25000, 10000) - 0.5) < 1e-12);
});

test("solveExact solves a small system and refuses a singular one", () => {
  const x = solveExact([[2, 1], [1, 3]], [5, 10]);
  assert.ok(Math.abs(x[0] - 1) < 1e-12 && Math.abs(x[1] - 3) < 1e-12);
  assert.throws(() => solveExact([[1, 2], [2, 4]], [1, 2]), /singular/);
});
