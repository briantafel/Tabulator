import { test } from "node:test";
import assert from "node:assert/strict";
import { markAvalanche, dangerIn } from "../src/lib/avalanche-safety.js";
import { outlook } from "../src/lib/outlook.js";
import { bestOf } from "../src/lib/rank.js";

const now = new Date(2026, 11, 31, 12);
const resort = (id, name, snow) => ({ id, name, days: [{ date: "2026-12-31", snow }] });
const resorts = [resort("bear-valley", "Bear Valley", 220), resort("northstar", "Northstar", 150), resort("palisades", "Palisades", 140), resort("alta", "Alta", 60)];
const ratings = { "bear-valley": { max: 5 }, palisades: { max: 5 }, alta: { max: 3 } };
const text = (r) => outlook(r, { now, namePeak: true }).map((s) => s.t).join("");

test("High and Extreme are marked, and an unrated neighbour takes the rating", () => {
  const m = markAvalanche(resorts, ratings);
  assert.deepEqual(m.map((r) => r.avyUnsafe ?? null), [5, 5, 5, null]);
  assert.equal(markAvalanche(resorts, { alta: { max: 4 } })[3].avyUnsafe, 4);
});

test("the headline and the highlighted pick never name a dangerous resort", () => {
  const m = markAvalanche(resorts, ratings);
  const said = text(m);
  assert.match(said, /Avalanche danger is extreme in the Sierra/);
  assert.match(said, /best bet for snow is the Wasatch/);
  assert.doesNotMatch(said, /Bear Valley|Northstar|Palisades/);
  assert.equal(bestOf(m.slice(0, 3)), null);
});

test("nothing safe: no pick at all", () => {
  const said = text(markAvalanche(resorts.slice(0, 3), ratings));
  assert.match(said, /No pick for now/);
  assert.doesNotMatch(said, /best bet|strongest/);
});

test("written read-out text for a ruled-out region is replaced", () => {
  const m = markAvalanche(resorts, ratings);
  assert.match(dangerIn(m, { key: "the Central Sierra", text: "Bear Valley is the top pick." }), /extreme here/);
  assert.equal(dangerIn(m, { key: "the Wasatch", text: "Alta is the top pick." }), null);
});
