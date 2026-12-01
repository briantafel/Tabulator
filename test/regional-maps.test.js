import test from "node:test";
import assert from "node:assert/strict";
import { pickRegionalMaps, MAP_MIN_TOP_IN, MAP_KEEP_TOP_IN, MAP_MAX_PER_SCREEN, MAP_FLOOR_IN } from "../src/lib/regionalMaps.js";

const R = (key, topIn, extra = {}) => ({ key, topIn, ...extra });

test("constants are the brief's 12 / 9 / 4 (judgment calls, not evidence)", () => {
  assert.equal(MAP_MIN_TOP_IN, 12);
  assert.equal(MAP_KEEP_TOP_IN, 9);
  assert.equal(MAP_MAX_PER_SCREEN, 4);
  assert.ok(MAP_KEEP_TOP_IN < MAP_MIN_TOP_IN);
  assert.ok(MAP_FLOOR_IN <= MAP_KEEP_TOP_IN);
});

test("enters at 12 in, not at 11.9", () => {
  assert.deepEqual(pickRegionalMaps([R("a", 12), R("b", 11.9)]).keys, ["a"]);
});

test("the best bet qualifies under 12 in", () => {
  const { keys } = pickRegionalMaps([R("a", 5, { bestBet: true }), R("b", 4)]);
  assert.deepEqual(keys, ["a"]);
});

test("floor: even the best bet gets no map under the colour scale's first step", () => {
  const out = pickRegionalMaps([R("a", 1.5, { bestBet: true })]);
  assert.deepEqual(out.keys, []);
  assert.match(out.dropped[0].reason, /floor/);
});

test("hysteresis: shown stays between 9 and 12, goes under 9", () => {
  assert.deepEqual(pickRegionalMaps([R("a", 10)], ["a"]).keys, ["a"]);
  assert.deepEqual(pickRegionalMaps([R("a", 10)], []).keys, []);
  assert.deepEqual(pickRegionalMaps([R("a", 9)], ["a"]).keys, ["a"]);
  const out = pickRegionalMaps([R("a", 8.9)], ["a"]);
  assert.deepEqual(out.keys, []);
  assert.match(out.dropped[0].reason, /keep line/);
});

test("at most 4 maps, ranked by top total", () => {
  const rs = [R("a", 14), R("b", 30), R("c", 20), R("d", 13), R("e", 25), R("f", 40)];
  const out = pickRegionalMaps(rs);
  assert.deepEqual(out.keys, ["f", "b", "e", "c"]);
  assert.deepEqual(out.dropped.map((d) => d.key).sort(), ["a", "d"]);
  assert.match(out.dropped[0].reason, /cap/);
});

test("a shown region bumped by the cap is dropped, not kept past it", () => {
  const rs = [R("a", 40), R("b", 30), R("c", 20), R("d", 15), R("e", 10)];
  assert.deepEqual(pickRegionalMaps(rs, ["e"]).keys, ["a", "b", "c", "d"]);
});

test("regions we cannot map never appear, whatever their total", () => {
  const out = pickRegionalMaps([R("a", 50, { mappable: false }), R("b", 13)]);
  assert.deepEqual(out.keys, ["b"]);
  assert.match(out.dropped[0].reason, /not mappable/);
});

test("ties: best bet first, then read-out order", () => {
  assert.deepEqual(pickRegionalMaps([R("a", 20), R("b", 20, { bestBet: true }), R("c", 20)]).keys, ["b", "a", "c"]);
});

test("missing or invalid totals throw (missing is not zero)", () => {
  assert.throws(() => pickRegionalMaps([R("a", undefined)]), /no usable topIn/);
  assert.throws(() => pickRegionalMaps([R("a", NaN)]), /no usable topIn/);
  assert.throws(() => pickRegionalMaps([{ topIn: 5 }]), /no key/);
  assert.throws(() => pickRegionalMaps(null), /array/);
});

test("options override the constants", () => {
  assert.deepEqual(pickRegionalMaps([R("a", 6)], [], { minTopIn: 6 }).keys, ["a"]);
  assert.deepEqual(pickRegionalMaps([R("a", 30), R("b", 20)], [], { maxMaps: 1 }).keys, ["a"]);
});
