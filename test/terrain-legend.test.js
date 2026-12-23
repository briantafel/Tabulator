import test from "node:test";
import assert from "node:assert/strict";
import { legendEdges } from "../src/lib/terrainLegend.js";
import { RAMP, SHADES, rampColor } from "../src/lib/terrainLive.js";

test("five steps, one colour each, both ends included", () => {
  assert.equal(SHADES, 5);
  assert.deepEqual(Array.from({ length: SHADES }, (_, i) => rampColor(i / (SHADES - 1))), RAMP);
});

test("edge numbers: decimals while steps are small, whole when wide, none when they would repeat", () => {
  assert.deepEqual(legendEdges([2.7, 4.0], false), ["2.7\u2033", "3.0", "3.2", "3.5", "3.7", "4.0\u2033"]);
  assert.deepEqual(legendEdges([4, 24], false), ["4\u2033", "8", "12", "16", "20", "24\u2033"]);
  assert.equal(legendEdges([3, 3], false), null);
  assert.equal(legendEdges([3.0, 3.1], false), null);
});
