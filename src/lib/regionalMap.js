/* The regional snowfall map, drawn by the app (pilot 2026-12-01, flag radar.regionalMap, off; not wired into Radar yet).
   Same machinery as the one-resort terrain map: grids (terrainField.readGrids), marching squares (terrainContours),
   simplify (terrainLive). What is regional: the field anchors SEVERAL resorts at once (regionalField.js), the colour scale
   is FIXED (2-32 in, identical for every region), and chips are resort dots with a label that never changes size.

   drawDay(L, grids, k) -> everything to draw for the running total through day k, in the picture's pixels (the relief's):
   band + line markup, one chip per resort (dot at its chip cell, number = the blend's running total) and contour numbers.
   Labels are NOT part of the markup: they are fixed-size screen elements (RegionalLabels), placed here with a deterministic
   collision-free layout (offset + leader line for crowded labels). */
import { CM_PER_IN } from "./terrainField.js";
import { contourRings, splitAtFrame, workspace } from "./terrainContours.js";
import { simplify } from "./terrainLive.js";
import { computeRegionalField, RANGE_FLOOR_IN } from "./regionalField.js";
import { snowTxt, snowUnit } from "./units.js";

export const LEVELS_IN = [2, 4, 8, 12, 18, 24, 32];
export const RAMP = ["#c9dcf2", "#9fc0ea", "#6f9fe0", "#3f7bd6", "#1d5ccc", "#0d3fb0", "#06268a"];
export const MAX_AGE_H = 30;               // = TerrainMap.jsx: the existing terrain rule (an NBM cycle older than this hides the map)
export const FRAME_PAD = 0.12;              // fullscreen: blank (page-coloured) margin above and below the picture, in picture heights
export const CHIP_FONT = 13, CONTOUR_FONT = 11, DOT_R = 5;     // CSS px, fixed: never scaled with the map

const r1 = (v) => Math.round(v * 10) / 10;

/** Why this map must not be shown, or null. `sheets` = { blendStamp, resorts: { [id]: sheet } } where a sheet has
 *  { snowfall: "tabulator", win: [{ date, snow (cm per day) }] } like the app's resort sheet. Everything is checked: the
 *  blend stamp, the age of the NBM cycle, every resort and every day's running total. */
export function regionalProblem(L, sheets, now = Date.now()) {
  if (!L || !Array.isArray(L.resorts) || !L.resorts.length || !Array.isArray(L.dates) || !L.dates.length) return "the map's index is incomplete";
  if (!sheets || typeof sheets !== "object") return "no sheet to compare with";
  const stamp = L.blend?.generatedAt;
  if (!stamp || sheets.blendStamp !== stamp) return `the map was drawn from blend ${stamp ?? "?"}, the sheet from ${sheets.blendStamp ?? "?"}`;
  const cyc = new Date(L.nbm_cycle).getTime();
  if (!(cyc > 0) || (now - cyc) / 3.6e6 > MAX_AGE_H) return "the map is older than the terrain rule allows";
  for (const r of L.resorts) {
    const sh = sheets.resorts?.[r.id];
    if (!sh || sh.snowfall !== "tabulator") return `${r.id}: the sheet is not showing our forecast`;
    const win = sh.win ?? [];
    for (let k = 0; k < L.dates.length; k++) {
      const d = win.find((w) => w.date === L.dates[k]);
      if (!d || typeof d.snow !== "number" || !Number.isFinite(d.snow)) return `${r.id}: the sheet has no snow for ${L.dates[k]}`;
    }
    let run = 0;
    for (let k = 0; k < L.dates.length; k++) {
      run += win.find((w) => w.date === L.dates[k]).snow;
      if (Math.abs(run - r.totals_cm[k]) > 0.05) return `${r.id}: the map has ${r.totals_cm[k].toFixed(1)} cm through ${L.dates[k]}, the sheet ${run.toFixed(1)} cm`;
    }
  }
  return null;
}

function pathOf(pts, cell, close) {
  const q = simplify(pts);
  let s = "";
  for (let i = 0; i < q.length; i += 2) s += `${i ? " L" : "M"}${(q[i] * cell).toFixed(1)},${(q[i + 1] * cell).toFixed(1)}`;
  return close ? `${s} Z` : s;
}

/** One day's drawing. Returns { hidden } or
 *  { fill, lines, chips: [{ id, name, x, y, cm }], contours: [{ level, x, y, len }], nocolour, maxIn, scales, ms }. */
export function drawDay(L, grids, k, yOff = 0) {
  const t0 = typeof performance !== "undefined" ? performance.now() : 0;
  const f = computeRegionalField(L, grids, k);
  if (f.hidden) return f;
  const { F, a, totalsIn } = f;
  const { gw, gh, cell } = L;
  let mx = -Infinity;
  for (let p = 0; p < gw * gh; p++) if (F[p] > mx) mx = F[p];
  const lv = LEVELS_IN.filter((l) => l < mx);
  const ws = workspace(gw, gh), memo = new Map();
  const rings = (t) => { if (!memo.has(t)) memo.set(t, contourRings(F, gw, gh, t, ws)); return memo.get(t); };
  const fill = lv.map((t, i) => {
    const d = [...rings(t), ...(i + 1 < lv.length ? rings(lv[i + 1]) : [])].map((r) => pathOf(r, cell, true)).join(" ");
    return d ? `<path d="${d}" fill="${RAMP[LEVELS_IN.indexOf(t)]}" fill-rule="evenodd"/>` : "";
  }).join("");
  const contours = [];
  const lines = lv.map((t) => {
    const polys = rings(t).flatMap((r) => splitAtFrame(r, gw, gh)).filter((p) => p.length >= 8);
    for (const p of polys) {                       // candidate label spots: the middle of each long stretch
      let len = 0;
      for (let i = 2; i < p.length; i += 2) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
      const m = 2 * Math.floor(p.length / 4);
      contours.push({ level: t, x: p[m] * cell, y: p[m + 1] * cell, len: len * cell });
    }
    const d = polys.map((p) => pathOf(p, cell, false)).join(" ");
    return d ? `<path d="${d}" fill="none" stroke="#0d3fb0" stroke-opacity="0.75" stroke-width="1.3" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>` : "";
  }).join("");
  const chips = L.resorts.map((r) => ({ id: r.id, name: r.name, x: (r.chip[1] + 0.5) * cell, y: (r.chip[0] + 0.5) * cell, cm: r.totals_cm[k] }));
  const wrap = (s) => (yOff ? `<g transform="translate(0 ${yOff})">${s}</g>` : s);
  return {
    fill: wrap(fill), lines: wrap(lines), chips, contours, nocolour: lv.length === 0, maxIn: r1(mx), scales: a, totalsIn,
    label: dayLabel(L, k), ms: typeof performance !== "undefined" ? performance.now() - t0 : 0,
  };
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const shortDate = (s) => { const [, m, d] = s.split("-").map(Number); return `${MONTH[m - 1]} ${d}`; };
export function dayLabel(L, k) {
  const a = shortDate(L.dates[0]), b = shortDate(L.dates[k]);
  if (k === 0) return a;
  return a.slice(0, 3) === b.slice(0, 3) ? `${a} to ${b.slice(4)}` : `${a} to ${b}`;
}

/** The chip's text: the resort and the blend's running total (rounded like the read-out: floor(x + .5) in inches). */
export function chipText(name, cm, metric) {
  const n = metric ? snowTxt(cm, true) : String(Math.floor(cm / CM_PER_IN + 0.5));
  return `${name} ${n}${snowUnit(metric)}`;
}

/* ---------------------------------------------------------------- label layout (screen px, fixed type size)
   A port of scripts/maps/regional_map.py place_chips: the label goes beside its dot, then moves out along a fixed ladder of
   distances and directions to the first spot that overlaps no other label, no dot and nothing reserved, stays inside, and (when it
   needed a leader line) whose leader crosses no other label. Deterministic; fails (returns null) rather than overlap. */
const ANGLES = [0, 180, -35, 35, -145, 145, -90, 90, -60, 60, -120, 120, -15, 15, -165, 165, -75, 75, -105, 105, -25, 25, -155, 155, -45, 45, -135, 135];
const RADII = [1.7, 3.0, 4.5, 6.5, 9.0, 12.0, 16.0, 21.0, 27.0, 34.0, 44.0];       // x dot radius
export const LEADER_MIN_RUNG = 3.0;                               // a leader line is drawn from this rung of the ladder out (the label is no longer beside its dot)
const hit = (a, b, pad) => !(a[2] + pad <= b[0] || a[0] - pad >= b[2] || a[3] + pad <= b[1] || a[1] - pad >= b[3]);
function segHits(x0, y0, x1, y1, boxes, pad) {
  const n = Math.max(2, Math.floor(Math.hypot(x1 - x0, y1 - y0) / 4));
  for (let i = 0; i <= n; i++) {
    const x = x0 + ((x1 - x0) * i) / n, y = y0 + ((y1 - y0) * i) / n;
    if (boxes.some((b) => b[0] - pad <= x && x <= b[2] + pad && b[1] - pad <= y && y <= b[3] + pad)) return true;
  }
  return false;
}
/** Estimated width of bold Inter text; a canvas measure can be passed in the browser (est * 1.0 is already generous). */
export const estWidth = (text, fs) => 0.62 * fs * text.length + 6;

/** chips [{ id, label, x, y }] dot positions in screen px inside W x H; reserved [[x0, y0, x1, y1]] boxes to stay out of.
 *  Returns [{ id, dx, dy, anchor, box, leader }] in input order (dx, dy: label anchor relative to the dot) or null if impossible. */
export function layoutChips(chips, W, H, { fs = CHIP_FONT, r = DOT_R, reserved = [], measure = estWidth, edge = 6 } = {}) {
  const n = chips.length;
  const marks = chips.map((c) => [c.x - r - 3, c.y - r - 3, c.x + r + 3, c.y + r + 3]);
  const tryOrder = (order, relax) => {
    const boxes = {}, leaders = {}, out = {};
    for (const i of order) {
      const c = chips[i], w = measure(c.label, fs), h = fs * 1.25;
      const others = () => [...marks.filter((_, j) => j !== i), ...Object.values(boxes), ...reserved];
      let pick = null;
      search: for (const rx of RADII) {
        for (const ang of ANGLES) {
          const d = rx * r + 6, rad = (ang * Math.PI) / 180;       // 6 px beyond the dot's own padding, so the first rung clears it
          let dx = d * Math.cos(rad), dy = d * Math.sin(rad);
          const anchor = Math.abs(Math.cos(rad)) < 0.35 ? "middle" : dx > 0 ? "start" : "end";
          if (anchor === "middle") dy += h * 0.6 * (dy > 0 ? 1 : -1);
          const tx = c.x + dx, ty = c.y + dy;
          const x0 = anchor === "start" ? tx : anchor === "end" ? tx - w : tx - w / 2;
          const box = [x0, ty - h * 0.55, x0 + w, ty + h * 0.55];
          if (box[0] < edge || box[2] > W - edge || box[1] < edge || box[3] > H - edge) continue;
          if (others().some((b) => hit(box, b, 2)) || hit(box, marks[i], 2)) continue;
          const leader = rx >= LEADER_MIN_RUNG;
          // a leader may not cross another label; strictly it may not cross another dot either (relaxed only when no strict layout exists)
          if (leader && segHits(c.x, c.y, tx, ty, relax ? [...Object.values(boxes), ...reserved] : others(), 1)) continue;
          if (Object.values(leaders).some((l) => segHits(l[0], l[1], l[2], l[3], [box], 1))) continue;
          pick = { dx, dy, anchor, box, leader };
          break search;
        }
      }
      if (!pick) return null;
      boxes[i] = pick.box;
      if (pick.leader) leaders[i] = [c.x, c.y, c.x + pick.dx, c.y + pick.dy];
      out[i] = pick;
    }
    return chips.map((c, i) => ({ id: c.id, ...out[i] }));
  };
  const idx = [...Array(n).keys()];
  const orders = [idx, [...idx].sort((a, b) => chips[a].y - chips[b].y), [...idx].sort((a, b) => chips[a].x - chips[b].x)];
  for (const relax of [false, true]) for (const o of orders) { const got = tryOrder(o, relax); if (got) return got; }
  return null;
}

/** Contour numbers: per level, the longest stretches first, at most `per` a level; none within `pad` of a chip label, a dot, a reserved
 *  box, the edge, or another number. cands [{ level, x, y, len }] in the SAME screen px as the chips. */
export function layoutContours(cands, chipBoxes, W, H, { fs = CONTOUR_FONT, per = 2, pad = 8, minLen = 90, edge = 10, reserved = [] } = {}) {
  const out = [], taken = [...chipBoxes, ...reserved];
  const levels = [...new Set(cands.map((c) => c.level))].sort((a, b) => a - b);
  for (const lv of levels) {
    let n = 0;
    for (const c of cands.filter((q) => q.level === lv && q.len >= minLen).sort((a, b) => b.len - a.len || a.x - b.x || a.y - b.y)) {
      if (n >= per) break;
      const text = `${lv}"`, w = estWidth(text, fs), h = fs * 1.25;
      const box = [c.x - w / 2, c.y - h / 2, c.x + w / 2, c.y + h / 2];
      if (box[0] < edge || box[2] > W - edge || box[1] < edge || box[3] > H - edge) continue;
      if (taken.some((b) => hit(box, b, pad))) continue;
      if (out.some((o) => o.level === lv && Math.hypot(o.x - c.x, o.y - c.y) < 140)) continue;
      taken.push(box);
      out.push({ level: lv, x: c.x, y: c.y, box });
      n++;
    }
  }
  return out;
}
export { RANGE_FLOOR_IN };
