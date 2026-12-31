/* The regional map's JS (regionalField.js + regionalDraw.js) against its Python twin (scripts/maps/regional_app.py) on the SAME
   packed bytes: fixtures from `python3 scripts/maps/regional_app.py selftest test/fixtures/regional-app`. A mismatch fails loud. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readPng } from "../scripts/maps/png.mjs";
import { readGrids } from "../src/lib/terrainField.js";
import { computeRegionalWindow, solveExact, capWeight } from "../src/lib/regionalField.js";
import { sceneDrawing, sceneWindow, chipLabel, rangeText, LEVELS_IN, pickStill, dataLevels, closeLevels, areaLevels, lowIn, bandFill, BAND, MAX_DAYS, dayMatches, peakIn, MIN_PEAK_IN, sceneShapeProblem, MAX_FRAME_M, MIN_DOT_GAP_CSS } from "../src/lib/regionalDraw.js";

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

test("window: a viewer still on yesterday sees a map that starts on the resorts' today, and no other older map", () => {
  const built = { ...L, tz: "America/New_York", dates: L.dates.slice(1), resorts: L.resorts.map((r) => ({ ...r, day_cm: r.day_cm.slice(1) })) };
  const at = Date.parse(`${L.dates[1]}T05:45:00Z`); // 00:45 at the resorts, the evening before in the west
  const fresh = { ...built, nbm_cycle: new Date(at - 3 * 3.6e6).toISOString() };
  const w = sceneWindow(fresh, sheetsFrom(L), at);
  assert.ok(!w.problem, w.problem);
  assert.equal(w.dates[0], L.dates[1]);
  assert.match(sceneWindow({ ...fresh, tz: "America/Los_Angeles" }, sheetsFrom(L), at).problem, /stale/);
});

test("scale: an area's steps start at 2 in and spread over what it ends on; a mostly bare one keeps the curve", () => {
  assert.deepEqual(closeLevels(21, 41), [2, 10, 20, 25, 30, 35, 40]);
  for (const [low, max] of [[21, 41], [69, 180], [15, 35], [4, 12]]) {
    const lv = closeLevels(low, max);
    assert.equal(lv[0], 2);
    assert.ok(lv.length <= BAND.length && lv.every((v, i) => v < max && (!i || v > lv[i - 1])), `${lv}`);
  }
  const flat = (v) => new Float64Array(100).fill(v);
  assert.deepEqual(areaLevels([flat(21), flat(41)], 41), [2, 10, 20, 25, 30, 35, 40]);
  assert.deepEqual(areaLevels([flat(0)], 125), dataLevels(125));
  assert.equal(closeLevels(3, 30), null);
  assert.equal(closeLevels(6, 9), null);
  assert.equal(lowIn(Float64Array.from({ length: 100 }, (_, i) => i)), 5);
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
    assert.ok((rg.readoutKey || rg.sheetOf) && rg.title && rg.scenes.includes(rg.still), rid);
    for (const id of rg.scenes) assert.ok(rg.sheetOf && !rg.fallback ? cfg.scenes.some((s) => s.id === id) : cfg.scenes.find((s) => s.id === id)?.region === (rg.fallback ?? rid), id);
  }
  assert.equal(cfg.rangeRule.maxFrameKm * 1000, MAX_FRAME_M);
  assert.equal(cfg.rangeRule.minDotGapCss, MIN_DOT_GAP_CSS);
});

test("field cap: JS equals the Python twin to 1e-6 in; default (no cap) is unchanged; a cap under 1 is refused", () => {
  assert.ok(exp.cap.length >= 10);
  let bound = 0;
  for (const w of exp.cap) {
    const r = computeRegionalWindow(L, g, w.j, w.k, w.totals_in, w.cap);
    assert.ok(!r.hidden, r.hidden);
    assert.ok(maxDiff(r.F, w.F) < TOL, `cap ${w.cap} window ${w.j}-${w.k}`);
    L.resorts.forEach((c, i) => assert.ok(Math.abs(r.F[c.chip[0] * L.gw + c.chip[1]] - w.totals_in[i]) < 1e-9, "a cap never moves a chip"));
    const plain = computeRegionalWindow(L, g, w.j, w.k, w.totals_in);
    if (r.F.some((v, p) => v < plain.F[p] - 1e-9)) bound++;
  }
  assert.ok(bound > 0, "the cap binds somewhere on the fixture, or this test proves nothing");
  const w = exp.windows.at(-1);
  assert.deepEqual([...computeRegionalWindow(L, g, w.j, w.k, w.totals_in, null).F], [...computeRegionalWindow(L, g, w.j, w.k, w.totals_in).F]);
  assert.match(computeRegionalWindow(L, g, w.j, w.k, w.totals_in, 0.5).hidden, /cap/);
  assert.deepEqual([...computeRegionalWindow({ ...L, cap: 1 }, g, w.j, w.k, w.totals_in).F], [...computeRegionalWindow(L, g, w.j, w.k, w.totals_in, 1).F], "L.cap is the scene default");
});

/* ---- the rain/snow line: the map must have drawn the line the sheet used */
const withLines = (L, { src = "nbm", line = 1800, only = null } = {}) => ({
  ...L, resorts: L.resorts.map((r, i) => (only !== null && i !== only ? r : { ...r, prof: { ...r.prof,
    snow_line_m: Object.fromEntries(L.dates.map((d) => [d, src === "nbm" ? line : null])), line_src: Object.fromEntries(L.dates.map((d) => [d, src])) } })),
});
const sheetsWithLines = (L, { src = "nbm", line = 1800, edit = null } = {}) => {
  const s = sheetsFrom(L);
  for (const r of L.resorts) s[r.id].days = s[r.id].days.map((d) => ({ ...d, snowSrc: src, nbmLine: src === "nbm" ? line : null }));
  if (edit) edit(s);
  return s;
};

test("window: the map's snow line equals the sheet's, or the scene is hidden with the reason", () => {
  const Lw = withLines(L);
  assert.ok(!sceneWindow(Lw, sheetsWithLines(L), NOW).problem, "same line, same source: shown");
  assert.match(sceneWindow(Lw, sheetsWithLines(L, { line: 1700 }), NOW).problem, /snow line is 1800 m, the sheet's 1700 m/);
  assert.match(sceneWindow(Lw, sheetsWithLines(L, { edit: (s) => { s[L.resorts[1].id].days[1].snowSrc = "2c-fallback"; } }), NOW).problem, /from "nbm", the sheet's from "2c-fallback"/);
  assert.match(sceneWindow(Lw, sheetsFrom(L), NOW).problem, /sheet's from "nothing"/, "a sheet with no line information cannot confirm the map's line");
  const lost = withLines(L); delete lost.resorts[0].prof.snow_line_m[L.dates[1]];
  assert.match(sceneWindow(lost, sheetsWithLines(L), NOW).problem, /no snow line for this day/);
  assert.match(sceneWindow(Lw, sheetsWithLines(L, { edit: (s) => { s[L.resorts[0].id].days[0].nbmLine = null; } }), NOW).problem, /none|1800/);
});

test("window: a chip-day on the 2 C fallback hides the scene; an nbm day with no line hides it; a 2c day (any numeric line) compares equal; no line fields = not checked", () => {
  assert.match(sceneWindow(withLines(L, { src: "2c-fallback" }), sheetsWithLines(L, { src: "2c-fallback" }), NOW).problem, /no snow line for this day.*hidden/);
  const nbmNull = withLines(L); nbmNull.resorts[0].prof.snow_line_m[L.dates[0]] = null;
  assert.match(sceneWindow(nbmNull, sheetsWithLines(L, { edit: (s) => { s[L.resorts[0].id].days[0].nbmLine = null; } }), NOW).problem, /none|2 C rule/);
  // a "2c" day (lead 0, 4+) with a numeric line on both sides: shown; the sheet has a different number: hidden
  const two = { ...L, resorts: L.resorts.map((r) => ({ ...r, prof: { ...r.prof, snow_line_m: Object.fromEntries(L.dates.map((d) => [d, 826])), line_src: Object.fromEntries(L.dates.map((d) => [d, "2c"])) } })) };
  const sh2 = (line) => sheetsWithLines(L, { src: "2c", edit: (s) => { for (const r of L.resorts) s[r.id].days.forEach((d) => { d.nbmLine = line; }); } });
  assert.ok(!sceneWindow(two, sh2(826), NOW).problem, "2c day with a numeric line compares equal");
  assert.match(sceneWindow(two, sh2(900), NOW).problem, /826 m, the sheet's 900 m/);
  const plain = sceneWindow(L, sheetsFrom(L), NOW);
  assert.ok(!plain.problem, "no line fields on the chips: not checked");
  assert.match(sceneWindow(withLines(L, { only: 0 }), sheetsWithLines(L), NOW).problem, /built without one/, "one chip with a line, the other without while the sheet has lines: hidden");
  assert.ok(!sceneWindow(withLines(L, { only: 0 }), (() => { const s = sheetsFrom(L); s[L.resorts[0].id].days = s[L.resorts[0].id].days.map((d) => ({ ...d, snowSrc: "nbm", nbmLine: 1800 })); return s; })(), NOW).problem, "a chip with no line against a sheet with none: shown");
});

test("window: fails closed when the sheet has a snow line and the map was built without one (old build, or line switch off at build time)", () => {
  const r = sceneWindow(L, sheetsWithLines(L, { line: 2300 }), NOW);
  assert.match(r.problem, /sheet has a snow line.*built without one/);
  assert.match(sceneWindow(L, sheetsWithLines(L, { src: "2c" , line: 826 }), NOW).problem, /built without one/, "a 2c sheet line too");
  assert.ok(!sceneWindow(L, sheetsFrom(L), NOW).problem, "Wasatch style: no line on either side, unchanged");
});

test("levels from the data: at most seven, round, uneven (finer low), top below the max; the fixed scale is unchanged", () => {
  assert.deepEqual(dataLevels(125), [2, 5, 12, 24, 40, 72, 96]);
  assert.deepEqual(dataLevels(7), [1, 2, 3, 4, 5, 6]);
  for (let m = 1.5; m < 600; m += 0.7) {
    const lv = dataLevels(m);
    assert.ok(lv.length >= 1 && lv.length <= BAND.length && lv.at(-1) < m, `${m}: ${lv}`);
    assert.ok(lv.every((v, i) => !i || v > lv[i - 1]), `${m}: ${lv}`);
    if (m > 12) assert.ok(lv.at(-1) > 0.5 * m, `${m}: top level too low ${lv}`);
    assert.equal(bandFill(lv, lv[0]), BAND[0]);
    if (lv.length > 1) assert.equal(bandFill(lv, lv.at(-1)), BAND.at(-1));
  }
  assert.equal(dataLevels(NaN), LEVELS_IN);
  LEVELS_IN.forEach((t, i) => assert.equal(bandFill(LEVELS_IN, t), BAND[i]));
});

test("the still of a range is the open scene holding its top resort; a tie or no totals keeps the named one", () => {
  const rg = { still: "a", scenes: ["a", "b"] };
  const s = (id, peak) => ({ cfg: { id }, win: { totals: [[peak]] } });
  assert.equal(pickStill(rg, [s("a", 10), s("b", 20)]).cfg.id, "b");
  assert.equal(pickStill(rg, [s("a", 20), s("b", 20)]).cfg.id, "a");
  assert.equal(pickStill(rg, [{ cfg: { id: "b" } }, { cfg: { id: "a" } }]).cfg.id, "a");
  assert.equal(pickStill(rg, []), undefined);
});
