/* The regional snowfall map, drawn by the app as vectors over a static relief (switch radar.regionalMap).
   Twin of scripts/maps/regional_app.py draw_geometry / layout_chips / layout_numbers (test/regional-app.test.js, 1e-6).

   Everything is laid out in SCREEN px at a fixed type size: bands and contour lines come from the field (marching squares,
   terrainContours.js, at the FIXED levels 2 4 8 12 18 24 32 in), chips sit at their fixed dots with the label beside them
   (Brian's Figma 4261:516: right of the dot, flipped left at the edge), contour numbers go on each level's longest stretches
   inside the SAFE BAND only (the pilot's fix: never under the header, the tabs or the card). */
import { contourRings, splitAtFrame, workspace } from "./terrainContours.js";
import { simplify } from "./terrainLive.js";
import { CM_PER_IN } from "./terrainField.js";

export const LEVELS_IN = [2, 4, 8, 12, 18, 24, 32];
/* Band fills: Figma 4271:517-520 (2, 4, 8, 12 in) and the pilot ramp above that (18, 24, 32 in: deeper than any Figma frame),
   drawn as one group, multiply at 85 % (Figma group "bands": MULTIPLY, opacity 0.85). */
export const BAND = ["#c9dcf2", "#9fc0ea", "#6f9fe0", "#3f7bd6", "#1d5ccc", "#0d3fb0", "#06268a"];
/* Brian, 2026-12-23: "The scale shouldn't be fixed". Levels from the biggest value a range draws, unevenly spaced: fine at the low
   end so the first days show structure, wider at the top. Seven targets from lo (2 in; 1 in for a small range) to about 0.85 of the
   maximum, along a squared curve, each snapped to a round number. Python's LEVELS_IN (scripts/maps/regional_app.py) stays fixed:
   the app does not read the levels the build writes. */
export const ROUND_IN = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 24, 30, 40, 48, 60, 72, 96, 120, 144, 192, 240, 300, 360, 480, 600];
export function dataLevels(maxIn) {
  if (!(maxIn > 1) || !Number.isFinite(maxIn)) return LEVELS_IN;
  const lo = maxIn > 10 ? 2 : 1, n = BAND.length;
  const all = ROUND_IN.filter((v) => v >= lo && v < maxIn);
  if (all.length <= n) return all;
  const usable = all.filter((v) => v <= 0.85 * maxIn), hi = usable.at(-1);
  if (usable.length <= n) return usable;
  const out = [];
  let prev = -1;
  for (let i = 0; i < n; i++) {
    const t = lo + (hi - lo) * (i / (n - 1)) ** 2;
    let best = prev + 1;
    for (let k = best + 1; k <= usable.length - (n - i); k++) if (Math.abs(Math.log(usable[k] / t)) < Math.abs(Math.log(usable[best] / t))) best = k;
    out.push(usable[best]);
    prev = best;
  }
  return out;
}
/* One scale per geographic area, so the same blue is the same snow on every tab and picture of it (Brian, 2026-12-28), spread over
   what that area ends on: 2 in first, so every day with snow is coloured, one step halfway, then five even steps.
   Null (dataLevels) when too much of the area is bare to spread. */
export function closeLevels(low, maxIn) {
  const under = (v) => ROUND_IN.filter((r) => r <= v).at(-1);
  const lo = under(low);
  if (!(maxIn > 10) || !(lo >= 4)) return null;
  const step = ROUND_IN.find((r) => r >= (maxIn - lo) / 5) ?? ROUND_IN.at(-1);
  const half = under(lo / 2);
  return [...new Set([LEVELS_IN[0], half, lo, ...[1, 2, 3, 4].map((i) => lo + step * i)])].filter((v) => v < maxIn);
}
/** The value 1 cell in 20 falls under: one low pixel does not decide the scale. */
export const lowIn = (F) => Float64Array.from(F).sort()[Math.floor(F.length / 20)];
/** finals: every open scene's last-day field in the area; maxIn: the most any day of it draws. */
export function areaLevels(finals, maxIn) {
  const all = new Float64Array(finals.reduce((n, F) => n + F.length, 0));
  finals.reduce((at, F) => { all.set(F, at); return at + F.length; }, 0);
  return closeLevels(lowIn(all), maxIn) ?? dataLevels(maxIn);
}
/** The fill for level t of a scale: the same seven blues, lightest to deepest, spread over however many levels the scale has. LEVELS_IN itself (the twin tests) maps one to one. */
export const bandFill = (scale, t) => (scale === LEVELS_IN ? BAND[LEVELS_IN.indexOf(t)]
  : BAND[Math.round((scale.indexOf(t) * (BAND.length - 1)) / Math.max(1, scale.length - 1))]);
export const LINE = "#0d3fb0";                 // contours: stroke #0d3fb0 at 75 %, 0.77 px (Figma 4271:522)
/* Brian's smooth legend ramp (Figma 4261:529). Not drawn since 2026-12-23: with uneven levels the legend is one swatch per level. */
export const LEGEND_RAMP = "linear-gradient(90deg, #d0dded 0%, #acc3df 25%, #6f99d9 50%, #5781cf 75%, #425797 100%)";
/* One string: final wording is Brian's (Figma 4281:897 had a date in it; the brief dropped it). */
export const STILL_CAPTION = "Snowfall by terrain · NOAA NBM, Tabulator terrain-adjusted";
export const LEGEND_SOURCE = "NOAA NBM • Tabulator terrain-adjusted";
/* A scene with ONE chip (the Cascades and the Coast Mountains get a scene per resort; Brian, 2026-12-07) has a single anchor: the blend's
   number at that resort. The pattern around it is NBM's, shaped by the terrain, and nothing checks it (no second resort, no station in
   the frame), so the caption says so. Two or more chips keep the standard wording (the Wasatch text is unchanged). */
export const isSingleAnchor = (cfg) => (cfg?.chips ?? []).length === 1;
/* `unscored` (snowLevel "unscored", see regionGate): the region's own plain-words line (UNSCORED_NOTE) says the pattern is unchecked, so the
   one-resort wording drops its own "not scored" tail instead of saying it twice. A region that is not unscored gets today's words, byte for byte. */
export const stillCaption = (cfg, unscored = false) => (isSingleAnchor(cfg)
  ? `Snowfall pattern around ${cfg.chips[0].name} · NOAA NBM, Tabulator terrain-adjusted · anchored to one forecast${unscored ? "" : ", pattern not scored"}`
  : STILL_CAPTION);
/** The extra line under the fullscreen legend for a single-anchor scene, else null. */
export const legendNote = (cfg, unscored = false) => (isSingleAnchor(cfg)
  ? (unscored ? `Pattern around ${cfg.chips[0].name}: NBM + terrain, one anchor`   /* short enough for one line on every phone (2026-12-22) */
    : `Pattern around ${cfg.chips[0].name}: NBM and terrain, anchored to one forecast, not scored`) : null);
/** Plain words for a region launched before its pattern was checked (snowLevel "unscored"); shown on the still, in the sheet slot and in fullscreen. */
export const UNSCORED_NOTE = "Pattern not yet checked against stations";

/* Fullscreen legend height (Brian, real iPhone, 2026-12-22): the card is anchored to the bottom, so a footnote that wraps on one tab and
   not on the next made the card, and the tab strip above it, jump. The component now puts every tab's note lines in one grid cell (only
   this tab's is seen), so the block is as tall as the longest at whatever the text size, and the label band is measured from the tabs as
   drawn, not estimated. */
export const SAFE_GAP = 34;   // px between the tab strip and the lowest label (the old fixed 190 less the 156 px the stack took at 402)
/** Where the labels' safe band ends, in px up from the frame's bottom: the tab strip's top as drawn (home-indicator inset, text size and note
 *  lines all included) plus the gap. `frameBottom`, `stackTop` = their viewport y. A non-finite reading gives the old fixed 190. */
export const bandBottom = (frameBottom, stackTop, gap = SAFE_GAP) => (Number.isFinite(frameBottom) && Number.isFinite(stackTop) && frameBottom > stackTop ? frameBottom - stackTop + gap : 190);

/** Where the picture's top sits when the frame is shorter than the cover picture (a phone with browser toolbars): centred, unless that puts a
 *  resort dot under the tab strip, then lifted just enough to clear it (never past the picture's own edge, never a dot under the header).
 *  `dotsY` = dot y from the picture's top; `oyCentre` = the centred top (<= 0); `bandY` = where the label band ends (frame y); `minOy` = lowest
 *  allowed top (frame height - picture height). With no slack (minOy >= 0 or a tall phone) it returns oyCentre unchanged. */
export const HOME_DOT_ROOM = 14, HOME_TOP = 60;
export function homeTop(dotsY, oyCentre, bandY, minOy, room = HOME_DOT_ROOM) {
  if (!dotsY.length || !(minOy < 0)) return oyCentre;
  const need = bandY + room - Math.max(...dotsY);          // the top that puts the lowest dot just above the tab strip
  if (oyCentre <= need) return oyCentre;                    // already clear: the centred view, unchanged
  const oy = Math.max(need, HOME_TOP - Math.min(...dotsY)); // the header wins if the top dot would go under it
  return Math.max(minOy, Math.min(0, Math.min(oyCentre, oy)));
}

export const CHIP_FS = 13, CHIP_DX = 5.4, CHIP_DY = -5.4, CHIP_H = 16, CHIP_CHAR = 0.55, DOT_R = 3.4;
export const NUM_FS = 9.63, NUM_PAD = 3.5, NUM_MIN_LEN = 60, NUM_PER_LEVEL = 3;
const NUM_FRACS = [0.5, 0.3, 0.7, 0.15, 0.85];
const LADDER = [[1, 0], [-1, 0], [1, -14], [-1, -14], [1, 14], [-1, 14], [1, -28], [-1, -28], [1, 28], [-1, 28]];

export const polyLen = (p) => { let s = 0; for (let i = 2; i < p.length; i += 2) s += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]); return s; };
export const estWidth = (text, fs) => CHIP_CHAR * fs * text.length;
const hit = (a, b, pad) => !(a[2] + pad <= b[0] || a[0] - pad >= b[2] || a[3] + pad <= b[1] || a[1] - pad >= b[3]);

/** Bands and lines in screen px (k = screen px per field cell). */
export function drawGeometry(F, gw, gh, k, scale = LEVELS_IN) {
  let mx = -Infinity;
  for (let p = 0; p < F.length; p++) if (F[p] > mx) mx = F[p];
  const levels = scale.filter((l) => l < mx);
  const ws = workspace(gw, gh);
  const bands = {}, lines = {};
  for (const t of levels) {
    const rings = contourRings(F, gw, gh, t, ws);
    bands[t] = rings.map((r) => simplify(r).map((v) => v * k));
    lines[t] = rings.flatMap((r) => splitAtFrame(r, gw, gh)).filter((p) => p.length >= 8).map((p) => simplify(p).map((v) => v * k));
  }
  return { levels, bands, lines, maxIn: mx, scale };
}

/** What a still draws over its own square crop (top y0), in picture units: the play button and, on a loop, the day pill.
 *  Sized for the narrowest phone; a label placed clear of these is clear on every width. */
export const stillKeepOut = (fw, y0, loop) => [[fw - 44, y0 + fw - 44, fw, y0 + fw], ...(loop ? [[0, y0, 118, y0 + 43]] : [])];

/** chips [{ id, label, x, y }] dot centres (screen px), bounds [x0, y0, x1, y1]. Returns { placed: [{ id, x, y, anchor, box }], ok }. */
export function layoutChips(chips, bounds, fs = CHIP_FS, avoid = []) {
  const k = fs / CHIP_FS;
  const dots = chips.map((c) => [c.x - DOT_R - 1, c.y - DOT_R - 1, c.x + DOT_R + 1, c.y + DOT_R + 1]);
  const boxes = [], placed = [];
  let ok = true;
  /* Second pass (2026-12-27): on a 430-wide phone the picture is cropped at the sides, so a dot can sit past the side margin; its label
     may then end right beside the dot instead of being pushed off the screen. Only x is relaxed: never under the header or the card. */
  chips.forEach((c, i) => {
    const w = estWidth(c.label, fs);
    let pick = null;
    const wide = [Math.min(bounds[0], c.x), bounds[1], Math.max(bounds[2], c.x), bounds[3]];
    for (const [side, dy, b] of [...LADDER.map((l) => [...l, bounds]), ...LADDER.map((l) => [...l, wide])]) {
      const ty = c.y + (CHIP_DY + dy) * k;
      let tx, box;
      if (side > 0) { tx = c.x + CHIP_DX * k; box = [tx, ty - (CHIP_H * k) / 2, tx + w, ty + (CHIP_H * k) / 2]; }
      else { tx = c.x - CHIP_DX * k; box = [tx - w, ty - (CHIP_H * k) / 2, tx, ty + (CHIP_H * k) / 2]; }
      if (box[0] < b[0] || box[2] > b[2] || box[1] < b[1] || box[3] > b[3]) continue;
      if (boxes.some((o) => hit(box, o, 1)) || avoid.some((o) => hit(box, o, 1)) || dots.some((d, q) => q !== i && hit(box, d, 1))) continue;
      pick = { id: c.id, x: tx, y: ty, anchor: side > 0 ? "start" : "end", box };
      break;
    }
    if (!pick) {
      ok = false;
      const tx = c.x + CHIP_DX * k, ty = c.y + CHIP_DY * k;
      pick = { id: c.id, x: tx, y: ty, anchor: "start", box: [tx, ty - (CHIP_H * k) / 2, tx + w, ty + (CHIP_H * k) / 2] };
    }
    boxes.push(pick.box);
    placed.push(pick);
  });
  return { placed, ok };
}

/** The square still's crop of a taller scene: y of its top, centred on the dots and their labels, never past the picture's edges. */
export function stillCrop(placed, chips, fw, fh) {
  const ys = placed.flatMap((p) => [p.box[1], p.box[3]]).concat(chips.map((c) => c.y));
  return Math.max(0, Math.min(fh - fw, (Math.min(...ys) + Math.max(...ys)) / 2 - fw / 2));
}

/** Contour numbers inside the SAFE BAND, clear of `taken` boxes and of each other. */
export function layoutNumbers(lines, taken0, bounds, fs = NUM_FS, minLen = NUM_MIN_LEN) {
  const taken = taken0.map((b) => [...b]);
  const out = [];
  const levels = Object.keys(lines).map(Number).sort((a, b) => a - b);
  for (const lv of levels) {
    const polys = [...lines[lv]].map((p) => ({ p, len: polyLen(p) })).sort((a, b) => b.len - a.len);
    let n = 0;
    for (const { p, len } of polys) {
      if (n >= NUM_PER_LEVEL || len < minLen) break;
      const np = p.length / 2;
      const tw = 0.6 * fs * String(lv).length + fs * 0.5;
      for (const fr of NUM_FRACS) {
        const q = Math.trunc(np * fr);
        const x = p[2 * q], y = p[2 * q + 1];
        const b = [x - tw / 2, y - fs * 0.55, x + tw / 2, y + fs * 0.55];
        if (!(bounds[0] < b[0] && b[2] < bounds[2] && bounds[1] < b[1] && b[3] < bounds[3])) continue;
        if (taken.some((t) => hit(b, t, NUM_PAD))) continue;
        taken.push(b);
        out.push({ level: lv, text: `${lv}"`, x, y });
        n++;
        break;
      }
    }
  }
  return out;
}

/** The chip's words: resort and the blend's running total, rounded half up (regional_app.chip_label). */
export const chipLabel = (name, totalIn) => `${name} ${Math.floor(totalIn + 0.5)}"`;

/** One day, everything to draw, at k screen px per field cell with the frame's origin at (ox, oy). */
export function sceneDrawing(L, F, totalsIn, k, bounds, ox = 0, oy = 0) {
  const geo = drawGeometry(F, L.gw, L.gh, k);
  if (ox || oy) {
    const sh = (a) => a.map((v, i) => v + (i % 2 ? oy : ox));
    for (const t of geo.levels) { geo.bands[t] = geo.bands[t].map(sh); geo.lines[t] = geo.lines[t].map(sh); }
  }
  const chips = L.resorts.map((r, i) => ({ id: r.id, label: chipLabel(r.name, totalsIn[i]), x: ox + (r.chip[1] + 0.5) * k, y: oy + (r.chip[0] + 0.5) * k }));
  const { placed, ok } = layoutChips(chips, bounds);
  const taken = [...placed.map((p) => p.box), ...chips.map((c) => [c.x - DOT_R, c.y - DOT_R, c.x + DOT_R, c.y + DOT_R])];
  const numbers = layoutNumbers(geo.lines, taken, bounds);
  return { ...geo, chips, placed, layoutOk: ok, numbers };
}

/** SVG path data for rings (closed) or polylines (open). */
export function pathData(polys, close) {
  let s = "";
  for (const q of polys) {
    for (let i = 0; i < q.length; i += 2) s += `${i ? "L" : (s ? " M" : "M")}${q[i].toFixed(1)},${q[i + 1].toFixed(1)}`;
    if (close) s += "Z";
  }
  return s;
}

/** Band paths: the area between level i and level i+1, evenodd, each in its own colour. */
export function bandPaths(geo) {
  return geo.levels.map((t, i) => {
    const next = geo.levels[i + 1];
    return { level: t, fill: bandFill(geo.scale ?? LEVELS_IN, t), d: pathData([...geo.bands[t], ...(next != null ? geo.bands[next] : [])], true) };
  }).filter((b) => b.d);
}

/* ------------------------------------------------------------------ the checks that decide whether the map is shown */
export const MAX_NBM_AGE_H = 30;               // = the terrain map's rule (TerrainMap.jsx)
/* The sheet the phone holds and the map's grids can be one hourly run apart; the map is drawn from the SHEET's numbers (the chips and
   running totals) and the scale gate in regionalField refuses a field that would have to be stretched out of shape, so a small
   disagreement is safe to draw and a scene should not vanish for it. A day may differ by this much (the larger of the two); beyond it
   the grids are from a different forecast and the scene is held back (and re-fetched, see useRegionalMap). Was 0.05 cm, which
   dropped a scene whenever the sheet was an hour newer than the grids (2026-12-02/06). */
export const MATCH_ABS_CM = 3, MATCH_REL = 0.3;
/* The snow line is an integer in the blend and in the map; one metre of slack covers nothing but float noise. */
export const LINE_MATCH_M = 1;
export const dayMatches = (s, m) => typeof m === "number" && Number.isFinite(m) && Math.abs(s - m) <= Math.max(MATCH_ABS_CM, MATCH_REL * Math.max(s, m));
/* Which ranges get a map (claude/regional-map-range-rule-2026-12-06.md): a range is shown only when its snowiest resort gets at least
   this much over the window (running total through the last day, inches). Below it the map would be one pale band on the 2-32 in scale. */
export const MIN_PEAK_IN = 4;
export const peakIn = (win) => Math.max(0, ...(win?.totals?.at(-1) ?? [0]));
/* The grids are built for one frame (scenes.json bbox_lonlat). After a scene is re-framed the app and its relief go live before the next
   grid build does: old grids on the new relief would put every band and number in the wrong place, so they are refused until rebuilt. */
export const FRAME_TOL_DEG = 1e-5;
export function frameProblem(cfg, L) {
  const a = cfg?.bbox_lonlat, b = L?.bbox_lonlat;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return "the map's frame cannot be checked (no bounding box)";
  return a.every((v, i) => Math.abs(v - b[i]) <= FRAME_TOL_DEG) ? null : "the grids are for the map's old frame (not rebuilt yet)";
}
/* Scene shape (Brian, 2026-12-07: frames up to 100 km tall; a scene needs 1+ resort, and a one-resort scene is the Cascades' and Coast Mountains' answer to the 100 km cap). A bigger frame keeps the same
   terrain detail (the relief is rendered for the frame) and gets more forecast cells, not fewer; what it costs is pin spacing on the
   phone, so every pair of resort dots must stay at least MIN_DOT_GAP_CSS apart on the 402 x 874 frame. A scene that breaks either is
   left out, loudly: it is a config mistake, never a quiet range. */
export const MAX_FRAME_M = 100000;
export const MIN_DOT_GAP_CSS = 24;
export function sceneShapeProblem(cfg) {
  const fm = cfg?.frame_m;
  if (!Array.isArray(fm) || fm.length !== 2 || !fm.every((v) => Number.isFinite(v) && v > 0)) return `${cfg?.id}: no frame size`;
  if (Math.max(...fm) > MAX_FRAME_M) return `${cfg.id}: frame ${Math.round(Math.max(...fm) / 1000)} km is over the ${MAX_FRAME_M / 1000} km limit`;
  if (!Array.isArray(cfg.chips) || cfg.chips.length < 1) return `${cfg.id}: no resort in the scene`;     // 1+ resort per scene (Brian, 2026-12-07)
  const dots = (cfg.chips ?? []).map((c) => c.dot_css);
  for (let a = 0; a < dots.length; a++) for (let b = a + 1; b < dots.length; b++) {
    const g = Math.hypot(dots[a][0] - dots[b][0], dots[a][1] - dots[b][1]);
    if (g < MIN_DOT_GAP_CSS) return `${cfg.id}: ${cfg.chips[a].id} and ${cfg.chips[b].id} are ${g.toFixed(0)} px apart (min ${MIN_DOT_GAP_CSS})`;
  }
  return null;
}
/* The snow-level gate (Brian, 2026-12-07). A rain-mixed range (Tahoe, Cascades, Coast Mountains) gets a map only after its snow-level
   check has passed; until then it is OFF everywhere (read-out and range sheet), with no "estimated" note. scenes.json carries it per
   region as `snowLevel`: "n/a" (cold range, no check needed), "passed" (the check passed), "unscored" (open to everyone, labelled not yet checked), "pending" (preview only) or "failed" (off). Anything else,
   or a missing field, is off too: a range never gets a map by accident. Turning a range on is one line in scenes.json. */
/* "unscored" (2026-12-21): open for EVERYONE under every other rule (shape, sheet match, NBM line parity, 4 in peak, 30 h), and every map of it
   carries UNSCORED_NOTE. Reverting the region to "pending" in scenes.json restores the preview-only behaviour exactly. */
export const SNOW_LEVEL_OPEN = ["passed", "n/a", "unscored"];
/** True for a region that is open but carries the "not yet checked" words. */
export const isUnscoredRegion = (rg) => rg?.snowLevel === "unscored";
/* The preview switch (radar.regionalPreview, 2026-12-21): on ONE phone, a "pending" range is treated as open so Brian can see it before
   its check passes. Only "pending": a "failed" range, or a missing or nonsense setting, stays off even in preview. Every other rule
   (shape, sheet match, 30 h, the 4 in range rule) applies unchanged; the previewed map carries PREVIEW_CAPTION. */
export const PREVIEW_CAPTION = "Preview, not scored: rain/snow line unverified";
/** True when this range is shown only because this phone has the preview on. */
export const isPreviewRegion = (rg, preview = false) => !!preview && rg?.snowLevel === "pending";
export function regionGate(rg, { preview = false } = {}) {
  const v = rg?.snowLevel;
  if (SNOW_LEVEL_OPEN.includes(v) || isPreviewRegion(rg, preview)) return null;
  const why = v === "pending" ? "the snow-level check has not passed yet"
    : v === "failed" ? "the snow-level check failed"
    : `no valid snowLevel setting (${JSON.stringify(v ?? null)})`;
  return { state: "off-pending", note: `${rg?.title ?? "region"}: map off, ${why}` };
}
/** The scenes of the regions that are not gated off (the only ones the app fetches or draws). */
export function openScenes(cfg, { preview = false, wide = true, sheet = false } = {}) {
  const regions = cfg?.regions ?? {};
  const regionOf = (s) => s.region ?? Object.keys(regions).find((k) => (regions[k].scenes ?? []).includes(s.id));
  return (cfg?.scenes ?? []).filter((s) => (wide || !s.stillOnly) && (sheet || !regions[regionOf(s)]?.sheetOf) && !regionGate(regions[regionOf(s)], { preview }));
}
/** The range's all-mountain picture (region "wideStill", switch radar.regionalWideStill): { scene } when it can be drawn, else
 *  { problem } and the range keeps its own still. It must cover the same days as that still. `scenes` = the loaded scenes
 *  ({ cfg, win?, problem? }); `bad` = { id: reason } for a scene whose field could not be drawn. null: the range has none. */
export function pickWideStill(rg, scenes, still, bad = {}) {
  if (!rg?.wideStill) return null;
  const s = scenes.find((x) => x.cfg.id === rg.wideStill);
  if (!s) return { problem: `${rg.wideStill}: not in the scene list` };
  const problem = s.win ? bad[s.cfg.id] : s.problem;
  if (problem) return { problem: `${s.cfg.tab}: ${problem}` };
  if (s.win.dates.join() !== still.win.dates.join()) return { problem: `${s.cfg.tab}: its days ${s.win.dates.join(" ")} are not the maps' days ${still.win.dates.join(" ")}` };
  return { scene: s };
}
/* Pictures of a range's own sheet (no switch: Brian, 2026-12-24: "the Sierra" gets two). A region with
   `sheetOf` is drawn only on that range's sheet, never in the read-out (it has no readoutKey); `alsoIn` names a second sheet that
   shows it too (the Rockies' parts on the whole range's sheet, radar.rockiesParts off). `fallback` names a region whose
   picture stands in while this one's own wide picture cannot be drawn (Tahoe's, until Bear Valley has a forecast). */
/** For each sheetOf region, which ready region supplies its picture: { [rid]: sourceRid }. A region with neither is left out. */
export function sheetSources(regions) {
  const out = {};
  for (const [rid, r] of Object.entries(regions)) {
    if (!r.region?.sheetOf) continue;
    const own = r.state === "ready", fb = r.region.fallback;
    if (own && (r.poster || !fb)) out[rid] = rid;
    else if (fb && regions[fb]?.state === "ready") out[rid] = fb;
    else if (own) out[rid] = rid;
  }
  return out;
}
/** The still of a range, which is also the scene its loop plays and fullscreen opens on: among the open scenes, the one holding the
 *  range's top resort (biggest total over the window; Brian, 2026-12-23). A tie, or no totals: the named scene, then the range's
 *  own order. `good` = the open scenes ({ cfg: { id }, win? }). */
export function pickStill(rg, good) {
  const order = [rg.still, ...(rg.scenes ?? [])];
  const open = order.map((id) => good.find((s) => s.cfg.id === id)).filter(Boolean);
  return open.reduce((best, s) => (peakIn(s.win) > peakIn(best.win) ? s : best), open[0]);
}
export const MAX_DAYS = 5;                     // the card's player row holds five day pills (Figma 4261:535)
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const shortDay = (iso) => { const [, m, d] = iso.split("-").map(Number); return `${MON[m - 1]} ${d}`; };
export const rangeText = (a, b) => {
  const x = shortDay(a), y = shortDay(b);
  if (a === b) return x;
  return x.slice(0, 3) === y.slice(0, 3) ? `${x}–${y.slice(4)}` : `${x}–${y}`;
};

/** The window the phone can show, or { problem }. L = the scene's live json; sheets = { [resortId]: resort as the app has it
 *  (after dropPast + applySnowfall) }. The map's days must be the sheet's own days (from the sheet's first day, at most
 *  MAX_DAYS), every chip's per-day blend snow must agree with the sheet's (dayMatches), the sheet must be showing OUR forecast,
 *  and the NBM run must be under MAX_NBM_AGE_H old. */
export function sceneWindow(L, sheets, now = Date.now()) {
  if (!L || !Array.isArray(L.dates) || !L.dates.length || !Array.isArray(L.resorts) || !L.resorts.length) return { problem: "the map's index is incomplete" };
  const cyc = new Date(L.nbm_cycle).getTime();
  if (!(cyc > 0)) return { problem: "the map has no NBM run time" };
  const age = (now - cyc) / 3.6e6;
  if (age > MAX_NBM_AGE_H) return { problem: `the NBM run is ${age.toFixed(1)} h old (limit ${MAX_NBM_AGE_H} h)` };
  /* A viewer west of the resorts can still be on yesterday after the map's build has dropped that day. When the map starts on
     today at the resorts, sheet days before that are over and are ignored; a map starting on any other day is judged as before. */
  const over = L.tz && L.dates[0] === new Intl.DateTimeFormat("en-CA", { timeZone: L.tz }).format(now) ? L.dates[0] : "";
  let first = null, days = null;
  for (const r of L.resorts) {
    const sh = sheets?.[r.id];
    if (!sh) return { problem: `${r.id}: no sheet` };
    if (sh.snowfall !== "tabulator") return { problem: `${r.id}: the sheet is not showing the Tabulator blend` };
    const sd = (sh.days ?? []).filter((d) => !d.projected && d.date >= over);
    if (!sd.length) return { problem: `${r.id}: the sheet has no days` };
    if (first == null) first = sd[0].date;
    if (sd[0].date !== first) return { problem: `${r.id}: its sheet starts ${sd[0].date}, another ${first}` };
    const j = L.dates.indexOf(first);
    if (j < 0) return { problem: `the map's days ${L.dates[0]}..${L.dates.at(-1)} do not include the sheet's first day ${first} (stale)` };
    const n = Math.min(MAX_DAYS, L.dates.length - j, sd.length);
    if (n < 1) return { problem: "no day in common" };
    days = days == null ? n : Math.min(days, n);
  }
  const j = L.dates.indexOf(first);
  const dates = L.dates.slice(j, j + days);
  const cm = L.resorts.map((r) => {
    const byDate = new Map((sheets[r.id].days ?? []).map((d) => [d.date, d.snow]));
    return dates.map((d, q) => {
      const s = byDate.get(d), m = r.day_cm?.[j + q];
      if (typeof s !== "number" || !Number.isFinite(s)) return { bad: `${r.id}: the sheet has no snow for ${d}` };
      if (!dayMatches(s, m)) return { bad: `${r.id} ${d}: the map was built from ${m} cm, the sheet shows ${s} cm` };
      return s;
    });
  });
  for (const row of cm) for (const v of row) if (v?.bad) return { problem: v.bad };
  /* The rain/snow line the map drew must be the line the sheet used (NBM's, or the 2 °C fallback). A chip that carries a line
     (prof.snow_line_m: the resorts NBM's line covers) is checked day by day against the sheet's own nbmLine / snowSrc; a difference
     drops the scene, loudly, never draws it. A chip-day on the 2 °C fallback also hides the scene. A chip without prof.snow_line_m is checked only against a sheet that has none (the Wasatch); a sheet line with no map line hides the scene. */
  for (const r of L.resorts) {
    const ln = r.prof?.snow_line_m, src = r.prof?.line_src;
    const byDate = new Map((sheets[r.id].days ?? []).map((d) => [d.date, d]));
    if (!ln) {
      /* Fail closed: a chip with no line is fine only when the sheet has none either (the Wasatch, or the line switch off). A sheet
         day that carries a line the map cannot be compared with (a map built before the line existed) hides the scene. */
      const held = dates.find((d) => typeof byDate.get(d)?.snowSrc === "string");
      if (held) return { problem: `${r.id} ${held}: the sheet has a snow line (from "${byDate.get(held).snowSrc}") but the map was built without one, so they cannot be compared` };
      continue;
    }
    for (const d of dates) {
      const sd = byDate.get(d), ml = ln[d], ms = src?.[d];
      if (ms === undefined || !(d in ln)) return { problem: `${r.id} ${d}: the map has no snow line for this day` };
      if (sd.snowSrc !== ms) return { problem: `${r.id} ${d}: the map's snow line is from "${ms}", the sheet's from "${sd.snowSrc ?? "nothing"}"` };
      const sl = typeof sd.nbmLine === "number" ? sd.nbmLine : null;   // a "2c" day may carry a numeric line: it is recorded and compared, not drawn
      if ((ml === null) !== (sl === null) || (ml !== null && Math.abs(ml - sl) > LINE_MATCH_M))
        return { problem: `${r.id} ${d}: the map's snow line is ${ml ?? "none"} m, the sheet's ${sl ?? "none"} m` };
      if (ms === "nbm" && ml === null) return { problem: `${r.id} ${d}: the sheet says NBM's snow line but there is none; not drawing the 2 C rule in its place` };
      if (ms === "2c-fallback") return { problem: `${r.id} ${d}: NBM has no snow line for this day (the sheet is on the 2 C rule); the map is hidden, not drawn on a different line` };
    }
  }
  /* running totals per day, inches, from the SHEET's numbers */
  const totals = dates.map((_, q) => cm.map((row) => row.slice(0, q + 1).reduce((s, v) => s + v, 0) / CM_PER_IN));
  return { j, dates, totals };
}
