/* One-resort scenes (Brian, 2026-12-07): the Cascades and the Coast Mountains get one scene per resort, because two resorts do not fit
   one 100 km frame there. Checks the single-chip field against its Python twin, the shape rule, the captions, the window match and
   the gate. Nothing here is visible in the app: every one of these regions is "pending" (until 2026-12-21; now "unscored", see regional-unscored.test.js). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readPng } from "../scripts/maps/png.mjs";
import { readGrids } from "../src/lib/terrainField.js";
import { computeRegionalWindow } from "../src/lib/regionalField.js";
import {
  sceneShapeProblem, sceneWindow, peakIn, stillCaption, legendNote, isSingleAnchor, STILL_CAPTION, openScenes, regionGate, MAX_FRAME_M,
} from "../src/lib/regionalDraw.js";

const FX = new URL("./fixtures/regional-app/", import.meta.url).pathname;
const L = JSON.parse(readFileSync(FX + "index.json", "utf8"));
const exp = JSON.parse(readFileSync(FX + "expected.json", "utf8"));
const g = readGrids(L, readPng(readFileSync(FX + L.grid)), readPng(readFileSync(FX + L.days)));
const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));
const L1 = { ...L, resorts: L.resorts.slice(0, 1) };
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };

test("single chip: every window equals the Python twin to 1e-6 in and the chip equals the blend total", () => {
  assert.equal(exp.single.windows.length, 5);
  for (const w of exp.single.windows) {
    const r = computeRegionalWindow(L1, g, w.j, w.k, w.totals_in);
    assert.ok(!r.hidden, r.hidden);
    assert.equal(r.a.length, 1);
    assert.ok(maxDiff(r.F, w.F) < 1e-6, `window ${w.j}-${w.k}`);
    assert.ok(Math.abs(r.a[0] - w.a[0]) < 1e-9);
    const c = L1.resorts[0].chip;
    assert.ok(Math.abs(r.F[c[0] * L.gw + c[1]] - w.totals_in[0]) < 1e-9);
  }
});

test("single chip: the scale gate hides a blend 3x what NBM's pattern supports, and a bad total is never drawn", () => {
  const r = computeRegionalWindow(L1, g, 0, 2, [3 * exp.single.windows.find((w) => w.j === 0 && w.k === 2).totals_in[0]]);
  assert.match(r.hidden, /outside 0\.5-2/);
  assert.match(computeRegionalWindow(L1, g, 0, 2, [NaN]).hidden, /no blend total/);
  assert.match(computeRegionalWindow(L1, g, 0, 2, []).hidden, /no blend total/);
});

test("single chip: sceneWindow matches the day only against its own sheet and totals have one column", () => {
  const NOW = new Date(L.nbm_cycle).getTime() + 2 * 3.6e6;
  const r0 = L1.resorts[0];
  const sheets = { [r0.id]: { snowfall: "tabulator", days: L.dates.map((d, i) => ({ date: d, snow: r0.day_cm[i] })) } };
  const w = sceneWindow(L1, sheets, NOW);
  assert.ok(!w.problem, w.problem);
  assert.ok(w.totals.every((t) => t.length === 1));
  assert.ok(Math.abs(w.totals.at(-1)[0] - r0.day_cm.slice(0, w.dates.length).reduce((s, v) => s + v, 0) / 2.54) < 1e-9);
  assert.ok(Math.abs(peakIn(w) - w.totals.at(-1)[0]) < 1e-12);
  const off = { [r0.id]: { snowfall: "tabulator", days: L.dates.map((d, i) => ({ date: d, snow: r0.day_cm[i] * 3 + 5 })) } };
  assert.match(sceneWindow(L1, off, NOW).problem, /the map was built from/);
  assert.match(sceneWindow(L1, {}, NOW).problem, /no sheet/);
});

test("shape rule: one resort passes (no dot pair to test); no resort fails; the frame cap still applies", () => {
  const one = { id: "coast-whistler", frame_m: [13000, 28263.7], chips: [{ id: "whistler", name: "Whistler", dot_css: [201, 387] }] };
  assert.equal(sceneShapeProblem(one), null);
  assert.match(sceneShapeProblem({ ...one, chips: [] }), /no resort in the scene/);
  assert.match(sceneShapeProblem({ ...one, chips: undefined }), /no resort in the scene/);
  assert.match(sceneShapeProblem({ ...one, frame_m: [40000, MAX_FRAME_M + 1] }), /over the 100 km limit/);
});

test("captions: one chip says the pattern is not scored; two or more (the Wasatch) keep the old text", () => {
  const one = { chips: [{ id: "whistler", name: "Whistler" }] };
  assert.equal(isSingleAnchor(one), true);
  assert.equal(stillCaption(one), "Snowfall pattern around Whistler · NOAA NBM, Tabulator terrain-adjusted · anchored to one forecast, pattern not scored");
  assert.match(legendNote(one), /Whistler.*anchored to one forecast, not scored/);
  for (const sc of cfg.scenes.filter((s) => s.region === "wasatch")) {
    assert.equal(stillCaption(sc), STILL_CAPTION, sc.id);
    assert.equal(legendNote(sc), null, sc.id);
  }
  assert.equal(STILL_CAPTION, "Snowfall by terrain · NOAA NBM, Tabulator terrain-adjusted");
  assert.equal(stillCaption(null), STILL_CAPTION);
});

test("scenes.json: the range rule says 1+ resort per scene; the Coast Mountains and the Cascades are one scene per resort, gated off", () => {
  assert.equal(cfg.rangeRule.minResortsPerScene, 1);
  assert.ok(cfg.rangeRule.tests.some((t) => /^resorts: 1 or more tracked resorts per scene/.test(t)));
  assert.ok(!cfg.rangeRule.tests.some((t) => /2 or more tracked resorts in one frame/.test(t)));
  const want = { coast: ["coast-whistler", "coast-cypress"], cascades: ["cascades-stevens", "cascades-crystal", "cascades-baker", "cascades-bachelor", "cascades-hood"] };
  for (const [rid, ids] of Object.entries(want)) {
    const rg = cfg.regions[rid];
    assert.deepEqual(rg.scenes, ids, rid);
    for (const id of ids) {
      if (id === "cascades-hood") continue;   // the one multi-resort Cascades scene: checked in its own test below
      const sc = cfg.scenes.find((s) => s.id === id);
      assert.equal(sc.chips.length, 1, id);
      assert.equal(sceneShapeProblem(sc), null, id);
      assert.ok(sc.frame_m[1] / 1000 >= 25 && sc.frame_m[1] / 1000 <= 35, `${id}: ${sc.frame_m[1]} m tall`);
    }
  }
  assert.equal(cfg.regions.coast.readoutKey, "the Coast Mountains");
  assert.equal(cfg.regions.cascades.readoutKey, "the Cascades");
  assert.equal(cfg.scenes.find((s) => s.id === "cascades-baker").dem, "copernicus");
});

test("scenes.json: Mt. Hood is one three-resort Cascades scene that passes the shape rules (dot gap, frame, safe zone) and is gated with its region", () => {
  const sc = cfg.scenes.find((s) => s.id === "cascades-hood");
  assert.deepEqual(sc.chips.map((c) => c.id).sort(), ["mt-hood-meadows", "mt-hood-skibowl", "timberline"]);
  assert.equal(sc.region, "cascades");
  assert.equal(sceneShapeProblem(sc), null);
  assert.ok(sc.frame_m[1] / 1000 <= 100 && sc.frame_m[0] < sc.frame_m[1]);
  for (const c of sc.chips) assert.ok(c.dot_css[0] >= cfg.safe_css.x[0] && c.dot_css[0] <= cfg.safe_css.x[1] && c.dot_css[1] >= cfg.safe_css.y[0] && c.dot_css[1] <= cfg.safe_css.y[1], c.id);
  assert.equal(cfg.regions.cascades.snowLevel, "unscored", "the region's switch is the launch setting");
  assert.ok(isSingleAnchor(sc) === false);
});

test("gate: every region except the Wasatch is unscored (open); reverted to pending, none of their scenes is fetched or drawn", () => {
  for (const [rid, rg] of Object.entries(cfg.regions)) {
    if (rid === "wasatch") { assert.equal(rg.snowLevel, "n/a"); continue; }
    assert.equal(rg.snowLevel, "unscored", rid);
    assert.equal(regionGate(rg), null, rid);
    assert.equal(regionGate({ ...rg, snowLevel: "pending" }).state, "off-pending", rid);
  }
  const back = structuredClone(cfg);
  for (const rg of Object.values(back.regions)) if (rg.snowLevel === "unscored") rg.snowLevel = "pending";
  assert.ok(openScenes(back).every((s) => s.region === "wasatch"));
  assert.equal(openScenes(back).length, back.scenes.filter((s) => s.region === "wasatch").length);
});
