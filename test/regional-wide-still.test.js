/* The all-mountain still (radar.regionalWideStill, 2026-12-23): when it is used, when the range's own still comes back, and that
   fullscreen never gets it. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openScenes, pickWideStill, sceneShapeProblem } from "../src/lib/regionalDraw.js";

const src = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const cfg = JSON.parse(src("../public/regional/scenes.json"));
const rg = { wideStill: "t-all" };
const win = { dates: ["2026-12-23", "2026-12-24"] };
const still = { cfg: { id: "t-n" }, win };
const wide = { cfg: { id: "t-all", tab: "All Tahoe" }, win };

test("the wide scene is the picture only when it passed every check and covers the same days", () => {
  assert.equal(pickWideStill(rg, [still, wide], still).scene, wide);
  assert.equal(pickWideStill({}, [still, wide], still), null, "a range without one is as before");
  assert.match(pickWideStill(rg, [still], still).problem, /not in the scene list/);
  assert.match(pickWideStill(rg, [still, { cfg: wide.cfg, problem: "mt-rose: no sheet" }], still).problem, /mt-rose: no sheet/);
  assert.match(pickWideStill(rg, [still, wide], still, { "t-all": "scales outside 0.5-2" }).problem, /scales/);
  assert.match(pickWideStill(rg, [still, { cfg: wide.cfg, win: { dates: ["2026-12-23"] } }], still).problem, /its days/);
});

test("switch off: the still-only scene is not even fetched", () => {
  const c = { regions: { t: { snowLevel: "unscored", scenes: ["t-n"], wideStill: "t-all" } }, scenes: [{ id: "t-n", region: "t" }, { id: "t-all", region: "t", stillOnly: true }] };
  assert.deepEqual(openScenes(c, { wide: false }).map((s) => s.id), ["t-n"]);
  assert.deepEqual(openScenes(c, { wide: true }).map((s) => s.id), ["t-n", "t-all"]);
  assert.match(src("../src/lib/useRegionalMap.js"), /openScenes\(c, \{ preview, wide, sheet \}\)/);
});

/* Holds before the relief exists (no wideStill yet) and after the workflow merges it. */
test("scenes.json: a wide still is square, holds every resort of its range, and is never a fullscreen tab", () => {
  for (const [rid, r] of Object.entries(cfg.regions)) {
    if (!r.wideStill) continue;
    const s = cfg.scenes.find((x) => x.id === r.wideStill);
    assert.ok(s, `${rid}: ${r.wideStill} exists`);
    assert.ok(s.stillOnly && s.region === rid && !r.scenes.includes(s.id) && r.still !== s.id, rid);
    assert.deepEqual(s.css, [402, 402]);
    assert.equal(s.frame_m[0], s.frame_m[1]);
    assert.equal(sceneShapeProblem(s), null);
    const all = r.scenes.flatMap((id) => cfg.scenes.find((x) => x.id === id).chips.map((c) => c.id));
    if (r.sheetOf) for (const id of all) assert.ok(s.chips.some((c) => c.id === id), `${id} is in the sheet's picture`);
    /* The Northeast cannot fit one 100 km square (Quebec to Ontario): its picture is the snowiest area, northern Vermont, and need not
       hold every tab's resort (Brian, 2026-12-28: the region's snowiest area). */
    else if (rid === "northeast") assert.ok(s.chips.length >= 2, "an area, not one resort");
    else assert.deepEqual(s.chips.map((c) => c.id).sort(), all.sort(), "every resort of the tabs is in the picture");
    const m = s.marginCss ?? 32;
    for (const c of s.chips) for (const v of c.dot_css) assert.ok(v >= m && v <= 402 - m, `${c.id} is comfortably inside`);
  }
  for (const s of cfg.scenes.filter((x) => x.stillOnly)) assert.equal(cfg.regions[s.region].wideStill, s.id);
});
