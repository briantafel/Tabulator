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

test("without the sheet option neither Sierra scene is fetched, and only the Eastern Sierra is also in the read-out", () => {
  assert.ok(!openScenes(cfg).some((s) => cfg.regions[s.region]?.sheetOf));
  const on = openScenes(cfg, { sheet: true }).map((s) => s.id);
  assert.ok(on.includes("sierra-tahoe") && on.includes("sierra-mammoth"));
  /* 2026-12-28 (Brian): the Eastern Sierra is a read-out section too, so its sheet picture also answers to that key */
  assert.deepEqual(sheetRegions.map(([, r]) => r.readoutKey), [undefined, "the Eastern Sierra"]);
});

test("until the wide picture can be drawn, Tahoe's stands in; the Eastern Sierra has no stand-in", () => {
  const region = (sheetOf, fallback) => ({ sheetOf, fallback });
  const ready = { state: "ready", region: {} };
  const base = { tahoe: ready, t: { state: "ready", region: region("S", "tahoe") }, e: { state: "hidden", region: region("S") } };
  assert.deepEqual(sheetSources(base), { t: "tahoe" });
  assert.deepEqual(sheetSources({ ...base, t: { ...base.t, poster: {} } }), { t: "t" });
  assert.deepEqual(sheetSources({ ...base, tahoe: { state: "quiet", region: {} } }), { t: "t" });
});

/* The Rockies' pages (Brian, 2026-12-31): northern, central and southern each have their own pictures; there is no whole-range page. */
test("Rockies: each part's page covers its resorts", () => {
  const on = (key) => {
    const sheets = Object.values(cfg.regions).filter((r) => r.sheetOf === key);
    const rgs = sheets.length ? sheets : Object.values(cfg.regions).filter((r) => r.readoutKey === key);
    return rgs.flatMap((r) => r.scenes.flatMap((id) => cfg.scenes.find((s) => s.id === id).chips.map((c) => c.id))).sort();
  };
  for (const key of ["the northern Rockies", "the central Rockies", "the southern Rockies"])
    assert.deepEqual(on(key), Object.entries(RANGES).filter(([, v]) => v.sub === key).map(([id]) => id).sort(), key);
  assert.ok(!Object.values(cfg.regions).some((r) => r.sheetOf === "the Rockies"));
  assert.deepEqual(cfg.regions["rockies-north"].scenes, ["rockies-tetons", "rockies-sunvalley"], "the read-out's northern Rockies is unchanged");
});
