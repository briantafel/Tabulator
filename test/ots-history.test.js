/* /historical-snowfall parser. Since the 2026-12-22 page change the two history lists sit inline, deep inside the row of a
   React element; the parser read only top-level rows and every new resort "parsed to zero months". Values: June Mountain,
   probed 2026-12-27, trimmed. */
import test from "node:test";
import assert from "node:assert/strict";
import { historyToRows } from "../scripts/archive/onthesnow.js";

const e = (date, totalSnow, snowDays, baseDepth, summitDepth, maxBaseDepth, biggestSnowfall) =>
  ({ date, totalSnow, snowDays, baseDepth, summitDepth, maxBaseDepth, biggestSnowfall });
const monthly = [e("2026-11-03", 71.12, 1, null, null, 0, 71.12), e("2026-01-03", 169.44, 7, 59.79, 85.21, 243.84, 121.92)];
const annual = [e("2025-01-03", 464.82, 16, null, null, 0, 68.58), e("2026-01-03", 50.8, 4, null, null, 0, 20.32)];

const page = (props, extra = "") => {
  const tree = ["$", "div", null, { children: [["$", "main", null, { children: ["$", "$L1", null, props] }]] }];
  const stream = `5:${JSON.stringify(tree)}\n${extra}`;
  return `<script>self.__next_f.push([1,${JSON.stringify(stream)}])</script>`;
};
const ctx = { resort: { id: "june-mountain", tz: "America/Los_Angeles" }, fetchedAt: "2026-12-27T17:00:00.000Z", runId: "t" };
const pick = (rows, date, variable) => rows.filter((r) => r.valid_start.startsWith(date) && r.variable === variable).map((r) => r.value);

test("history lists deep inside a React element row are read, in cm", () => {
  const rows = historyToRows(page({ snowfallInfoMonthly: monthly, snowfallInfoAnnual: annual }), ctx);
  assert.equal(new Set(rows.map((r) => r.valid_start)).size, 3);
  assert.deepEqual(pick(rows, "2026-11", "reported_month_snow"), [71.12]);
  assert.deepEqual(pick(rows, "2025-01", "reported_month_snow"), [464.82]);
  // One entry per date, the monthly list first, as before the page change.
  assert.deepEqual(pick(rows, "2026-01", "reported_month_snow"), [169.44]);
  assert.ok(rows.every((r) => r.unit === (r.variable === "reported_month_snow_days" ? "days" : "cm")));
});

test("missing values give no row: null, and the max base 0 the page sends with no base depth", () => {
  const rows = historyToRows(page({ snowfallInfoMonthly: monthly, snowfallInfoAnnual: annual }), ctx);
  assert.deepEqual(pick(rows, "2026-11", "reported_month_base_depth"), []);
  assert.deepEqual(pick(rows, "2026-11", "reported_month_max_base_depth"), []);
  assert.deepEqual(pick(rows, "2026-01", "reported_month_max_base_depth"), [243.84]);
});

test("lists sent as references are followed; a missing one and a changed shape throw", () => {
  const refs = page({ snowfallInfoMonthly: "$a", snowfallInfoAnnual: annual }, `a:${JSON.stringify(monthly)}\n`);
  assert.deepEqual(pick(historyToRows(refs, ctx), "2026-11", "reported_month_snow"), [71.12]);
  assert.throws(() => historyToRows(page({ snowfallInfoMonthly: ["$ff"], snowfallInfoAnnual: annual }), ctx), /points at \$ff/);
  assert.throws(() => historyToRows(page({ snowfallInfoMonthly: monthly }), ctx), /page shape moved/);
  assert.throws(() => historyToRows(page({ snowfallInfoMonthly: [], snowfallInfoAnnual: [] }), ctx), /zero months/);
});
