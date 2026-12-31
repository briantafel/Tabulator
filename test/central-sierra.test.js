/* Bear Valley and June Mountain (2026-12-23). "the Central Sierra" is a one-resort group: the headline, the place
   sheet and the read-out must cope with it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { outlook, membersOf, titleOf, RANGES } from "../src/lib/outlook.js";
import { readoutFacts, templateReadout, validateReadout } from "../src/lib/readout.js";
import resortData from "../src/data/resorts.json" with { type: "json" };

const NOW = new Date("2026-11-01T12:00:00");
const days = (cm) => cm.map((snow, i) => ({ date: `2026-11-0${i + 1}`, snow }));
const feed = (snowById) => resortData.resorts.filter((r) => !r.archiveOnly).map((r) => ({
  id: r.id, name: r.name, days: days(snowById[r.id] ?? [0, 0, 0, 0, 0, 0]),
}));
const text = (segs) => segs.map((s) => s.t).join("");

test("Bear Valley alone can be the best bet, named once, with its own sheet", () => {
  const segs = outlook(feed({ "bear-valley": [0, 30, 20, 0, 0, 0], kirkwood: [0, 10, 5, 0, 0, 0] }), { now: NOW, namePeak: true });
  assert.match(text(segs), /best bet for snow is the Central Sierra\. Bear Valley is the strongest move with up to 20" falling over/);
  const link = segs.find((s) => s.t === "Central Sierra").link;
  assert.equal(link.kind, "sub");
  assert.equal(titleOf(link), "Central Sierra");
  assert.deepEqual(membersOf(link), ["bear-valley", "kirkwood"]);   // Kirkwood is on the map, so it is listed (Brian, 2026-12-31)
});

test("June Mountain sits with Mammoth in the Eastern Sierra; neither new resort is Tahoe", () => {
  assert.deepEqual(membersOf({ kind: "sub", key: "the Eastern Sierra" }).sort(), ["june-mountain", "mammoth"]);
  assert.equal(RANGES["june-mountain"].sub, "the Eastern Sierra");
  assert.ok(!membersOf({ kind: "sub", key: "Tahoe" }).some((id) => id === "bear-valley" || id === "june-mountain"));
});

test("the template read-out passes its check for the one-resort group and for June Mountain", () => {
  const facts = readoutFacts({ resorts: feed({ "bear-valley": [0, 30, 20, 0, 0, 0], "june-mountain": [0, 25, 20, 0, 0, 0] }), now: NOW });
  assert.deepEqual(facts.regions.map((g) => g.key).sort(), ["the Central Sierra", "the Eastern Sierra"]);
  const t = templateReadout(facts);
  assert.deepEqual(validateReadout(t, facts), []);
  assert.match(t.regions.find((r) => r.key === "the Central Sierra").text, /^Bear Valley is forecast for about 20"/);
});

test('a forecaster\'s "central Sierra" is not an off-limits place in a Tahoe read-out, but Bear Valley still is', () => {
  const facts = readoutFacts({ resorts: feed({ kirkwood: [0, 30, 20, 0, 0, 0] }), now: NOW });
  assert.ok(!facts.offLimits.includes("Central Sierra"));
  assert.ok(facts.offLimits.includes("Bear Valley"));
});

test('with no Sierra region at all, "central Sierra" is still caught, by "Sierra"', () => {
  const facts = readoutFacts({ resorts: feed({ alta: [0, 30, 20, 0, 0, 0] }), now: NOW });
  assert.ok(facts.offLimits.includes("Sierra"));
});
