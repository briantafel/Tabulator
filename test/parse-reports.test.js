/* OnTheSnow pages as they arrive since 2026-12-22: the wanted object sits deep inside a React element's row, and long strings are
 * separate length-prefixed TEXT rows. The pages here are made up; the shape was read from live pages by a probe run. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReportsPage } from "../scripts/parse-reports.js";
import { skireportToRows } from "../scripts/archive/onthesnow.js";

/* The stream is cut into two pushes mid-row, as the real pages do. */
const page = (stream) => {
  const cut = Math.floor(stream.length / 2);
  return `<html>${[stream.slice(0, cut), stream.slice(cut)].map((c) => `<script>self.__next_f.push([1,${JSON.stringify(c)}])</script>`).join("")}</html>`;
};
const textRow = (id, text) => `${id}:T${Buffer.byteLength(text).toString(16)},${text}`;
const nested = (props) => `5:${JSON.stringify(["$", "div", null, { children: [["$", "main", null, { children: ["$", "$L9", null, props] }]] }])}\n`;
const report = (uuid, body, extra = {}) => ({ uuid, date: `2026-12-0${uuid}T10:00:00+00:00`, body, name: null, image: null, ...extra });
const reviews = (list, rows = "") => page(`${rows}${nested({ resort: "$19", resortReports: { pagination: { count: 29 }, reportsList: list } })}`);

test("reportsList is found inside a React element's row", () => {
  const { total, reports } = parseReportsPage(reviews([report(1, "Soft snow")]), { resortId: "x" });
  assert.equal(total, 29);
  assert.deepEqual(reports.map((r) => [r.id, r.at, r.text]), [["ots-1", "2026-12-01T10:00:00.000Z", "Soft snow"]]);
});

test("a long body in its own TEXT row is the text, never the pointer to it", () => {
  const long = "Deep — and light.\nSecond line: more. ".repeat(40).trim();
  const dollars = "$31 is what the lot costs";
  const rows = textRow("31", long) + textRow("32", dollars);   // no newline after a TEXT row: the next row is glued on
  const { reports } = parseReportsPage(reviews([report(2, "$31", { translated: "$31" }), report(1, "$32")], rows), { resortId: "x" });
  assert.deepEqual(reports.map((r) => r.text), [long, dollars]);
});

test("a pointer to something the page does not hold fails the resort", () => {
  assert.throws(() => parseReportsPage(reviews([report(1, "$3f")]), { resortId: "x" }), /report body points at \$3f/);
});

test("a path reference into another element is followed; an escaped dollar stays text", () => {
  const rows = `7:${JSON.stringify(["$", "p", null, { note: "Windy up top" }])}\n`;
  const { reports } = parseReportsPage(reviews([report(2, "$7:props:note"), report(1, "$$5 parking")], rows), { resortId: "x" });
  assert.deepEqual(reports.map((r) => r.text), ["Windy up top", "$5 parking"]);
});

test("a page with no reportsList anywhere is still loud; an empty list is not an error", () => {
  assert.throws(() => parseReportsPage(page(nested({ resort: "x" })), { resortId: "x" }), /no resortReports\.reportsList/);
  assert.deepEqual(parseReportsPage(reviews([]), { resortId: "x" }).reports, []);
});

test("a TEXT row cut short is an error, not a shorter report", () => {
  assert.throws(() => parseReportsPage(page("31:Tff,too short"), { resortId: "x" }), /cut short/);
});

const where = { resort: { id: "x", tz: "America/Denver" }, fetchedAt: "2026-12-23T12:00:00.000Z", runId: "t" };

test("the snow report is found nested too, and a missing depth makes no row", () => {
  const html = page(nested({ data: { recentLastModified: "2026-12-23T02:00:00+00:00", snow: { last24: 0 }, depths: { base: null, middle: 150 },
    recent: [{ date: "2026-12-21", snow: 20.32 }, { date: "2026-12-22", snow: null }] } }));
  const rows = skireportToRows(html, where);
  assert.deepEqual(rows.map((r) => [r.variable, r.value]), [["reported_daily_snow", 20.32], ["reported_last24", 0]]);
});

test("a snow report pointing at something missing is loud", () => {
  const html = page(nested({ data: { snow: {}, depths: {}, recent: "$3f" } }));
  assert.throws(() => skireportToRows(html, where), /points at \$3f/);
});
