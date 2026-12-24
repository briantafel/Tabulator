/* The two pictures on "the Sierra" range sheet (radar.sierraSheetMaps, 2026-12-24). */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openScenes, sheetSources } from "../src/lib/regionalDraw.js";
import { RANGES } from "../src/lib/outlook.js";

const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));
const sheetRegions = Object.entries(cfg.regions).filter(([, r]) => r.sheetOf === "the Sierra");

test("every Sierra resort is in one of the sheet's two pictures", () => {
  assert.deepEqual(sheetRegions.map(([id]) => id), ["sierra-tahoe", "sierra-east"]);
  const shown = sheetRegions.flatMap(([, r]) => cfg.scenes.find((s) => s.id === (r.wideStill ?? r.still)).chips.map((c) => c.id));
  const sierra = Object.keys(RANGES).filter((id) => RANGES[id].range === "the Sierra");
  assert.deepEqual([...shown].sort(), sierra.sort());
});

test("without the sheet option neither Sierra scene is fetched, and no sheet region is in the read-out", () => {
  assert.ok(!openScenes(cfg).some((s) => s.id.startsWith("sierra-")));
  const on = openScenes(cfg, { sheet: true }).map((s) => s.id);
  assert.ok(on.includes("sierra-tahoe") && on.includes("sierra-mammoth"));
  for (const [rid, r] of sheetRegions) assert.equal(r.readoutKey, undefined, rid);
});

test("until the wide picture can be drawn, Tahoe's stands in; the Eastern Sierra has no stand-in", () => {
  const region = (sheetOf, fallback) => ({ sheetOf, fallback });
  const ready = { state: "ready", region: {} };
  const base = { tahoe: ready, t: { state: "ready", region: region("S", "tahoe") }, e: { state: "hidden", region: region("S") } };
  assert.deepEqual(sheetSources(base), { t: "tahoe" });
  assert.deepEqual(sheetSources({ ...base, t: { ...base.t, poster: {} } }), { t: "t" });
  assert.deepEqual(sheetSources({ ...base, tahoe: { state: "quiet", region: {} } }), { t: "t" });
});
