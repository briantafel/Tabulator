/* The app-drawn Snow by terrain map (Brian 2026-11-22): bands, contours, depth labels and Base / Top for the days
   the sheet shows, from the per-day grids (lib/terrainField.js). Same rules as scripts/maps/terrain_pilot.py:
   contour levels and the legend's blue ramp from the range inside the skiable outline, multiplied over the relief, one contour
   label per level on its longest stretch inside the outline, Base / Top at the lowest and highest lift terminals,
   "no snow" under an inch. Output is SVG markup in the full-screen picture's pixels plus label data in the shape
   TerrainLabels reads. */
import { CM_PER_IN, computeField, levelsFor, sampleAt, windowLabel } from "./terrainField.js";
import { contourRings, splitAtFrame, workspace } from "./terrainContours.js";
import { FULL, SHEET, layoutMark, layoutMid, layoutDepth } from "./terrainLabels.js";

/* The legend's own ramp (.tmf-lg-bar in styles.css; same stops as regionalDraw.LEGEND_RAMP), evenly spaced from the
   map's lowest to highest snow inside the outline, so a colour means the same number on the map and on the bar
   (Brian 2026-12-22, "smooth min to max"). Python twin: scripts/maps/terrain_pilot.py ramp_color(). */
export const RAMP = ["#d0dded", "#acc3df", "#6f99d9", "#5781cf", "#425797"];
export const SHADES = 32;                                     // thin enough to read as a smooth gradient
export function rampColor(t) {
  const u = Math.min(1, Math.max(0, t)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(u));
  const ch = (hex, c) => parseInt(hex.slice(1 + 2 * c, 3 + 2 * c), 16);
  return `#${[0, 1, 2].map((c) => Math.round(ch(RAMP[i], c) + (ch(RAMP[i + 1], c) - ch(RAMP[i], c)) * (u - i)).toString(16).padStart(2, "0")).join("")}`;
}
const r1 = (v) => Math.round(v * 10) / 10;

/** The sheet's forecast days and total, or null when they cannot be ours (the map must equal the sheet). */
export function sheetWindow(sheet) {
  if (!sheet || sheet.snowfall !== "tabulator") return null;
  const days = sheet.win ?? [];
  if (!days.length || days.some((d) => typeof d.snow !== "number" || !Number.isFinite(d.snow))) return null;
  return { dates: days.map((d) => d.date), totalCm: days.reduce((s, d) => s + d.snow, 0) };
}

/** Douglas-Peucker on interleaved x,y (grid units), keeping both ends. SIMPLIFY = 0.15 cell = 0.6 picture px:
 *  invisible at any zoom the full-screen view allows, and about a third of the markup. */
export const SIMPLIFY = 0.15;
export function simplify(pts, tol = SIMPLIFY) {
  const n = pts.length / 2;
  if (n < 3) return pts;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b <= a + 1) continue;
    const ax = pts[2 * a], ay = pts[2 * a + 1], dx = pts[2 * b] - ax, dy = pts[2 * b + 1] - ay, L = Math.hypot(dx, dy);
    let best = -1, bi = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[2 * i] - ax, py = pts[2 * i + 1] - ay;
      const d = L === 0 ? Math.hypot(px, py) : Math.abs(dx * py - dy * px) / L;
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[2 * i], pts[2 * i + 1]);
  return out;
}

function pathOf(pts, cell, close) {
  const q = simplify(pts);
  let s = "";
  for (let i = 0; i < q.length; i += 2) s += `${i ? " L" : "M"}${(q[i] * cell).toFixed(1)},${(q[i + 1] * cell).toFixed(1)}`;
  return close ? `${s} Z` : s;
}

/** Everything to draw for one window, or { hidden } with the reason. */
export function drawLive(live, grids, win) {
  if (!win) return { hidden: "the sheet is not showing our forecast" };
  const fld = computeField(live, grids, win.dates, win.totalCm);
  if (fld.hidden) return fld;
  const { F } = fld;
  const { gw, gh, cell, w: W, h: H } = live;
  const M = grids.mask;
  let lo = Infinity, hi = -Infinity, mx = -Infinity;
  for (let p = 0; p < gw * gh; p++) {
    if (F[p] > mx) mx = F[p];
    if (M[p]) { if (F[p] < lo) lo = F[p]; if (F[p] > hi) hi = F[p]; }
  }
  if (!(hi >= lo)) return { hidden: "no snow data inside the outline" };
  const nosnow = hi < 1.0;
  const low = nosnow && win.totalCm > 0;                      // the sheet has snow, just under 1 in: say "Under 1 in", never "No snow" or a 0"
  const { levels, floor } = levelsFor(lo, hi);
  const lv = nosnow ? [] : levels.filter((l) => l < mx);
  const ringsAt = new Map();
  const ws = workspace(gw, gh);
  const rings = (t) => { if (!ringsAt.has(t)) ringsAt.set(t, contourRings(F, gw, gh, t, ws)); return ringsAt.get(t); };

  // shading: nested regions, each ">= t" painted over the one before (no seams between neighbours), coloured along the
  // legend's ramp from the legend's two end values
  const lo1 = r1(lo), hi1 = r1(hi);
  const steps = nosnow ? 0 : hi1 > lo1 ? SHADES : 1;
  const fill = Array.from({ length: steps }, (_, i) => {
    const t = i ? lo1 + (i * (hi1 - lo1)) / steps : floor;
    if (t >= mx) return "";
    const d = rings(t).map((r) => pathOf(r, cell, true)).join(" ");
    const col = rampColor(steps > 1 ? i / (steps - 1) : 0);
    return d ? `<path d="${d}" fill="${col}" fill-rule="evenodd" clip-path="url(#area)"/>` : "";
  }).join("");
  // contour lines (never along the frame) and one label per level, on its longest stretch inside the outline
  const inside = (x, y) => {
    const i = Math.min(gw - 1, Math.max(0, Math.floor(x))), j = Math.min(gh - 1, Math.max(0, Math.floor(y)));
    return M[j * gw + i] === 1 && x >= 0 && y >= 0 && x < gw && y < gh;
  };
  const depth = [];
  const lines = lv.map((t) => {
    const polys = rings(t).flatMap((r) => splitAtFrame(r, gw, gh)).filter((p) => p.length >= 8);
    let best = [];
    for (const p of polys) {
      let run = [];
      for (let i = 0; i <= p.length; i += 2) {
        if (i < p.length && inside(p[i], p[i + 1])) run.push(p[i], p[i + 1]);
        else { if (run.length > best.length) best = run; run = []; }
      }
    }
    if (best.length) {
      const m = 2 * Math.floor(best.length / 4);
      depth.push({ x: best[m] * cell, y: best[m + 1] * cell, in: t });
    }
    const d = polys.map((p) => pathOf(p, cell, false)).join(" ");
    return d ? `<path d="${d}" fill="none" stroke="#0d3fb0" stroke-opacity="0.75" stroke-width="${live.stroke}" stroke-linejoin="round" clip-path="url(#area)"/>` : "";
  }).join("");
  if (nosnow && (!low || fld.flat)) depth.push({ x: live.deep[0], y: live.deep[1], in: low ? r1(win.totalCm / CM_PER_IN) : 0 });   // flat: the sheet's number; a pattern under 1 in: no number to contradict the sheet

  const marks = live.marks.map((m) => ({ ...m, in: nosnow ? null : r1(sampleAt(F, live, m.x, m.y)) }));
  const SF = { ...FULL, w: (FULL.size * W) / H, h: FULL.size };
  const SS = { ...SHEET, w: SHEET.size, h: SHEET.size };
  /* Tags never touch or overlap (Brian 2026-11-22). Base, Top and Mid are fixed; a depth label that would touch one of
     them, or an earlier depth label, is dropped. Judged in each picture's own frame at its own type size (full screen at
     fit is the tightest: zooming spreads the map but not the type). */
  const GAP = 5;
  const hit = (a, b) => Math.abs(a.cx - b.cx) * 2 < a.w + b.w + GAP && Math.abs(a.cy - b.cy) * 2 < a.h + b.h + GAP;
  const resolve = (S, midF, marksF, depthF) => {
    const boxes = [];
    if (midF) { const m = layoutMid(midF, false, S); boxes.push({ cx: m.cx, cy: m.cy, w: m.w, h: m.h }); }
    for (const k of marksF) {
      const L = layoutMark(k, false, S), w = L.tag.w + S.ring / 2 + S.gap + S.ring / 2;
      boxes.push({ cx: L.flip ? L.cx - (w - S.ring) / 2 : L.cx + (w - S.ring) / 2, cy: L.cy, w, h: Math.max(L.h, S.ring) });
    }
    const out = [];
    for (const d of [...depthF].sort((a, b) => b.in - a.in)) {
      const L = layoutDepth(d, false, S), box = { cx: L.cx, cy: L.cy, w: L.w, h: L.h };
      if (boxes.some((b) => hit(box, b))) continue;
      boxes.push(box); out.push(d);
    }
    return out;
  };
  const frac = (x0, y0, w, h, keep, S) => {
    const f4 = (v) => +v.toFixed(4);
    const midF = mid && (!keep || (mid.x >= x0 && mid.x <= x0 + w && mid.y >= y0 && mid.y <= y0 + h))
      ? { x: f4((mid.x - x0) / w), y: f4((mid.y - y0) / h), cm: mid.cm, ft: mid.ft } : null;
    const marksF = marks.map((m) => ({ x: f4((m.x - x0) / w), y: f4((m.y - y0) / h), kind: m.kind, in: m.in, ft: m.ft }));
    const depthF = depth.filter((d) => !keep || (d.x >= x0 && d.x <= x0 + w && d.y >= y0 && d.y <= y0 + h))
      .map((d) => ({ x: f4((d.x - x0) / w), y: f4((d.y - y0) / h), in: d.in }));
    /* Mid never sits above the Top tag when it can help it (Brian 2026-11-22): try spots a little lower (and a little to either side) until
       it is at least level with Top, clear of Base, Top AND every contour label (moving it must never cost a label), inside the picture;
       else it stays where it is. */
    const topF = marksF.find((k) => k.kind === "top" && k.in != null);
    if (midF && topF) {
      const H = S.h ?? S.size, tc = layoutMark(topF, false, S).cy;
      const boxOf = (m) => { const l = layoutMid(m, false, S); return { cx: l.cx, cy: l.cy, w: l.w, h: l.h }; };
      const marksBoxes = marksF.map((k) => {
        const L = layoutMark(k, false, S), w = L.tag.w + S.ring / 2 + S.gap + S.ring / 2;
        return { cx: L.flip ? L.cx - (w - S.ring) / 2 : L.cx + (w - S.ring) / 2, cy: L.cy, w, h: Math.max(L.h, S.ring) };
      });
      if (boxOf(midF).cy < tc) {
        const depthBoxes = depthF.map((d) => { const L = layoutDepth(d, false, S); return { cx: L.cx, cy: L.cy, w: L.w, h: L.h }; });
        const others = [...marksBoxes, ...depthBoxes];
        search: for (let dy = 0.01; dy <= 0.25; dy += 0.01) {
          for (const dx of [0, -0.02, 0.02, -0.04, 0.04, -0.07, 0.07]) {
            const t = { ...midF, x: f4(midF.x + dx), y: f4(midF.y + dy) }, b = boxOf(t);
            if (b.cy + b.h / 2 > H - 2) break search;
            if (b.cy >= tc && !others.some((o) => hit(b, o))) { midF.x = t.x; midF.y = t.y; break search; }
          }
        }
      }
    }
    return {
      frame: "fractions of this picture, 0-1 from the top-left",
      mid: midF,
      depth: resolve(S, midF, marksF, depthF),
      marks: marksF,
    };
  };
  /* Mid (Brian 2026-11-22): the sheet's own number at the sheet's elevation, so the header's total is printed on the map.
     Placed on the terrain at that elevation nearest the centre of that band. */
  let mid = null;
  if (!nosnow) {
    const zc = live.ref.z_kft, Hh = grids.H;
    const [bx, by, bs] = live.sheet;
    const cand = [];
    let sx_ = 0, sy_ = 0;
    for (let p = 0; p < gw * gh; p++) if (M[p] && Math.abs(Hh[p] - zc) < 0.08) { cand.push(p); sx_ += p % gw; sy_ += Math.floor(p / gw); }
    if (cand.length) {
      const cx = sx_ / cand.length, cy = sy_ / cand.length;
      const dist = (p) => (p % gw - cx) ** 2 + (Math.floor(p / gw) - cy) ** 2;
      cand.sort((a, b) => dist(a) - dist(b));
      /* Mid must not sit on a Base / Top label, in the sheet's frame or in the full-screen frame. */
      const hits = (S, x0, y0, fw, fh, mx, my) => {
        const m = layoutMid({ x: (mx - x0) / fw, y: (my - y0) / fh, cm: win.totalCm, ft: Math.round(zc * 1000) }, false, S);
        return marks0.some((k) => {
          const L = layoutMark({ x: (k.x - x0) / fw, y: (k.y - y0) / fh, kind: k.kind, in: 1, ft: k.ft }, false, S);
          const w = L.tag.w + S.ring / 2 + S.gap;   // from the marker's centre to the tag's far edge
          const cx2 = L.flip ? L.cx - w / 2 : L.cx + w / 2;
          return Math.abs(m.cx - cx2) * 2 < m.w + w && Math.abs(m.cy - L.cy) * 2 < m.h + L.h + 4;
        });
      };
      const marks0 = live.marks;
      const inSheet = (x, y) => x >= bx + bs * 0.12 && x <= bx + bs * 0.88 && y >= by + bs * 0.12 && y <= by + bs * 0.88;
      let pick = cand.find((p) => {
        const x = ((p % gw) + 0.5) * cell, y = (Math.floor(p / gw) + 0.5) * cell;
        return inSheet(x, y) && !hits(SS, bx, by, bs, bs, x, y) && !hits(SF, 0, 0, W, H, x, y);
      });
      if (pick === undefined) pick = cand.find((p) => inSheet(((p % gw) + 0.5) * cell, (Math.floor(p / gw) + 0.5) * cell)) ?? cand[0];
      mid = { x: ((pick % gw) + 0.5) * cell, y: (Math.floor(pick / gw) + 0.5) * cell, cm: win.totalCm, ft: Math.round(zc * 1000) };
    }
  }
  const [sx, sy, ss] = live.sheet;
  const base = marks.find((m) => m.kind === "base"), top = marks.find((m) => m.kind === "top");
  return {
    fill, lines, nosnow, low, k: fld.k,
    mid_cm: nosnow ? null : win.totalCm,                    // the sheet's own number, for the caption and legend
    range_in: [r1(lo), r1(hi)],
    base_in: base?.in ?? null, top_in: top?.in ?? null,
    label: windowLabel(win.dates),
    full: frac(0, 0, W, H, false, SF),
    sheet: frac(sx, sy, ss, ss, true, SS),
  };
}
