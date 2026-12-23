import test from "node:test";
import assert from "node:assert/strict";
import { legendEdges } from "../src/lib/terrainLegend.js";
import { RAMP, SHADES, rampColor } from "../src/lib/terrainLive.js";

test("five steps, one colour each, both ends included", () => {
  assert.equal(SHADES, 5);
  assert.deepEqual(Array.from({ length: SHADES }, (_, i) => rampColor(i / (SHADES - 1))), RAMP);
});

test("edge numbers: decimals while steps are small, whole when wide, none when they would repeat", () => {
  assert.deepEqual(legendEdges([2.7, 4.0], false), ['2.7"', "3.0", "3.2", "3.5", "3.7", '4.0"']);
  assert.deepEqual(legendEdges([4.5, 18.1], false), ['4.5"', "7", "10", "13", "15", '18"']);
  for (const [range, metric] of [[[6.6, 6.9], true], [[9.6, 10.4], false], [[2.7, 4.0], true], [[4.5, 18.1], false]]) {
    const n = legendEdges(range, metric).map((e) => parseFloat(e));
    assert.ok(n.every((v, i) => !i || v > n[i - 1]), `${range} ${metric}: ${n}`);
  }
  assert.equal(legendEdges([3, 3], false), null);
  assert.equal(legendEdges([3.0, 3.1], false), null);
});
