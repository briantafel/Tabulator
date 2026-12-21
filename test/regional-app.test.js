/* The regional map's JS (regionalField.js + regionalDraw.js) against its Python twin (scripts/maps/regional_app.py) on the SAME
   packed bytes: fixtures from `python3 scripts/maps/regional_app.py selftest test/fixtures/regional-app`. A mismatch fails loud. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readPng } from "../scripts/maps/png.mjs";
import { readGrids } from "../src/lib/terrainField.js";
import { computeRegionalWindow, solveExact, capWeight } from "../src/lib/regionalField.js";
import { sceneDrawing, sceneWindow, chipLabel, rangeText, LEVELS_IN, MAX_DAYS, dayMatches, peakIn, MIN_PEAK_IN, sceneShapeProblem, MAX_FRAME_M, MIN_DOT_GAP_CSS } from "../src/lib/regionalDraw.js";

const FX = new URL("./fixtures/regional-app/", import.meta.url).pathname;
const L = JSON.parse(readFileSync(FX + "index.json", "utf8"));
const exp = JSON.parse(readFileSync(FX + "expected.json", "utf8"));
const g = readGrids(L, readPng(readFileSync(FX + L.grid)), readPng(readFileSync(FX + L.days)));
const TOL = 1e-6;

const maxDiff = (a, b) => { assert.equal(a.length, b.length, "lengths differ"); let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };

test("field: every window equals the Python twin to 1e-6 in, and every chip equals its blend total", () => {
  assert.ok(exp.windows.length >= 5);
  for (const w of exp.windows) {
    const r = computeRegionalWindow(L, g, w.j, w.k, w.totals_in);
    assert.ok(!r.hidden, r.hidden);
    const d = maxDiff(r.F, w.F);
    assert.ok(d < TOL, `window ${w.j}-${w.k}: max |JS - Python| = ${d} in`);
    assert.ok(maxDiff(r.a, w.a) < 1e-9, "scales");
    L.resorts.forEach((c, i) => assert.ok(Math.abs(r.F[c.chip[0] * L.gw + c.chip[1]] - w.totals_in[i]) < 1e-9, `${c.id} window ${w.j}-${w.k}`));
  }
});

test("drawing: bands, contour lines, chip labels and contour numbers equal the Python twin to 1e-6 px", () => {
  for (const w of exp.windows) {
    const r = computeRegionalWindow(L, g, w.j, w.k, w.totals_in);
    const d = sceneDrawing(L, r.F, w.totals_in, exp.css_per_cell, exp.bounds);
    assert.deepEqual(d.levels, w.levels, `levels ${w.j}-${w.k}`);
    for (const t of d.levels) {
      for (const [mine, theirs, what] of [[d.bands[t], w.bands[t], "band"], [d.lines[t], w.lines[t], "line"]]) {
        assert.equal(mine.length, theirs.length, `${what} ${t} in: ${mine.length} vs ${theirs.length} pieces`);
        mine.forEach((p, i) => assert.ok(maxDiff(p, theirs[i]) < TOL, `${what} ${t} in piece ${i}`));
      }
    }
    assert.equal(d.layoutOk, w.layout_ok);
    assert.equal(d.placed.length, w.placed.length);
    d.placed.forEach((p, i) => {
      const q = w.placed[i];
      assert.equal(p.id, q.id); assert.equal(p.anchor, q.anchor);
      assert.ok(Math.abs(p.x - q.x) < TOL && Math.abs(p.y - q.y) < TOL, `chip ${p.id}`);
      assert.ok(maxDiff(p.box, q.box) < TOL);
    });
    assert.equal(d.numbers.length, w.numbers.length, `numbers ${w.j}-${w.k}`);
    d.numbers.forEach((n, i) => {
      const q = w.numbers[i];
      assert.equal(n.level, q.level); assert.equal(n.text, q.text);
      assert.ok(Math.abs(n.x - q.x) < TOL && Math.abs(n.y - q.y) < TOL, `number ${n.text}`);
    });
  }
});

test("contour numbers never leave the safe band; chip labels stay inside it", () => {
  const b = exp.bounds;
  for (const w of exp.windows) {
    const r = computeRegionalWindow(L, g, w.j, w.k, w.totals_in);
    const d = sceneDrawing(L, r.F, w.totals_in, exp.css_per_cell, b);
    for (const n of d.numbers) assert.ok(n.x > b[0] && n.x < b[2] && n.y > b[1] && n.y < b[3], `${n.text} at ${n.x},${n.y}`);
    for (const p of d.placed) assert.ok(p.box[0] >= b[0] && p.box[2] <= b[2] && p.box[1] >= b[1] && p.box[3] <= b[3], p.id);
  }
});

test("hidden, never guessed: a total the field cannot reach, a missing profile day, a NaN, a window the map lacks", () => {
  const w = exp.windows.at(-1);
  assert.match(computeRegionalWindow(L, g, w.j, w.k, w.totals_in.map((t, i) => (i ? t : t * 6))).hidden, /outside|blend/);
  const nop = { ...L, resorts: L.resorts.map((r, i) => (i ? r : { ...r, prof: { ...r.prof, cm: { [L.dates[0]]: r.prof.cm[L.dates[0]] } } })) };
  assert.match(computeRegionalWindow(nop, g, 0, 2, w.totals_in).hidden, /lacks a day/);
  const nan = { ...L, resorts: L.resorts.map((r, i) => (i ? r : { ...r, ref_a: r.ref_a.map(() => NaN) })) };
  assert.ok(computeRegionalWindow(nan, g, 0, 1, exp.windows[1].totals_in).hidden, "NaN is refused, not drawn as zero");
  assert.ok(computeRegionalWindow(L, g, 0, 9, w.totals_in).hidden);
  assert.ok(computeRegionalWindow(L, g, 2, 1, w.totals_in).hidden);
  assert.match(computeRegionalWindow(L, g, 0, 1, [1, null, 2]).hidden, /no blend total/, "a missing total is not zero");
});

/* ---- the window the phone shows: from the sheet's own days and numbers, or nothing */
const sheetsFrom = (L, { from = 0, bump = 0, sf = false, drop = null } = {}) => Object.fromEntries(L.resorts.map((r, i) => [r.id, {
  snowfall: sf ? undefined : "tabulator",
  days: L.dates.slice(from).map((d, q) => ({ date: d, snow: drop === d ? null : r.day_cm[from + q] + (i === 0 && q === 0 ? bump : 0) })),
}]));
const NOW = Date.parse("2026-12-01T20:00:00Z");

test("window: the sheet's first day, its numbers; running totals in inches", () => {
  const w = sceneWindow(L, sheetsFrom(L), NOW);
  assert.ok(!w.problem, w.problem);
  assert.equal(w.j, 0);
  assert.deepEqual(w.dates, L.dates.slice(0, MAX_DAYS));
  L.resorts.forEach((r, i) => assert.ok(Math.abs(w.totals.at(-1)[i] - r.day_cm.reduce((s, v) => s + v, 0) / 2.54) < 1e-12));
  const w1 = sceneWindow(L, sheetsFrom(L, { from: 1 }), NOW);
  assert.equal(w1.j, 1, "the phone is a day further on: the window starts at the map's second day");
});

test("window: an hour's drift between the sheet and the grids does not drop the scene, a different forecast does", () => {
  assert.ok(!sceneWindow(L, sheetsFrom(L, { bump: 0.2 }), NOW).problem, "0.2 cm");
  assert.ok(!sceneWindow(L, sheetsFrom(L, { bump: 2.5 }), NOW).problem, "2.5 cm");
  assert.ok(dayMatches(40, 33.3) && dayMatches(0, 2.9) && !dayMatches(0, 3.5) && !dayMatches(40, 25) && !dayMatches(5, NaN));
});

test("window: hidden when the map is stale, the numbers differ, the sheet is not ours, or a day is missing", () => {
  assert.match(sceneWindow(L, sheetsFrom(L), NOW + 40 * 3.6e6).problem, /h old/);
  assert.match(sceneWindow(L, sheetsFrom(L, { bump: 8 }), NOW).problem, /built from/);
  assert.match(sceneWindow(L, sheetsFrom(L, { sf: true }), NOW).problem, /not showing/);
  assert.match(sceneWindow(L, sheetsFrom(L, { drop: L.dates[1] }), NOW).problem, /no snow/);
  const later = { ...L, dates: L.dates.map((d) => d.replace("2026-12-0", "2026-12-1")) };
  assert.match(sceneWindow(later, sheetsFrom(L), NOW).problem, /stale|include/);
});

test("labels and small rules", () => {
  assert.equal(chipLabel("Alta", 13.5), 'Alta 14"');
  assert.equal(chipLabel("Alta", 13.49), 'Alta 13"');
  assert.equal(rangeText("2026-12-01", "2026-12-05"), "Dec 1–5");
  assert.equal(rangeText("2026-11-29", "2026-12-03"), "Nov 29–Dec 3");
  assert.deepEqual(LEVELS_IN, [2, 4, 8, 12, 18, 24, 32]);
  assert.equal(capWeight(0, 25000, 10000), 1);
  assert.equal(capWeight(35000, 25000, 10000), 0);
  const x = solveExact([[2, 1], [1, 3]], [5, 10]);
  assert.ok(Math.abs(x[0] - 1) < 1e-12 && Math.abs(x[1] - 3) < 1e-12);
  assert.throws(() => solveExact([[1, 2], [2, 4]], [1, 2]), /singular/);
});

test("range rule: the peak is the snowiest resort's window total in inches; under MIN_PEAK_IN the range gets no map", () => {
  const w = sceneWindow(L, sheetsFrom(L), NOW);
  assert.ok(Math.abs(peakIn(w) - Math.max(...L.resorts.map((r) => r.day_cm.slice(0, w.dates.length).reduce((s, v) => s + v, 0))) / 2.54) < 1e-9);
  assert.equal(MIN_PEAK_IN, 4);
  assert.equal(peakIn({ totals: [[1, 2.5], [3.9, 2]] }), 3.9);
  assert.equal(peakIn(null), 0);
});

test("scene shape: frames up to 100 km on the long side, resort dots at least 24 px apart (Brian, 2026-12-07)", () => {
  assert.equal(MAX_FRAME_M, 100000);
  assert.equal(MIN_DOT_GAP_CSS, 24);
  const ok = { id: "x", frame_m: [30000, 95000], chips: [{ id: "a", dot_css: [50, 100] }, { id: "b", dot_css: [50, 600] }] };
  assert.equal(sceneShapeProblem(ok), null);
  assert.match(sceneShapeProblem({ ...ok, frame_m: [30000, 120000] }), /120 km is over the 100 km limit/);
  assert.match(sceneShapeProblem({ ...ok, chips: [ok.chips[0], { id: "b", dot_css: [60, 110] }] }), /a and b are 14 px apart/);
  assert.match(sceneShapeProblem({ id: "y", chips: [] }), /no frame size/);
  /* every scene shipped in the config passes, and every scene belongs to exactly the region that lists it */
  const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));
  for (const sc of cfg.scenes) assert.equal(sceneShapeProblem(sc), null, sc.id);
  for (const [rid, rg] of Object.entries(cfg.regions)) {
    assert.ok(rg.readoutKey && rg.title && rg.scenes.includes(rg.still), rid);
    for (const id of rg.scenes) assert.equal(cfg.scenes.find((s) => s.id === id)?.region, rid, id);
  }
  assert.equal(cfg.rangeRule.maxFrameKm * 1000, MAX_FRAME_M);
  assert.equal(cfg.rangeRule.minDotGapCss, MIN_DOT_GAP_CSS);
});

test("cap: every window equals the Python twin to 1e-6 in; default and null are today's field; line_src hides loudly (plan section 4/7)", () => {
  const cx = JSON.parse(readFileSync(FX + "expected-cap.json", "utf8"));
  assert.ok(cx.caps.length >= 9);
  let bound = 0;
  for (const w of cx.caps) {
    const r = computeRegionalWindow(L, g, w.j, w.k, w.totals_in, w.cap);
    assert.ok(!r.hidden, r.hidden);
    assert.ok(maxDiff(r.F, w.F) < TOL, `cap ${w.cap} window ${w.j}-${w.k}`);
    const free = computeRegionalWindow(L, g, w.j, w.k, w.totals_in);
    for (let p = 0; p < r.F.length; p++) if (r.F[p] < free.F[p] - 1e-9) { bound++; break; }
    L.resorts.forEach((c, i) => assert.ok(Math.abs(r.F[c.chip[0] * L.gw + c.chip[1]] - w.totals_in[i]) < 1e-9, "the cap never binds at a chip"));
    assert.deepEqual(computeRegionalWindow({ ...L, cap: w.cap }, g, w.j, w.k, w.totals_in).F, r.F, "L.cap = the argument");
  }
  assert.ok(bound > 0, "the lowest cap binds somewhere");
  const w0 = exp.windows[0];
  assert.deepEqual(computeRegionalWindow(L, g, w0.j, w0.k, w0.totals_in, null).F, computeRegionalWindow(L, g, w0.j, w0.k, w0.totals_in).F);
  for (const bad of [0, -1, NaN, "1.5"]) assert.ok(computeRegionalWindow(L, g, w0.j, w0.k, w0.totals_in, bad).hidden, `bad cap ${bad}`);
  const withSrc = structuredClone(L);
  withSrc.resorts.forEach((r) => { r.prof.line_src = Object.fromEntries(L.dates.map((d) => [d, "nbm"])); });
  assert.deepEqual(computeRegionalWindow(withSrc, g, w0.j, w0.k, w0.totals_in).F, computeRegionalWindow(L, g, w0.j, w0.k, w0.totals_in).F);
  withSrc.resorts[1].prof.line_src[L.dates[1]] = "2c-fallback";
  assert.match(computeRegionalWindow(withSrc, g, 0, 2, exp.windows.find((w) => w.j === 0 && w.k === 2).totals_in).hidden, /^NBM snow line missing for r1 on 2026-12-02/);
});
