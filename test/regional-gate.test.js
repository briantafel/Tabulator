/* The snow-level gate: a range whose snow-level check has not passed is off everywhere (src/lib/regionalDraw.js regionGate,
   openScenes; useRegionalMap returns state "off-pending" for it). Flipping a range on is one line in public/regional/scenes.json. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { regionGate, openScenes, sceneShapeProblem, SNOW_LEVEL_OPEN } from "../src/lib/regionalDraw.js";

const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));

test("regionGate: passed and n/a are open; pending, failed, missing and nonsense are off with a one-line note", () => {
  assert.deepEqual(SNOW_LEVEL_OPEN, ["passed", "n/a"]);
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

test("scenes.json: Wasatch is n/a (live as before); every other range is pending until its check passes; every scene passes the shape rule", () => {
  assert.equal(cfg.regions.wasatch.snowLevel, "n/a");
  assert.equal(regionGate(cfg.regions.wasatch), null);
  for (const [rid, rg] of Object.entries(cfg.regions)) {
    assert.ok(["n/a", "passed", "pending", "failed"].includes(rg.snowLevel), `${rid}: snowLevel ${rg.snowLevel}`);
    if (rid !== "wasatch") assert.equal(rg.snowLevel, "pending", `${rid} must stay pending until the snow-level check passes (claude/plan-regional-multiregion-2026-12-06.md step 4)`);
    for (const id of rg.scenes) assert.equal(cfg.scenes.find((s) => s.id === id)?.region, rid, `${id} belongs to ${rid}`);
    assert.ok(rg.scenes.includes(rg.still), `${rid}: still is one of its scenes`);
  }
  for (const s of cfg.scenes) assert.equal(sceneShapeProblem(s), null, s.id);
  assert.deepEqual(openScenes(cfg).map((s) => s.region), cfg.scenes.filter((s) => s.region === "wasatch").map((s) => s.region));
});
