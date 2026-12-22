/* Fullscreen legend: one card height on every tab of a range (Brian, real iPhone, 2026-12-22). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { noteLineCount, sceneNoteLines, reservedNoteLines, legendNote, UNSCORED_NOTE, NOTE_BOX_U } from "../src/lib/regionalDraw.js";

const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url), "utf8"));
const regions = [...new Set(cfg.scenes.map((s) => s.region))];

test("noteLineCount: empty is 0, short is 1, long wraps", () => {
  assert.equal(noteLineCount(null), 0);
  assert.equal(noteLineCount("x"), 1);
  assert.equal(noteLineCount("x".repeat(100)), 2);
  assert.equal(noteLineCount("x".repeat(200)), 4);
});

test("every region: every tab reserves the same number of lines, and no scene needs more than that", () => {
  for (const rg of regions) {
    const cfgs = cfg.scenes.filter((s) => s.region === rg);
    for (const unscored of [false, true]) {
      const r = reservedNoteLines(cfgs, unscored);
      for (const c of cfgs) assert.ok(sceneNoteLines(c, unscored) <= r, `${rg}/${c.id} unscored=${unscored}`);
    }
  }
});

test("the unscored one-resort note fits one line, even for the longest resort names", () => {
  for (const name of ["Whistler Blackcomb", "Cypress Mountain", "Mt. Hood Meadows", "Palisades Tahoe", "Crystal Mountain", "Mt. Baker", "Timberline Lodge"]) {
    const t = legendNote({ chips: [{ name }] }, true);
    assert.equal(noteLineCount(t), 1, t);
  }
  assert.equal(noteLineCount(UNSCORED_NOTE, true), 1);
});

test("a range with no note keeps no note block (Wasatch unchanged)", () => {
  const was = cfg.scenes.filter((s) => s.region === "wasatch");
  assert.equal(reservedNoteLines(was, false), 0);
});

test("mixed lengths: a long and a short footnote reserve the long one's lines on both", () => {
  const long = { chips: [{ name: "Mt. Hood Meadows Ski Resort And Terrain Park Adventure Center" }] }, short = { chips: [{ name: "Baker" }] };
  assert.ok(sceneNoteLines(long, true) > sceneNoteLines(short, true));
  assert.equal(reservedNoteLines([short, long], true), sceneNoteLines(long, true));
  assert.equal(reservedNoteLines([long, short], true), sceneNoteLines(long, true), "tab order does not matter");
  assert.equal(NOTE_BOX_U, 344);
});
