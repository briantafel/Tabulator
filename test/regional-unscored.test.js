/* snowLevel "unscored" (2026-12-21): a range launched to everyone before its pattern has been checked against stations.
   Gate: open for everyone, every other rule unchanged. Words: "Pattern not yet checked against stations" on the still, in the sheet slot
   (the same RegionalStill) and in fullscreen, and nowhere else (the Wasatch is untouched). Restore: "pending" is today's behaviour. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  regionGate, openScenes, isPreviewRegion, isUnscoredRegion, SNOW_LEVEL_OPEN, UNSCORED_NOTE, stillCaption, legendNote, STILL_CAPTION, sceneWindow,
} from "../src/lib/regionalDraw.js";

const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));
const withStatus = (s) => { const c = structuredClone(cfg); for (const r of Object.keys(c.regions).filter((r) => !["wasatch", "sierra-tahoe", "sierra-east"].includes(r))) c.regions[r].snowLevel = s; return c; };
const ids = (c, o) => openScenes(c, o).map((s) => s.id);
const WAS = cfg.scenes.filter((s) => s.region === "wasatch").map((s) => s.id);

test("gate: all four statuses, with and without the preview switch", () => {
  assert.equal(UNSCORED_NOTE, "Pattern not yet checked against stations");
  assert.deepEqual(SNOW_LEVEL_OPEN, ["passed", "n/a", "unscored"]);
  for (const v of ["unscored", "passed", "n/a"]) for (const preview of [false, true]) assert.equal(regionGate({ title: "X", snowLevel: v }, { preview }), null, `${v} preview=${preview}`);
  assert.equal(regionGate({ title: "X", snowLevel: "pending" }).state, "off-pending", "pending stays off for everyone");
  assert.equal(regionGate({ title: "X", snowLevel: "pending" }, { preview: true }), null, "pending stays preview-only");
  for (const v of ["failed", undefined, "UNSCORED", "unscore", true]) assert.equal(regionGate({ title: "X", snowLevel: v }, { preview: true }).state, "off-pending", String(v));
  assert.equal(isPreviewRegion({ snowLevel: "unscored" }, true), false, "an unscored range is not a preview range (no preview stamp, no preview needed)");
  assert.equal(isUnscoredRegion({ snowLevel: "unscored" }), true);
  for (const v of ["pending", "passed", "n/a", "failed", undefined]) assert.equal(isUnscoredRegion({ snowLevel: v }), false, String(v));
});

test("openScenes on the real scenes.json: unscored opens for everyone, pending restores today's behaviour exactly", () => {
  assert.deepEqual(ids(withStatus("pending")), WAS, "pending: Wasatch only, as today");
  assert.deepEqual(ids(withStatus("pending"), { preview: true, sheet: true }), cfg.scenes.map((s) => s.id), "pending + preview: all, as today");
  assert.deepEqual(ids(withStatus("unscored"), { sheet: true }), cfg.scenes.map((s) => s.id), "unscored: all, no preview needed");
  assert.deepEqual(ids(withStatus("unscored"), { preview: true }), ids(withStatus("unscored")), "the preview switch changes nothing for unscored");
  const one = withStatus("pending"); one.regions.tahoe.snowLevel = "unscored";
  assert.deepEqual([...new Set(ids(one).map((i) => cfg.scenes.find((s) => s.id === i).region))], ["wasatch", "tahoe"], "per region");
});

test("words: only an unscored range's captions change; Wasatch and every other status are today's words", () => {
  const wasatch = cfg.scenes.find((s) => s.id === "wasatch-s1"), tahoe = cfg.scenes.find((s) => s.id === "tahoe-n"), coast = cfg.scenes.find((s) => s.id === "coast-whistler");
  assert.equal(stillCaption(wasatch), STILL_CAPTION);
  assert.equal(stillCaption(wasatch, false), stillCaption(wasatch));
  assert.equal(legendNote(wasatch), null);
  assert.equal(stillCaption(tahoe, true), STILL_CAPTION, "multi-resort: the standard caption, the note is its own line");
  assert.match(stillCaption(coast), /pattern not scored$/, "today's one-resort wording is byte for byte");
  assert.doesNotMatch(stillCaption(coast, true), /not scored/, "the one-resort tail is not said twice");
  assert.equal(legendNote(coast), "Pattern around Whistler Blackcomb: NBM and terrain, anchored to one forecast, not scored".replace("Whistler Blackcomb", coast.chips[0].name));
  assert.doesNotMatch(legendNote(coast, true), /not scored/);
});

/* ---- the real still, rendered headless ---- */
async function loadStill() {
  const dir = mkdtempSync(join(tmpdir(), "rm-render-"));
  const root = fileURLToPath(new URL("..", import.meta.url));
  const entry = join(dir, "entry.jsx");
  writeFileSync(entry, `import React from "react"; import { renderToStaticMarkup } from "react-dom/server";
import { RegionalStill } from ${JSON.stringify(root + "src/components/RegionalMap.jsx")};
export const render = (props) => renderToStaticMarkup(React.createElement(RegionalStill, props));`);
  const out = join(dir, "out.cjs");
  await build({ entryPoints: [entry], outfile: out, bundle: true, platform: "node", format: "cjs", jsx: "automatic", loader: { ".js": "jsx" }, logLevel: "silent", absWorkingDir: root, nodePaths: [join(root, "node_modules")] });
  return createRequire(import.meta.url)(out).render;
}
const stillFor = (rid, snowLevel) => {
  const rg = { ...cfg.regions[rid], snowLevel };
  const sc = cfg.scenes.find((s) => s.id === rg.still);
  const L = { resorts: sc.chips.map((c, i) => ({ id: c.id, chip: [100 + 40 * i, 100 + 40 * i] })) };
  const day = { k: 1, totals: sc.chips.map(() => 6), geo: { levels: [], bands: {}, lines: {} } };
  return { rm: { id: rid, region: rg, still: { cfg: sc, L, win: { dates: ["2026-12-22", "2026-12-24"] } }, stillDay: day, relief: () => "r.png" }, onOpen: () => {} };
};

test("RENDER (real RegionalStill): the note appears for unscored only; Wasatch is byte-identical whatever the other regions do", async () => {
  const render = await loadStill();
  for (const rid of ["tahoe", "coast", "cascades"]) {
    assert.match(render(stillFor(rid, "unscored")), new RegExp(`<span class="rm-unscored-cap">${UNSCORED_NOTE}</span>`), rid);
    for (const v of ["pending", "passed", "n/a"]) assert.doesNotMatch(render(stillFor(rid, v)), /checked against stations/, `${rid} ${v}`);
  }
  const w = render(stillFor("wasatch", "n/a"));
  assert.doesNotMatch(w, /checked against stations|rm-unscored/);
  assert.equal(w, render(stillFor("wasatch", "passed")), "Wasatch markup does not depend on the unscored code path");
  assert.match(w, /<figcaption class="rm-still-cap">Snowfall by terrain · NOAA NBM, Tabulator terrain-adjusted<\/figcaption>/);
  assert.match(render(stillFor("coast", "pending")), /pattern not scored<\/figcaption>/, "pending (preview) one-resort caption unchanged");
});

/* ---- Mt. Hood: the NBM-line parity rule still hides a scene whose sheet has no NBM line ---- */
test("Hood scene stays hidden when the sheet carries no NBM line, whatever the region's status", () => {
  const hood = cfg.scenes.find((s) => s.id === "cascades-hood");
  const dates = ["2026-12-22", "2026-12-23"];
  const L = { dates, nbm_cycle: "2026-12-22T12:00:00Z", resorts: hood.chips.map((c) => ({
    id: c.id, day_cm: [10, 10], prof: { snow_line_m: Object.fromEntries(dates.map((d) => [d, 1200])), line_src: Object.fromEntries(dates.map((d) => [d, "nbm"])) } })) };
  const sheets = (extra) => Object.fromEntries(hood.chips.map((c) => [c.id, { snowfall: "tabulator", days: dates.map((d) => ({ date: d, snow: 10, ...extra })) }]));
  const now = Date.parse("2026-12-22T14:00:00Z");
  assert.ok(!sceneWindow(L, sheets({ snowSrc: "nbm", nbmLine: 1200 }), now).problem, "control: same line on both sides is shown");
  assert.match(sceneWindow(L, sheets({}), now).problem, /sheet's from "nothing"/);
  assert.match(sceneWindow(L, sheets({ snowSrc: "2c-fallback", nbmLine: null }), now).problem, /from "nbm", the sheet's from "2c-fallback"/);
  assert.equal(cfg.regions.cascades.scenes.includes("cascades-hood"), true);
});

/* ---- the still: the range's first open scene stands in when the named one is out ---- */
import { pickStill } from "../src/lib/regionalDraw.js";
test("pickStill: the named still when open; else the first open scene of the range; else none", () => {
  const rg = cfg.regions.cascades;
  const open = (...ids) => ids.map((id) => ({ cfg: { id } }));
  assert.equal(pickStill(rg, open("cascades-crystal", "cascades-stevens")).cfg.id, rg.still, "named still wins");
  assert.equal(pickStill(rg, open("cascades-baker", "cascades-crystal")).cfg.id, "cascades-crystal", "Stevens out: first open in the range's order");
  assert.equal(pickStill(rg, open("cascades-hood")).cfg.id, "cascades-hood");
  assert.equal(pickStill(rg, []), undefined);
});
