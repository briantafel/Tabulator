import { test } from "node:test";
import assert from "node:assert/strict";
import { markAvalanche, dangerIn, dangerLine, ratingsDown, UNKNOWN_LEVEL, UNAVAILABLE } from "../src/lib/avalanche-safety.js";
import { outlook } from "../src/lib/outlook.js";
import { bestOf } from "../src/lib/rank.js";
import { forecastRow } from "../src/lib/lookahead.js";
import { tripRegions } from "../src/lib/season.js";

const now = new Date(2026, 11, 31, 12);
const resort = (id, name, snow) => ({ id, name, days: [{ date: "2026-12-31", snow }] });
const resorts = [resort("bear-valley", "Bear Valley", 220), resort("northstar", "Northstar", 150), resort("palisades", "Palisades", 140), resort("alta", "Alta", 60)];
const ratings = { "bear-valley": { max: 5 }, palisades: { max: 5 }, alta: { max: 3 } };
const text = (r) => outlook(r, { now, namePeak: true }).map((s) => s.t).join("");

test("Extreme is marked, High is not, and an unrated neighbour takes the rating", () => {
  const m = markAvalanche(resorts, ratings);
  assert.deepEqual(m.map((r) => r.avyUnsafe ?? null), [5, 5, 5, null]);
  assert.equal(markAvalanche(resorts, { alta: { max: 4 } })[3].avyUnsafe, undefined);
  assert.equal(markAvalanche(resorts, { alta: { max: 5 } })[3].avyUnsafe, 5);
});

test("the headline and the highlighted pick never name a dangerous resort", () => {
  const m = markAvalanche(resorts, ratings);
  const said = text(m);
  assert.match(said, /Avalanche danger is extreme in /);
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

test("past the forecast: no dangerous region leads and no dangerous resort is named leader", () => {
  const m = markAvalanche([...resorts, resort("brighton", "Brighton", 30)], ratings);
  const row = forecastRow([m[0], m[3], m[4]], false);
  assert.doesNotMatch(row.segs.map((x) => x.t).join(""), /Bear Valley leads/);
  const season = { resorts: Object.fromEntries(m.map((r) => [r.id, { station: { id: r.id }, new14Cm: r.id === "alta" || r.id === "brighton" ? 1 : 500 }])) };
  const { regions } = tripRegions({ resorts: [] }, m, season);
  assert.equal(regions[0]?.name, "the Wasatch");
});

test("the warning names only the ruled-out areas, not the whole range", () => {
  const m = markAvalanche([...resorts, resort("mammoth", "Mammoth", 200)], { ...ratings, mammoth: { max: 4 } });
  const said = text(m);
  assert.match(said, /extreme in (Tahoe and the Central Sierra|the Central Sierra and Tahoe), so/);
  assert.match(said, /best bet for snow is the Eastern Sierra/);
});

const NOW_MS = Date.parse("2027-01-01T18:00:00Z");
const good = { generatedAt: "2027-01-01T14:00:00Z", avalanche: {
  alta: { source: "avalanche.org", max: 3, issued: "2027-01-01T13:00:00+00:00" },
  whistler: { source: "avalanche.ca", max: 2, issued: "2026-12-31T23:00:00+00:00" } } };

test("ratings are down when missing, old, or a whole service is empty", () => {
  assert.equal(ratingsDown(good, NOW_MS), false);
  assert.equal(ratingsDown(null, NOW_MS), true);
  assert.equal(ratingsDown({ ...good, avalanche: {} }, NOW_MS), true);
  assert.equal(ratingsDown(good, NOW_MS + 48 * 3600e3), true);
  assert.equal(ratingsDown({ ...good, avalanche: { whistler: good.avalanche.whistler } }, NOW_MS), true);
});

test("ratings down: no pick anywhere, and it says so", () => {
  const m = markAvalanche(resorts, undefined, { down: true });
  assert.equal(bestOf(m), null);
  assert.match(text(m), /Avalanche ratings unavailable\. No pick for now/);
  assert.doesNotMatch(text(m), /best bet|Bear Valley|Alta/);
  assert.equal(dangerLine(m), UNAVAILABLE);
  assert.equal(dangerIn(m, { key: "the Wasatch", text: "Alta is the top pick." }), UNAVAILABLE);
});

test("one old rating rules out only that resort; an old Extreme stays Extreme", () => {
  const old = "2026-12-20T13:00:00+00:00";
  const m = markAvalanche(resorts, { alta: { max: 2, issued: old }, palisades: { max: 5, issued: old } }, { now: NOW_MS });
  assert.equal(m[3].avyUnsafe, UNKNOWN_LEVEL);
  assert.equal(m[2].avyUnsafe, 5);
  assert.match(dangerLine([m[2], m[3]]), /extreme at Palisades\..*unavailable for Alta/);
});
