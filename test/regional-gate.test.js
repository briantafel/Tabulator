/* The snow-level gate: a range whose snow-level check has not passed is off everywhere (src/lib/regionalDraw.js regionGate,
   openScenes; useRegionalMap returns state "off-pending" for it). Flipping a range on is one line in public/regional/scenes.json. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { regionGate, openScenes, sceneShapeProblem, SNOW_LEVEL_OPEN, isPreviewRegion, PREVIEW_CAPTION } from "../src/lib/regionalDraw.js";

const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));

test("regionGate: passed and n/a are open; pending, failed, missing and nonsense are off with a one-line note", () => {
  assert.deepEqual(SNOW_LEVEL_OPEN, ["passed", "n/a", "unscored"]);
  assert.equal(regionGate({ title: "X", snowLevel: "passed" }), null);
  assert.equal(regionGate({ title: "X", snowLevel: "n/a" }), null);
  for (const v of ["pending", "failed", undefined, null, "", "PASSED", true]) {
    const g = regionGate({ title: "Tahoe", snowLevel: v });
    assert.equal(g.state, "off-pending", String(v));
    assert.match(g.note, /^Tahoe: map off, /);
    assert.ok(!g.note.includes("\n"));
  }
  assert.match(regionGate({ title: "T", snowLevel: "pending" }).note, /has not passed yet/);
  assert.match(regionGate({ title: "T", snowLevel: "failed" }).note, /check failed/);
  assert.equal(regionGate(undefined).state, "off-pending");
});

test("openScenes: a pending region's scenes are never fetched or drawn; flipping the line opens them", () => {
  const c = {
    regions: { a: { title: "A", snowLevel: "n/a", scenes: ["a1"] }, b: { title: "B", snowLevel: "pending", scenes: ["b1", "b2"] } },
    scenes: [{ id: "a1", region: "a" }, { id: "b1", region: "b" }, { id: "b2" }],     // b2 has no region field: found through the region's list
  };
  assert.deepEqual(openScenes(c).map((s) => s.id), ["a1"]);
  c.regions.b.snowLevel = "passed";
  assert.deepEqual(openScenes(c).map((s) => s.id), ["a1", "b1", "b2"]);
  c.regions.b.snowLevel = "failed";
  assert.deepEqual(openScenes(c).map((s) => s.id), ["a1"]);
  assert.deepEqual(openScenes({}), []);
});

test("scenes.json: Wasatch is n/a (live as before); every other range is unscored (open, labelled not yet checked); every scene passes the shape rule", () => {
  assert.equal(cfg.regions.wasatch.snowLevel, "n/a");
  assert.equal(regionGate(cfg.regions.wasatch), null);
  for (const [rid, rg] of Object.entries(cfg.regions)) {
    assert.ok(["n/a", "passed", "unscored", "pending", "failed"].includes(rg.snowLevel), `${rid}: snowLevel ${rg.snowLevel}`);
    if (rid !== "wasatch") assert.equal(rg.snowLevel, "unscored", `${rid}: launched as "unscored" (2026-12-21); revert to "pending" to restore preview-only`);
    for (const id of rg.scenes) assert.ok(rg.sheetOf && !rg.fallback ? cfg.scenes.some((s) => s.id === id) : cfg.scenes.find((s) => s.id === id)?.region === (rg.fallback ?? rid), `${id} belongs to ${rid}`);
    assert.ok(rg.scenes.includes(rg.still), `${rid}: still is one of its scenes`);
  }
  for (const s of cfg.scenes) assert.equal(sceneShapeProblem(s), null, s.id);
  assert.deepEqual(openScenes(cfg, { sheet: true }).map((s) => s.id), cfg.scenes.map((s) => s.id), "every scene is open for everyone");
});

/* The preview switch (radar.regionalPreview, 2026-12-21): on one phone, "pending" opens; nothing else changes. */
test("preview: only pending opens; failed, missing and nonsense stay off; preview off is exactly today's gate", () => {
  assert.equal(PREVIEW_CAPTION, "Preview, not scored: rain/snow line unverified");
  assert.equal(regionGate({ title: "T", snowLevel: "pending" }, { preview: true }), null);
  for (const v of ["failed", undefined, null, "", "PASSED", true]) {
    assert.equal(regionGate({ title: "T", snowLevel: v }, { preview: true }).state, "off-pending", String(v));
    assert.deepEqual(regionGate({ title: "T", snowLevel: v }, { preview: true }), regionGate({ title: "T", snowLevel: v }), String(v));
  }
  for (const v of ["pending", "failed", "passed", "n/a", undefined])
    assert.deepEqual(regionGate({ title: "T", snowLevel: v }, { preview: false }), regionGate({ title: "T", snowLevel: v }), String(v));
  assert.equal(isPreviewRegion({ snowLevel: "pending" }, true), true);
  assert.equal(isPreviewRegion({ snowLevel: "pending" }, false), false);
  assert.equal(isPreviewRegion({ snowLevel: "n/a" }, true), false, "Wasatch is never marked preview");
  assert.equal(isPreviewRegion({ snowLevel: "passed" }, true), false);
});

test("preview on the real scenes.json with the ranges reverted to pending: preview off fetches the Wasatch only, as before", () => {
  const cfg = structuredClone(JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8")));
  const RANGED = Object.keys(cfg.regions).filter((r) => !["wasatch", "sierra-tahoe", "sierra-east"].includes(r));
  for (const r of RANGED) cfg.regions[r].snowLevel = "pending";
  assert.deepEqual(openScenes(cfg, { preview: false }), openScenes(cfg));
  assert.deepEqual([...new Set(openScenes(cfg).map((s) => s.region))], ["wasatch"]);
  assert.deepEqual(openScenes(cfg, { preview: true, sheet: true }).map((s) => s.id), cfg.scenes.map((s) => s.id));
  assert.deepEqual(Object.keys(cfg.regions).filter((r) => isPreviewRegion(cfg.regions[r], true)), RANGED);
  const c = structuredClone(cfg);
  c.regions.cascades.snowLevel = "failed";
  assert.ok(!openScenes(c, { preview: true }).some((s) => s.region === "cascades"), "a failed range never opens, preview or not");
});
