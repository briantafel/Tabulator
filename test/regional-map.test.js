import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readPng } from "../scripts/maps/png.mjs";
import { readGrids } from "../src/lib/terrainField.js";
import { chipText, drawDay, layoutChips, layoutContours, regionalProblem, MAX_AGE_H, estWidth, DOT_R, CHIP_FONT } from "../src/lib/regionalMap.js";
import { FLAG_DEFAULTS, parseFlags, resolveFlags } from "../src/lib/flags.js";

const FX = new URL("./fixtures/regional-live/", import.meta.url).pathname;
const L = JSON.parse(readFileSync(FX + "index.json", "utf8"));
const g = readGrids(L, readPng(readFileSync(FX + "grid.png")), readPng(readFileSync(FX + "days.png")));
const NOW = new Date(L.nbm_cycle).getTime() + 5 * 3.6e6;
const sheetsFor = (Lx) => ({ blendStamp: Lx.blend.generatedAt, resorts: Object.fromEntries(Lx.resorts.map((r) => [r.id, { snowfall: "tabulator",
  win: Lx.dates.map((d, k) => ({ date: d, snow: r.totals_cm[k] - (k ? r.totals_cm[k - 1] : 0) })) }])) });

test("the sheet check: a matching sheet passes; a different blend, an old cycle, a day that does not add up, a missing resort all hide the map", () => {
  assert.equal(regionalProblem(L, sheetsFor(L), NOW), null);
  assert.match(regionalProblem(L, { ...sheetsFor(L), blendStamp: "2026-12-01T00:00:00Z" }, NOW), /blend/);
  assert.match(regionalProblem(L, sheetsFor(L), new Date(L.nbm_cycle).getTime() + (MAX_AGE_H + 1) * 3.6e6), /older/);
  const s = sheetsFor(L);
  s.resorts.r1.win[1].snow += 0.2;
  assert.match(regionalProblem(L, s, NOW), /r1: the map has/);
  const t = sheetsFor(L); delete t.resorts.r2;
  assert.match(regionalProblem(L, t, NOW), /r2/);
  const u = sheetsFor(L); u.resorts.r0.snowfall = "snow-forecast";
  assert.match(regionalProblem(L, u, NOW), /not showing our forecast/);
  const v = sheetsFor(L); v.resorts.r0.win = v.resorts.r0.win.slice(0, 2);
  assert.match(regionalProblem(L, v, NOW), /no snow for/);
  assert.ok(regionalProblem(null, sheetsFor(L)) && regionalProblem(L, null, NOW));
});

test("the terrain-map age rule is the same number as TerrainMap.jsx", () => {
  assert.match(readFileSync(new URL("../src/components/TerrainMap.jsx", import.meta.url), "utf8"), new RegExp(`const MAX_AGE_H = ${MAX_AGE_H};`));
});

test("drawDay: chips are the blend's running totals, colour only from 2 in, an early day with nothing to colour says so", () => {
  const days = L.dates.map((_, k) => drawDay(L, g, k));
  days.forEach((d, k) => {
    assert.ok(!d.hidden, d.hidden);
    d.chips.forEach((c, i) => assert.equal(c.cm, L.resorts[i].totals_cm[k]));
    assert.equal(d.chips.length, L.resorts.length);
  });
  assert.ok(days[0].maxIn < 2 ? days[0].nocolour && days[0].fill === "" : !days[0].nocolour);
  assert.ok(days[2].fill.length > 0 && days[2].lines.length > 0 && !days[2].nocolour, "the last day draws bands");
  assert.match(days[2].fill, /fill="#c9dcf2"/, "first band is the first ramp colour");
  assert.ok(days[2].contours.length > 0);
});

test("chip text: the resort and the rounded blend total, in inches or cm", () => {
  assert.equal(chipText("Alta", 48.99, false), 'Alta 19"');
  assert.equal(chipText("Alta", 2.54 * 18.5, false), 'Alta 19"');
  assert.equal(chipText("Alta", 49, true), "Alta 49cm");
});

/* ---- label layout at the real Wasatch geometry (resorts.json, frame = bbox + 10 km, square) */
const ids = ["snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"];
const R = Object.fromEntries(JSON.parse(readFileSync(new URL("../src/data/resorts.json", import.meta.url), "utf8")).resorts.map((r) => [r.id, r]));
const pts = ids.map((i) => ({ id: i, name: R[i].name, lat: R[i].nws[0], lon: R[i].nws[1] }));
const lat0 = (Math.min(...pts.map((p) => p.lat)) + Math.max(...pts.map((p) => p.lat))) / 2, lon0 = (Math.min(...pts.map((p) => p.lon)) + Math.max(...pts.map((p) => p.lon))) / 2;
const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
const span = Math.max((Math.max(...pts.map((p) => p.lat)) - Math.min(...pts.map((p) => p.lat))) * 111320, (Math.max(...pts.map((p) => p.lon)) - Math.min(...pts.map((p) => p.lon))) * kx);
const SIDE = span + 20000;
const unit = pts.map((p) => ({ id: p.id, name: p.name, u: (p.lon - lon0) * kx / SIDE + 0.5, v: 0.5 - (p.lat - lat0) * 111320 / SIDE }));
const TOT = { snowbird: 18, alta: 19, brighton: 20, solitude: 20, "park-city": 16, snowbasin: 16, "powder-mountain": 16 };
const chipsAt = (K, ox = 0, oy = 0) => unit.map((p) => ({ id: p.id, label: `${p.name} ${TOT[p.id]}"`, x: ox + p.u * 3072 * K, y: oy + p.v * 3072 * K }));
const overlap = (a, b, pad = 0) => !(a[2] + pad <= b[0] || a[0] - pad >= b[2] || a[3] + pad <= b[1] || a[1] - pad >= b[3]);

test("the frame is 100+ km with every resort at least 10 km inside it on all four sides", () => {
  assert.ok(SIDE > 105000 && SIDE < 112000, SIDE);
  for (const p of unit) for (const q of [p.u, 1 - p.u, p.v, 1 - p.v]) assert.ok(q * SIDE >= 9900, `${p.id} ${q * SIDE}`);
});

test("chip labels: no label overlaps another label, a dot or the edge, at the fit zoom, at 2x, 3x and 5x, and in the inline still; same input, same layout", () => {
  for (const K of [704 / 3072, 704 / 3072 * 2, 704 / 3072 * 3, 704 / 3072 * 5, 340 / 3072]) {
    const W = 3072 * K, H = 3072 * K;
    const chips = chipsAt(K);
    const lay = layoutChips(chips, W, H, { fs: K < 0.15 ? CHIP_FONT - 1 : CHIP_FONT, r: K < 0.15 ? DOT_R - 1 : DOT_R });
    assert.ok(lay, `a layout exists at K=${K.toFixed(3)}`);
    const boxes = lay.map((l) => l.box);
    boxes.forEach((b, i) => {
      assert.ok(b[0] >= 0 && b[1] >= 0 && b[2] <= W && b[3] <= H, `label ${lay[i].id} inside the frame`);
      boxes.forEach((c, j) => { if (j > i) assert.ok(!overlap(b, c), `labels ${lay[i].id} / ${lay[j].id} overlap at K=${K.toFixed(3)}`); });
      chips.forEach((c, j) => { if (j !== i) assert.ok(!overlap(b, [c.x - DOT_R, c.y - DOT_R, c.x + DOT_R, c.y + DOT_R]), `label ${lay[i].id} covers the dot of ${chips[j].id}`); });
    });
    assert.deepEqual(layoutChips(chips, W, H, { fs: K < 0.15 ? CHIP_FONT - 1 : CHIP_FONT, r: K < 0.15 ? DOT_R - 1 : DOT_R }), lay, "deterministic");
  }
});

test("chip labels keep out of reserved boxes (header, bottom card) and an impossible layout returns null, never an overlap", () => {
  const K = 704 / 3072, W = 402, H = 874;
  const chips = chipsAt(K, -150, 80);
  const reserved = [[0, 0, W, 90], [0, 700, W, H]];
  const vis = chips.filter((c) => c.x > 0 && c.x < W && c.y > 90 && c.y < 700);
  const lay = layoutChips(vis, W, H, { reserved });
  assert.ok(lay);
  lay.forEach((l) => reserved.forEach((r) => assert.ok(!overlap(l.box, r), `${l.id} in a reserved box`)));
  assert.equal(layoutChips([{ id: "a", label: "A 10\"", x: 50, y: 50 }, { id: "b", label: "B 10\"", x: 52, y: 52 }], 100, 100, { reserved: [[0, 0, 100, 100]] }), null);
});

test("contour numbers: none on a chip label, a dot, another number or the edge; the longest stretches first", () => {
  const K = 704 / 3072, W = 3072 * K, H = 3072 * K;
  const chips = chipsAt(K);
  const lay = layoutChips(chips, W, H);
  const boxes = lay.map((l) => l.box).concat(chips.map((c) => [c.x - DOT_R - 4, c.y - DOT_R - 4, c.x + DOT_R + 4, c.y + DOT_R + 4]));
  const cands = [];
  for (let i = 0; i < 60; i++) cands.push({ level: [2, 4, 8, 12, 18][i % 5], x: 20 + (i * 37) % (W - 40), y: 20 + (i * 91) % (H - 40), len: 100 + i });
  const cn = layoutContours(cands, boxes, W, H);
  assert.ok(cn.length > 4);
  cn.forEach((c, i) => {
    assert.ok(c.box[0] >= 0 && c.box[2] <= W && c.box[1] >= 0 && c.box[3] <= H);
    boxes.forEach((b) => assert.ok(!overlap(c.box, b), "contour number on a chip"));
    cn.forEach((d, j) => { if (j > i) assert.ok(!overlap(c.box, d.box), "contour numbers overlap"); });
  });
  assert.ok(estWidth('Powder Mountain 16"', CHIP_FONT) > 100);
});

test("the switch: radar.regionalMap is in the table, file-only, off by default and off in flags.json", () => {
  assert.equal(FLAG_DEFAULTS["radar.regionalMap"], "off");
  const file = JSON.parse(readFileSync(new URL("../public/flags.json", import.meta.url), "utf8"));
  assert.equal(file["radar.regionalMap"], "off");
  assert.equal(file.regionalMap, "off");
  assert.equal(resolveFlags(parseFlags(file))["radar.regionalMap"], false);
  assert.equal(resolveFlags(parseFlags({ "radar.regionalMap": "on" }))["radar.regionalMap"], true);
  assert.equal(resolveFlags(parseFlags({ "radar.regionalMap": "preview" }))["radar.regionalMap"], false, "a file switch has no preview");
});
