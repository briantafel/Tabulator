/* Carried (stale) OnTheSnow reports in Shaping up, switch season.staleReports (default off).
   Rules under test: OFF = exactly the pre-carry behaviour (a stale report is a dash everywhere); ON = a stale report is shown, marked
   "older", and is NEVER part of a ranking, a regional median/count, or a big-day figure. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reported, rankResorts, regionTable, tripRegions, regionParagraph } from "../src/lib/season.js";
import { FLAGS, parseFlags, resolveFlags } from "../src/lib/flags.js";

const H = 3600e3;
const NOW = Date.parse("2026-12-21T12:00:00Z");
const R = (id, name) => ({ id, name, region: "Utah" });
const resorts = [R("alta", "Alta"), R("snowbird", "Snowbird"), R("brighton", "Brighton"), R("solitude", "Solitude")];
const days = (cm, bigDate) => ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"].map((d) => [d, d === bigDate ? cm : 0]);
const fresh = (cm, big) => ({ last7Cm: cm, days: days(cm, big) });
const old = (cm, big, hoursAgo) => ({ ...fresh(cm, big), stale: true, asOf: new Date(NOW - hoursAgo * H).toISOString() });
let stationN = 0;
const S = (reportedObj) => ({ new7Cm: 10, new14Cm: 10, swePctMedian: 100, pctReliable: true, depthCm: 100, asOf: "2026-12-21", station: { id: `st${stationN++}`, name: "X" }, reported: reportedObj });
/* alta + brighton fresh; snowbird carried (would be #1 and own the big day if it counted); solitude carried 60 h ago (hidden) */
const season = { resorts: {
  alta: S(fresh(30, "2026-12-19")), brighton: S(fresh(20, null)),
  snowbird: S(old(90, "2026-12-20", 20)), solitude: S(old(70, "2026-12-20", 60)),
} };
const rows = (ids) => ids.map((id) => ({ r: resorts.find((x) => x.id === id), s: season.resorts[id] }));
const text = (g, metric = true) => regionParagraph(g, metric).map((x) => x.t).join("");

test("reported(): OFF = a stale report is null (pre-carry); ON = marked stale under 48 h, null after; fresh identical either way", () => {
  assert.equal(reported(season.resorts.snowbird, NOW), null);
  assert.equal(reported(season.resorts.snowbird, NOW, { stale: false }), null);
  const on = reported(season.resorts.snowbird, NOW, { stale: true });
  assert.deepEqual([on.stale, on.last7Cm, on.lastBigDay, on.daysSinceBig], [true, 90, null, null]);
  assert.equal(on.asOf, new Date(NOW - 20 * H).toISOString());
  assert.equal(reported(season.resorts.solitude, NOW, { stale: true }), null, "60 h old: hidden even with the switch on");
  assert.deepEqual(reported(season.resorts.alta, NOW, { stale: true }), reported(season.resorts.alta, NOW));
});

test("ranking: a stale number never decides a rank, with the switch on or off (it sorts with the missing ones)", () => {
  for (const stale of [false, true]) {
    const t = regionTable(resorts, season, { stale, now: NOW }).find((g) => g.name === "the Wasatch");
    assert.deepEqual(t.rows.slice(0, 2).map((x) => x.r.id), ["alta", "brighton"], `stale=${stale}`);
    assert.ok(["snowbird", "solitude"].every((id) => t.rows.slice(2).some((x) => x.r.id === id)), `stale=${stale}: carried resorts after the fresh ones`);
  }
  assert.deepEqual(rankResorts(rows(["snowbird", "alta", "brighton"]), NOW).map((x) => x.r.id), ["alta", "brighton", "snowbird"]);
});

test("regional figures (median, count, big day, through) come from fresh reports only; the switch only adds the count of older ones", () => {
  const off = regionTable(resorts, season, { stale: false, now: NOW })[0];
  const on = regionTable(resorts, season, { stale: true, now: NOW })[0];
  for (const g of [off, on]) {
    assert.equal(g.rep7Cm, 25, "median of the two fresh reports (30, 20), not of 90/30/20");
    assert.equal(g.repCount, 2);
    assert.equal(g.repBigDay, "2026-12-19", "the stale 12-20 big day is not counted");
    assert.equal(g.repThrough, "2026-12-21");
  }
  assert.equal(off.repStale, 0);
  assert.equal(on.repStale, 1, "snowbird (20 h old); solitude (60 h) is hidden, so not counted");
  assert.deepEqual(tripRegions({ resorts: [] }, resorts, season, { stale: true, now: NOW }).regions[0].repStale, 1);
});

test("paragraph: OFF is word for word the pre-carry sentence; ON says how many are fresh and that older ones were left out", () => {
  const off = text(regionTable(resorts, season, { stale: false, now: NOW })[0]);
  const on = text(regionTable(resorts, season, { stale: true, now: NOW })[0]);
  assert.match(off, /Resorts here reported about 25cm of new snow over the last seven days \(the middle of 2 reports\)\./);
  assert.doesNotMatch(off, /fresh|older/);
  assert.match(on, /Resorts here reported about 25cm of new snow over the last seven days \(the middle of 2 reports; 2 of 3 fresh, 1 older left out\)\./);
  assert.match(on, /last big day reported \(15 cm or more\) was Dec 19/);
  // identical sentences once the parenthesis is removed
  assert.equal(on.replace("; 2 of 3 fresh, 1 older left out", ""), off);
});

test("paragraph: only older reports -> no figure, and it says so (switch on); the switch off drops the clause as before", () => {
  const only = { resorts: { alta: S(old(30, "2026-12-19", 10)), brighton: S(old(20, null, 10)) } };
  const g = (stale) => regionTable(resorts, only, { stale, now: NOW })[0];
  assert.equal(g(true).rep7Cm, null); assert.equal(g(true).repCount, 0); assert.equal(g(true).repStale, 2);
  assert.match(text(g(true)), /The resort reports here \(2\) are older than the last update, so none is counted\./);
  assert.doesNotMatch(text(g(false)), /reported|older/);
  // no big-day sentence claims "no resort reported" when older reports exist
  const one = { resorts: { alta: S(fresh(30, null)), brighton: S(old(20, "2026-12-20", 10)) } };
  assert.match(text(regionTable(resorts, one, { stale: true, now: NOW })[0]), /One resort here reported .*\(1 of 2 fresh, 1 older left out\)\. No fresh report here shows a 15 cm day this week\./);
  assert.match(text(regionTable(resorts, one, { stale: false, now: NOW })[0]), /The resort reported .* No resort here reported a 15 cm day this week\./);
});

test("the switch: season.staleReports is a Settings row, a child of Shaping up, off unless flags.json (or this phone) turns it on; public/flags.json ships it as preview", async () => {
  const f = FLAGS.find((x) => x.key === "season.staleReports");
  assert.deepEqual([f.kind, f.parent, f.storage], ["row", "season.shapingUp", "staleReports"]);
  const file = JSON.parse((await import("node:fs")).readFileSync(new URL("../public/flags.json", import.meta.url), "utf8"));
  assert.equal(file["season.staleReports"], "preview");
  const modes = parseFlags(file);
  assert.equal(resolveFlags(modes, {})["season.staleReports"], false, "default off for every phone");
  assert.equal(resolveFlags(modes, { "season.staleReports": true })["season.staleReports"], true, "this phone can turn it on");
  assert.equal(resolveFlags({ ...modes, "season.staleReports": "off" }, { "season.staleReports": true })["season.staleReports"], false, "site-wide off beats a phone");
  assert.equal(resolveFlags(modes, { "season.shapingUp": false, "season.staleReports": true })["season.staleReports"], false, "off with Shaping up");
});

/* ---- the real component, rendered headless ---- */
async function loadShapingUp() {
  const dir = mkdtempSync(join(tmpdir(), "su-render-"));
  const entry = join(dir, "entry.jsx");
  const root = fileURLToPath(new URL("..", import.meta.url));
  writeFileSync(entry, `import React from "react"; import { renderToStaticMarkup } from "react-dom/server";
import ShapingUp from ${JSON.stringify(root + "src/components/ShapingUp.jsx")};
export const render = (props) => renderToStaticMarkup(React.createElement(ShapingUp, props));`);
  const out = join(dir, "out.cjs");
  await build({ entryPoints: [entry], outfile: out, bundle: true, platform: "node", format: "cjs", jsx: "automatic", loader: { ".js": "jsx" }, logLevel: "silent", absWorkingDir: root, nodePaths: [join(root, "node_modules")] });
  return createRequire(import.meta.url)(out).render;
}
const flat = (html) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");

test("RENDER (real ShapingUp): flag OFF shows dashes for carried resorts; flag ON shows them marked 'older' in the table and card, never in the big-day cells", async () => {
  const render = await loadShapingUp();
  const catalog = [...resorts, { id: "x1", name: "X1", region: "Utah" }];
  const props = { trip: { resorts: [] }, season, resorts: catalog, metric: true, now: NOW };
  const off = flat(render({ ...props, staleReports: false }));
  const on = flat(render({ ...props, staleReports: true }));
  console.log("  [render OFF]", off.split("|").filter(Boolean).slice(0, 80).join(" | "));
  console.log("  [render ON ]", on.split("|").filter(Boolean).slice(0, 80).join(" | "));
  assert.doesNotMatch(off, /older/);
  assert.doesNotMatch(off, /90\s?cm|70\s?cm/, "carried values (90cm, 70cm) are not shown with the switch off");
  assert.match(off, /30cm/, "the pattern can match: the fresh 30cm report is shown in the same render");
  assert.match(on, /Snowbird\|100%\|90cm \(older, 20 h old\)\|—\|/, "table row: value + older marker + date");
  assert.doesNotMatch(on, /70\s?cm/, "60 h old (70cm): hidden even when on");
  assert.match(on, /90cm/, "the pattern can match: the 20 h old 90cm is shown when on");
  assert.match(on, /Resorts here reported about \|25cm\| of new snow[^|]*2 of 3 fresh, 1 older left out/);
  assert.match(on, /&quot;Older&quot; is a resort report we could not refresh/);
  // the card of the carried resort (top three by station): marked, with a dash for "since a big day"
  assert.match(on, /Snowbird\|100% of normal\|Base \/ top\|—\|Last 7 d, reported \(older, 20 h old\)\|90cm\|Since a big day\|—\|/);
  assert.match(off, /Snowbird\|100% of normal\|Base \/ top\|—\|Last 7 d, reported\|—\|Since a big day\|—\|/, "switch off: the old dash");
  // the first row of the table is the best FRESH report, not the carried 90 cm
  const tableRows = on.split("|").join("|");
  assert.ok(tableRows.indexOf("Alta") < tableRows.indexOf("Snowbird"));
});
