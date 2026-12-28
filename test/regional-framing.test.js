// No resort may be cut off on any regional map (Brian, 2026-12-27: Kirkwood sat under the legend on South Lake Tahoe).
// For every scene in scenes.json, on four phones, the app's own layout functions place the dots and labels, which must stay clear of
// the header, the tabs and card (fullscreen) or inside the square crop and clear of the play button and day pill (stills).
// The chrome sizes below were MEASURED in headless Chromium on the built app (2026-12-27, bottom inset 34 px where the phone has a
// home indicator), with the tallest card (two note lines). Re-measure if the header or the card changes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { layoutChips, stillCrop, homeTop, bandBottom, frameProblem, stillKeepOut, CHIP_FS, DOT_R } from "../src/lib/regionalDraw.js";

const cfg = JSON.parse(readFileSync(new URL("../public/regional/scenes.json", import.meta.url)));
const W = 402, H = 874, SAFE = { top: 72, bottom: 190, side: 16 };
const PHONES = [ // viewport w, h; top of the tab strip; bottom of the pager dots (the lowest thing in the header)
  { w: 402, h: 813, tabTop: 601, headerEnd: 59 },
  { w: 390, h: 763, tabTop: 557, headerEnd: 57 },
  { w: 375, h: 667, tabTop: 478, headerEnd: 55 },
  { w: 430, h: 932, tabTop: 720, headerEnd: 59 },
];
/* Every label length is tried (1, 2 and 3 digit totals): a shorter label can fit to the right of its dot where a longer one flips
   left, so the widest is not the worst case (Jackson Hole 17" sat under the play button while 188" passed). The layout's width
   estimate (0.55 em per character) is wider than real Inter Bold, so it is used as it is. */
const TOTALS = ["4", "18", "188"];
const chipsAt = (s, k, ox, oy, total) => s.chips.map((c) => ({ id: c.id, label: `${c.name} ${total}"`, x: ox + c.dot_css[0] * k, y: oy + c.dot_css[1] * k }));
const hit = (a, b) => !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
const boxes = (chips, placed) => chips.flatMap((c, i) => [
  { what: `${c.id} dot`, b: [c.x - DOT_R, c.y - DOT_R, c.x + DOT_R, c.y + DOT_R] },
  { what: `${c.id} label`, b: placed[i].box },
]);
const overlaps = (chips, placed) => placed.flatMap((p, i) => placed.slice(i + 1).map((q, j) => (hit(p.box, q.box) ? `${chips[i].id} and ${chips[i + 1 + j].id} labels overlap` : null))).filter(Boolean);

function fullscreenProblems(s, p, total) {
  const fw = Math.min(p.w, W), fh = p.h, k = Math.max(fw / W, fh / H), ox = (fw - W * k) / 2;
  const reserve = bandBottom(fh, p.tabTop);
  const oy = homeTop(s.chips.map((c) => c.dot_css[1] * k), (fh - H * k) / 2, fh - reserve, fh - H * k);
  const chips = chipsAt(s, k, ox, oy, total);
  const { placed } = layoutChips(chips, [SAFE.side, SAFE.top, fw - SAFE.side, fh - reserve]);
  const out = overlaps(chips, placed);
  for (const { what, b } of boxes(chips, placed)) {
    if (b[0] < 0 || b[2] > fw) out.push(`${what} off the side`);
    if (b[1] < p.headerEnd) out.push(`${what} under the header`);
    if (b[3] > p.tabTop) out.push(`${what} under the legend`);
  }
  return out;
}

function stillProblems(s, p, loop, total) {
  const [fw, fh] = s.css ?? [W, H], square = fw === fh, inset = s.marginCss != null ? 1 : SAFE.side;
  const chips = chipsAt(s, 1, 0, 0, total);
  const bounds = square ? [inset, inset, fw - inset, fh - inset] : [SAFE.side, SAFE.top, fw - SAFE.side, fh - SAFE.bottom];
  const first = layoutChips(chips, bounds).placed;
  const { placed } = layoutChips(chips, bounds, CHIP_FS, stillKeepOut(fw, stillCrop(first, chips, fw, fh), loop));
  const y0 = stillCrop(placed, chips, fw, fh);
  const u = Math.min(1, p.w / W), cw = p.w - 32, sc = fw / cw;      // css width of the picture; svg units per css px
  const play = [(cw - 40 * u) * sc, y0 + (cw - 40 * u) * sc, fw, y0 + fw];
  const day = [12 * u * sc, y0 + 12 * u * sc, (12 + 88) * u * sc, y0 + (12 + 24) * u * sc];
  const out = overlaps(chips, placed);
  for (const { what, b } of boxes(chips, placed)) {
    if (b[0] < 0 || b[2] > fw || b[1] < y0 || b[3] > y0 + fw) out.push(`${what} cut off by the square crop`);
    if (hit(b, play)) out.push(`${what} under the play button`);
    if (loop && hit(b, day)) out.push(`${what} under the day pill`);
  }
  return out;
}

for (const s of cfg.scenes) {
  test(`no resort is cut off: ${s.id}`, () => {
    const regions = Object.values(cfg.regions);
    /* only the read-out's ranges (a readoutKey) ever loop with a day pill */
    const loops = regions.some((r) => r.readoutKey && (r.scenes.includes(s.id) || r.wideStill === s.id));
    const out = [];
    for (const p of PHONES) for (const t of TOTALS) {
      if (!s.stillOnly) out.push(...fullscreenProblems(s, p, t).map((m) => `${p.w}x${p.h} ${t}" fullscreen: ${m}`));
      out.push(...stillProblems(s, p, loops, t).map((m) => `${p.w}x${p.h} ${t}" still: ${m}`));
    }
    assert.deepEqual(out, []);
  });
}

test("grids built for another frame are refused", () => {
  const s = cfg.scenes[0];
  assert.equal(frameProblem(s, { bbox_lonlat: [...s.bbox_lonlat] }), null);
  assert.match(frameProblem(s, { bbox_lonlat: s.bbox_lonlat.map((v) => v + 0.01) }), /old frame/);
  assert.match(frameProblem(s, {}), /cannot be checked/);
});
