/* The Beta label is off only for the row that was scored (Brian, 2027-01-02). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { asScored, lookAhead } from "../src/lib/lookahead.js";
import { regionOf } from "../src/lib/season.js";

const NINE = ["palisades", "heavenly", "kirkwood", "sugar-bowl", "northstar", "mt-rose", "sierra-at-tahoe", "homewood", "bear-valley"];
const dates = ["2027-01-07", "2027-01-08", "2027-01-09", "2027-01-10", "2027-01-11", "2027-01-12"];
const row = (id, model = "ecmwf_ifs025", days = 6) => ({ id, projMembers: { dates: dates.slice(0, days), models: { [model]: [Array(days).fill(1), Array(days).fill(9)] } } });
const rows = (ids) => ids.map((id) => row(id));

test("the whole Sierra as scored loses the label", () => {
  assert.equal(regionOf({ id: "kirkwood" }), "the Sierra");
  assert.equal(asScored("the Sierra", rows(NINE)), true);
  const g = { name: "the Sierra", rows: NINE.map((id) => ({ r: { id } })) };
  const proj = (extra) => ({ resorts: Object.fromEntries(NINE.map((id) => [id, { days: dates.map((date) => ({ date })), ...extra }])) });
  const odds = (projections) => lookAhead(g, { resorts: rows(NINE), season: {}, metric: true, projections }).find((x) => /ensemble runs/.test(x.segs.map((s) => s.t).join("")));
  assert.equal(odds(proj({ membersSlr: {} })).beta, false);
  assert.equal(odds(proj({})).beta, true, "the 7:1 fallback was never scored");
});

test("anything not scored keeps it", () => {
  assert.equal(asScored("the Rockies", rows(NINE)), false);
  assert.equal(asScored("the Sierra", rows(NINE.slice(1))), false, "a trip-narrowed or incomplete set");
  assert.equal(asScored("the Sierra", rows([...NINE, "mammoth"])), false, "a resort added");
  assert.equal(asScored("the Sierra", [...rows(NINE.slice(1)), row("palisades", "gefs")]), false, "another model");
  assert.equal(asScored("the Sierra", NINE.map((id) => row(id, "ecmwf_ifs025", 5))), false, "another window");
  const late = row("kirkwood"); late.projMembers.dates = [...dates.slice(1), "2027-01-13"];
  assert.equal(asScored("the Sierra", [...rows(NINE.filter((id) => id !== "kirkwood")), late]), false, "one resort on other dates");
});
