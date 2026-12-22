import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bandBottom, homeTop, SAFE_GAP, legendNote, stillCaption, UNSCORED_NOTE, pickStill } from "../src/lib/regionalDraw.js";

const src = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
const cfg = JSON.parse(src("../public/regional/scenes.json"));
const map = src("../src/components/RegionalMap.jsx"), css = src("../src/styles.css"), hook = src("../src/lib/useRegionalMap.js");

/* B: the note block is as tall as the longest tab at ANY text size, because the lines of every tab share one grid cell. */
test("B: the fullscreen note block stacks every tab's lines in one grid cell, with no fixed height", () => {
  assert.match(css, /\.rmf-lg-notes\s*\{\s*display:\s*grid/);
  assert.match(css, /\.rmf-lg-stack\s*\{[^}]*grid-area:\s*1\s*\/\s*1/);
  assert.match(css, /\.rmf-lg-stack\.off\s*\{\s*visibility:\s*hidden/);
  assert.match(map, /rm\.scenes\.map\(\(s\) => \(\s*<div key=\{s\.cfg\.id\} className=\{`rmf-lg-stack/);
  assert.doesNotMatch(map, /rmf-lg-notes"[^>]*style=/, "no inline fixed height");
  assert.doesNotMatch(map, /noteLines/, "no estimated line count any more");
});

test("B: a longer note on any tab (a region leaving 'unscored') still has room: nothing is fixed to today's words", () => {
  const long = { chips: [{ name: "Mt. Hood Meadows Ski Resort And Terrain Park Adventure Center" }] };
  assert.ok(legendNote(long, false).length > legendNote(long, true).length);
  assert.ok(legendNote(long, false).length > 100, "wraps on a phone, and the stack just grows");
});

test("B: a range with no note anywhere keeps no note block (Wasatch unchanged)", () => {
  assert.match(map, /const hasNotes = unscored \|\| rm\.scenes\.some\(\(s\) => legendNote\(s\.cfg, unscored\)\)/);
  for (const s of cfg.scenes.filter((x) => x.region === "wasatch")) assert.equal(legendNote(s, false), null);
});

/* C: the safe band comes from the tab strip as drawn, so the home-indicator inset (and text size) are in it. */
test("C: bandBottom = frame bottom - tab strip top + gap", () => {
  assert.equal(bandBottom(874, 718), 874 - 718 + SAFE_GAP);
  assert.equal(SAFE_GAP, 34);
  assert.equal(bandBottom(874, 718), 190, "402 px, no inset, no note: the old fixed 190, byte for byte");
});
test("C: a 34 px home-indicator inset moves the band up by 34 px", () => {
  assert.equal(bandBottom(874, 718 - 34) - bandBottom(874, 718), 34);
});
test("C: a note line (13 px) or a bigger text size moves it up by as much as the stack grew", () => {
  assert.equal(bandBottom(874, 718 - 13) - bandBottom(874, 718), 13);
});
test("C: an unreadable measurement falls back to the old fixed band, never NaN", () => {
  for (const [a, b] of [[NaN, 700], [874, undefined], [874, 900], [0, 0]]) assert.equal(bandBottom(a, b), 190);
});
test("C: the component measures the tab strip and the card (inset-aware), not a constant", () => {
  assert.match(map, /bandBottom\(el\.getBoundingClientRect\(\)\.bottom, b\.getBoundingClientRect\(\)\.top\)/);
  assert.match(map, /box\.h - reserve\]/);
});

/* D: the still's caption height does not depend on which scene is the still. */
test("D: the still caption stacks every scene's caption of the range in one cell", () => {
  assert.match(css, /\.rm-still-cap \{ display: grid/);
  assert.match(css, /\.rm-cap-one \{ grid-area: 1 \/ 1/);
  assert.match(css, /\.rm-cap-one\.rm-cap-off \{ visibility: hidden/);
  assert.match(map, /rm\.captionCfgs \?\? \[sc\.cfg\]/);
  assert.match(map, /const stack = cfgs\.some\(/, "a range whose scenes share one caption stays plain text");
  assert.match(hook, /captionCfgs: \(cfg\.scenes \?\? \[\]\)\.filter\(\(c\) => rg\.scenes\.includes\(c\.id\)\)/);
});
test("D: captionCfgs holds the scenes pickStill can choose from, and the caption words are unchanged", () => {
  for (const [rid, rg] of Object.entries(cfg.regions)) {
    const all = cfg.scenes.filter((c) => rg.scenes.includes(c.id));
    assert.equal(all.length, rg.scenes.length, rid);
    for (const open of rg.scenes) {   // whichever scene is left open becomes the still: its caption is among those stacked
      const still = pickStill(rg, [{ cfg: { id: open } }]);
      assert.equal(still.cfg.id, open);
      assert.ok(all.some((c) => c.id === still.cfg.id));
    }
  }
  assert.ok(stillCaption({ chips: [{ name: "X" }] }, true).includes("anchored to one forecast"));
  assert.equal(UNSCORED_NOTE, "Pattern not yet checked against stations");
});

/* C (Kirkwood): with a home-indicator inset the card sits the indicator's inset less 6 px up, not 15 px on top of the full inset. */
test("C: .rmf-bottom keeps 15u without an inset and clears the indicator with one", () => {
  assert.match(css, /\.rmf-bottom \{[^}]*bottom: max\(calc\(15 \* var\(--u\)\), calc\(env\(safe-area-inset-bottom, 0px\) - 10px\)\)/);
});

/* C (short frames, 402x720 ~ Safari with toolbars): the picture's top is lifted just enough that the lowest dot clears the tab strip. */
test("C: homeTop leaves a tall phone and a clear dot exactly as they were", () => {
  assert.equal(homeTop([100, 679], -77, 900, 720 - 874), -77, "dot already clear");
  assert.equal(homeTop([100, 679], 0, 631, 0), 0, "no slack (874 tall): unchanged");
});
test("C: homeTop lifts a covered dot clear of the strip, never past the picture's edge or the header", () => {
  const oy = homeTop([300, 679], -77, 545 - 34, 720 - 874);
  assert.ok(oy < -77 && oy >= -154, String(oy));
  assert.ok(oy + 679 <= 545 - 34 + 14 + 1e-6);
  assert.equal(homeTop([300, 679], -77, 100, -154), -154, "cannot go past the edge");
  assert.ok(homeTop([70, 679], -77, 400, -154) + 70 >= 60 || homeTop([70, 679], -77, 400, -154) === -77, "header wins");
});
