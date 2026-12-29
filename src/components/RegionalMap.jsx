import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  bandPaths, pathData, layoutChips, layoutNumbers, chipLabel, shortDay, rangeText, stillKeepOut,
  LINE, bandFill, LEGEND_SOURCE, stillCaption, legendNote, UNSCORED_NOTE, isUnscoredRegion, bandBottom, homeTop, stillCrop, CHIP_FS, NUM_FS, DOT_R,
} from "../lib/regionalDraw.js";
import { clampView, zoomAt, panBy, pinchStep, doubleTapTarget } from "../lib/panzoom.js";

/* The regional snowfall map (switch radar.regionalMap), built to Brian's Figma (file bVflJsT7BKiMyMFNddfyQi, page 3):
   4281:705  the still under the Wasatch read-out: square, full content width, no rounded corners, a black play button
             bottom right, a caption under it. A tap opens the fullscreen view, playing. Since 2026-12-23 (Brian) the first
             read-out range with a map plays inline like a gif, with the day and a legend; this replaces "it never animates".
   4261:516 / 4261:552  the fullscreen view: full-bleed map, title + close + scene dots on top, scene tabs and a card with the
             player (play / pause + day pills) and the legend at the bottom. Each scene loops its own days; a tab switches
             scene; nothing jumps between scenes by itself.
   Bands and contour lines are vectors over the static relief; chip labels and contour numbers are laid out at a FIXED type size
   (lib/regionalDraw.js, twin-tested against scripts/maps/regional_app.py). Numbers are the Tabulator blend's, nothing else. */

const W = 402, H = 874;                          // the reference frame (css px)
const SAFE = { top: 72, bottom: 190, side: 16 };   // header + dots above, tabs + card below (Figma safe zones); the fullscreen bottom is measured, see bandBottom
const STEP_MS = 700, HOLD_MS = 1400;             // per day; the last day holds (Figma is silent: chosen, see the state doc)
const INK = "#2b2f33";

/* Exact Figma vectors (3 decimals): play 4278:474 and pause 4278:466 ("note the icon change"), the still's play glyph 4278:452,
   close 4261:521 (16 x 16, drawn at 8,8 of a 32 box). */
const PLAY = "M 18 0 C 14.44 0 10.96 1.056 8 3.034 C 5.04 5.011 2.733 7.823 1.37 11.112 C 0.008 14.401 -0.349 18.02 0.346 21.512 C 1.04 25.003 2.755 28.211 5.272 30.728 C 7.789 33.245 10.997 34.96 14.488 35.654 C 17.98 36.349 21.599 35.992 24.888 34.63 C 28.177 33.267 30.989 30.96 32.966 28 C 34.944 25.04 36 21.56 36 18 C 36 13.226 34.104 8.648 30.728 5.272 C 27.352 1.896 22.774 0 18 0 Z M 27.575 19.15 L 12.147 26.864 C 11.951 26.962 11.733 27.009 11.514 26.999 C 11.295 26.989 11.082 26.923 10.895 26.808 C 10.709 26.693 10.555 26.532 10.448 26.34 C 10.342 26.149 10.286 25.933 10.286 25.714 L 10.286 10.286 C 10.286 10.067 10.342 9.851 10.448 9.66 C 10.555 9.468 10.709 9.307 10.895 9.192 C 11.082 9.077 11.295 9.011 11.514 9.001 C 11.733 8.991 11.951 9.038 12.147 9.136 L 27.575 16.85 C 27.789 16.957 27.968 17.121 28.094 17.324 C 28.22 17.527 28.286 17.761 28.286 18 C 28.286 18.239 28.22 18.473 28.094 18.676 C 27.968 18.879 27.789 19.043 27.575 19.15 Z";
const PAUSE = "M 18 0 C 14.44 0 10.96 1.056 8 3.034 C 5.04 5.011 2.733 7.823 1.37 11.112 C 0.008 14.401 -0.349 18.02 0.346 21.512 C 1.04 25.003 2.755 28.211 5.272 30.728 C 7.789 33.245 10.997 34.96 14.488 35.654 C 17.98 36.349 21.599 35.992 24.888 34.63 C 28.177 33.267 30.989 30.96 32.966 28 C 34.944 25.04 36 21.56 36 18 C 36 13.226 34.104 8.648 30.728 5.272 C 27.352 1.896 22.774 0 18 0 Z M 15.429 25.714 L 12.857 25.714 L 12.857 10.286 L 15.429 10.286 L 15.429 25.714 Z M 23.143 25.714 L 20.571 25.714 L 20.571 10.286 L 23.143 10.286 L 23.143 25.714 Z";
const STILL_PLAY = "M 0.545 13.091 C 0.401 13.091 0.262 13.033 0.16 12.931 C 0.057 12.829 0 12.69 0 12.545 L 0 0.545 C 0 0.451 0.025 0.358 0.072 0.275 C 0.119 0.193 0.186 0.124 0.268 0.076 C 0.349 0.028 0.442 0.002 0.537 0 C 0.632 -0.001 0.725 0.022 0.808 0.068 L 11.717 6.068 C 11.803 6.115 11.874 6.184 11.924 6.268 C 11.974 6.352 12 6.448 12 6.545 C 12 6.643 11.974 6.739 11.924 6.823 C 11.874 6.907 11.803 6.976 11.717 7.023 L 0.808 13.023 C 0.728 13.068 0.637 13.091 0.545 13.091 Z";
const CLOSE = "M 9.414 8 L 16 1.414 L 14.586 0 L 8 6.586 L 1.414 0 L 0 1.414 L 6.586 8 L 0 14.586 L 1.414 16 L 8 9.414 L 14.586 16 L 16 14.586 L 9.414 8 Z";

/* ---------------------------------------------------------------- shared pieces */
/* One swatch per level with its own value under its left edge. The levels are uneven, so no smooth ramp: it would read as linear. */
function LevelLegend({ levels }) {
  return (
    <div className="rm-levels">
      {levels.map((t, i) => (
        <span key={t}><i style={{ background: bandFill(levels, t) }} /><b>{t}&quot;{i === levels.length - 1 ? "+" : ""}</b></span>
      ))}
    </div>
  );
}

function MapLayers({ geo }) {
  const bands = useMemo(() => bandPaths(geo), [geo]);
  const lines = useMemo(() => geo.levels.map((t) => ({ t, d: pathData(geo.lines[t], false) })).filter((l) => l.d), [geo]);
  return (
    <>
      <g className="rm-bands">{bands.map((b) => <path key={b.level} d={b.d} fill={b.fill} fillRule="evenodd" />)}</g>
      <g fill="none" stroke={LINE} strokeOpacity="0.75" strokeWidth="0.77" strokeLinejoin="round" vectorEffect="non-scaling-stroke">
        {lines.map((l) => <path key={l.t} d={l.d} vectorEffect="non-scaling-stroke" />)}
      </g>
    </>
  );
}

function Labels({ chips, placed, numbers, k = 1 }) {
  return (
    <g fontFamily="Inter, system-ui, sans-serif" fontWeight="700">
      {numbers.map((n, i) => (
        <text key={`n${i}`} x={n.x} y={n.y} fontSize={NUM_FS * k} fill={LINE} textAnchor="middle" dominantBaseline="central"
          stroke="#fff" strokeWidth={1.7 * k} paintOrder="stroke" strokeLinejoin="round">{n.text}</text>
      ))}
      {chips.map((c, i) => (
        <g key={c.id}>
          <circle cx={c.x} cy={c.y} r={DOT_R * k} fill="#fff" stroke={INK} strokeWidth={0.73 * k} />
          <circle cx={c.x} cy={c.y} r={1.2 * k} fill={INK} />
          <text x={placed[i].x} y={placed[i].y} fontSize={CHIP_FS * k} fill={INK} textAnchor={placed[i].anchor} dominantBaseline="central"
            stroke="#fff" strokeWidth={2.17 * k} paintOrder="stroke" strokeLinejoin="round">{c.label}</text>
        </g>
      ))}
    </g>
  );
}

/** Chips and numbers in a given screen space: dots at frame position x sc + offset, type at its fixed size. */
function layout(sc, day, k, ox, oy, bounds, quiet = false, avoid = []) {
  const chips = sc.L.resorts.map((r, i) => ({ id: r.id, label: chipLabel(r.name, day.totals[i]), x: ox + (r.chip[1] + 0.5) * day.k * k, y: oy + (r.chip[0] + 0.5) * day.k * k }));
  const { placed, ok } = layoutChips(chips, bounds, CHIP_FS, avoid);
  if (!ok && !quiet) console.warn(`regional map: ${sc.cfg.id}: a chip label could not be placed clear of the others`);
  const taken = [...placed.map((p) => p.box), ...chips.map((c) => [c.x - DOT_R, c.y - DOT_R, c.x + DOT_R, c.y + DOT_R])];
  const lines = {};
  for (const t of day.geo.levels) lines[t] = day.geo.lines[t].map((p) => p.map((v, i) => (i % 2 ? oy : ox) + v * k));
  return { chips, placed, numbers: layoutNumbers(lines, taken, bounds) };
}

/* ---------------------------------------------------------------- the still (editorial) */
/* The day shown by a still that plays by itself, like a gif. It runs only while on screen; with reduced motion it
   stays on the last day. `off` = a plain still. */
function useLoopDay(on, n, ref) {
  const [q, setQ] = useState(0);
  const [seen, setSeen] = useState(false);
  const [still] = useState(() => !!globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    if (!on || !ref.current) return undefined;
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return undefined; }
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting), { threshold: 0.25 });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [on, ref]);
  useEffect(() => {
    if (!on || still || !seen || n < 2) return undefined;
    const t = setTimeout(() => setQ((v) => (v + 1) % n), q >= n - 1 ? HOLD_MS : STEP_MS);
    return () => clearTimeout(t);
  }, [on, still, seen, n, q]);
  return still ? n - 1 : Math.min(q, n - 1);
}
const weekday = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });

export function RegionalStill({ rm, onOpen, loop = false }) {
  /* rm.poster: the square all-mountain scene, when the range has one and it passed every check; else the range's own still. */
  const sc = rm.poster ?? rm.still, last = rm.poster ? rm.posterDay : rm.stillDay;
  const [fw, fh] = sc.cfg.css ?? [W, H], square = fw === fh;
  const count = sc.win.dates.length;
  const figure = useRef(null);
  const q = useLoopDay(loop, count, figure);
  const frameDay = loop ? rm.day(sc.cfg.id, q) : null;
  const day = frameDay && !frameDay.hidden ? frameDay : last;
  const date = sc.win.dates[day === last ? count - 1 : q];
  /* Square crop of the 402 x 874 frame, centred on the chips and their labels (Figma 4281:836: scene 1 scaled to the width).
     A square scene is the whole picture: no header or card to keep clear of. */
  /* A square picture whose dots may sit near its edges (scenes.json marginCss, the 100 km Sierra frame) lets a label go to 1 px
     of the edge, so it stays beside its dot and clear of its neighbours. */
  const inset = sc.cfg.marginCss != null ? 1 : SAFE.side;
  const bounds = useMemo(() => (square ? [inset, inset, fw - inset, fh - inset] : [SAFE.side, SAFE.top, fw - SAFE.side, fh - SAFE.bottom]), [fw, fh, square, inset]);
  /* The play button and day pill sit over the crop, so the labels are placed twice: once to find the crop, then clear of them. */
  const avoid = useMemo(() => {
    const first = layout(sc, last, 1, 0, 0, bounds, true);
    return stillKeepOut(fw, stillCrop(first.placed, first.chips, fw, fh), loop);
  }, [sc, last, bounds, fw, fh, loop]);
  const lay = useMemo(() => layout(sc, day, 1, 0, 0, bounds, false, avoid), [sc, day, bounds, avoid]);
  /* a loop keeps one crop, the last day's, so the picture never shifts between frames */
  const cropLay = useMemo(() => (loop ? layout(sc, last, 1, 0, 0, bounds, true, avoid) : lay), [loop, sc, last, bounds, lay, avoid]);
  const y0 = useMemo(() => stillCrop(cropLay.placed, cropLay.chips, fw, fh), [cropLay, fw, fh]);
  /* contour numbers that fall inside the crop and clear of the play button */
  const nums = lay.numbers.filter((n) => n.y > y0 + 8 && n.y < y0 + fw - 8 && !(n.x > fw - 56 && n.y > y0 + fw - 56)
    && !(loop && n.x < 130 && n.y < y0 + 48));
  const unscored = isUnscoredRegion(rm.region), cfgs = rm.captionCfgs ?? [sc.cfg];
  const stack = cfgs.some((c) => stillCaption(c, unscored) !== stillCaption(sc.cfg, unscored));   // same words on every scene (Wasatch): plain text, as before
  const n = sc.win.dates.length;
  const label = `${sc.cfg.title}, snowfall ${rangeText(sc.win.dates[0], sc.win.dates[n - 1])}. Play the day-by-day map.`;
  return (
    <figure className="rm-still" ref={figure}>
      <button type="button" className="rm-still-map" onClick={onOpen} aria-label={label}>
        <svg viewBox={`0 ${y0.toFixed(2)} ${fw} ${fw}`} preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
          <image href={rm.relief(sc)} x="0" y="0" width={fw} height={fh} preserveAspectRatio="none" />
          <MapLayers geo={day.geo} />
          <Labels chips={lay.chips} placed={lay.placed} numbers={nums} />
        </svg>
        {/* Figma 4278:446 "maximize 1" with Brian's play glyph (4278:452), 28 x 28, radius 4, 12 from the edges */}
        {loop && <span className="rm-loop-day" aria-hidden="true">{`${weekday(date)} ${shortDay(date)}`}</span>}
        <span className="rm-still-btn" aria-hidden="true">
          <svg viewBox="0 0 28 28"><path d={STILL_PLAY} transform="translate(9 7)" fill="#fff" fillOpacity="0.85" /></svg>
        </span>
      </button>
      {loop && (
        <div className="rm-loop-legend">
          <div className="rmf-lg-h"><b>Running snowfall</b><span>{rangeText(sc.win.dates[0], sc.win.dates[n - 1])}</span></div>
          <LevelLegend levels={day?.geo?.scale ?? rm.levels} />
        </div>
      )}
      <figcaption className="rm-still-cap">
        {/* a range launched before its pattern was checked (snowLevel "unscored") says so, in plain words, as the caption's first line */}
        {!stack && <>{unscored && <span className="rm-unscored-cap">{UNSCORED_NOTE}</span>}{stillCaption(sc.cfg, unscored)}</>}
        {/* Ranges whose scenes have different captions: all of them share one cell, so the figure is as tall as the longest and does not
            change height if a closed scene makes another scene the still (verifier D, 2026-12-22). Only the shown one is seen. */}
        {stack && cfgs.map((c) => (
          <span key={c.id} className={`rm-cap-one${c.id === sc.cfg.id ? "" : " rm-cap-off"}`} aria-hidden={c.id === sc.cfg.id ? undefined : true}>
            {unscored && <span className="rm-unscored-cap">{UNSCORED_NOTE}</span>}
            {stillCaption(c, unscored)}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

/* ---------------------------------------------------------------- fullscreen */
export function RegionalFullscreen({ rm, startScene, onClose }) {
  const [sid, setSid] = useState(startScene ?? rm.still.cfg.id);
  const sc = rm.scenes.find((s) => s.cfg.id === sid) ?? rm.scenes[0];
  const n = sc.win.dates.length;
  const unscored = isUnscoredRegion(rm.region);
  const hasNotes = unscored || rm.scenes.some((s) => legendNote(s.cfg, unscored));
  const bottomEl = useRef(null);
  const [reserve, setReserve] = useState(SAFE.bottom);   // px from the frame's bottom to keep clear: the tabs + card as drawn, plus a gap
  const [q, setQ] = useState(0);
  const [playing, setPlaying] = useState(true);
  const frame = useRef(null);
  const [box, setBox] = useState({ w: W, h: H });
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el) return undefined;
    const read = () => {
      setBox({ w: el.clientWidth || W, h: el.clientHeight || H });
      const b = bottomEl.current;   // measured, so the home-indicator inset, the text size and the note lines are all in it
      if (b) setReserve(bandBottom(el.getBoundingClientRect().bottom, b.getBoundingClientRect().top));
    };
    read();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : null;
    ro?.observe(el);
    if (bottomEl.current) ro?.observe(bottomEl.current);
    window.addEventListener("resize", read);
    return () => { ro?.disconnect(); window.removeEventListener("resize", read); };
  }, []);
  /* Autoplay runs every scene in turn: each plays its days, holds on the last, then the next tab takes over (Brian, 2026-12-03: both
     tabs should autoplay). A single scene just loops. A tapped tab starts at its first day and keeps playing. */
  const ids = rm.scenes.map((x) => x.cfg.id);
  useEffect(() => {
    if (!playing) return undefined;
    const last = q === n - 1;
    const t = setTimeout(() => {
      if (last && ids.length > 1) { setSid(ids[(ids.indexOf(sc.cfg.id) + 1) % ids.length]); setQ(0); setView(null); }
      else setQ((v) => (v + 1) % n);
    }, last ? HOLD_MS : STEP_MS);
    return () => clearTimeout(t);
  }, [playing, q, n, sc, ids.join("|")]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const k = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const day = rm.day(sc.cfg.id, Math.min(q, n - 1));
  const k = Math.max(box.w / W, box.h / H);            // cover
  const ox = (box.w - W * k) / 2, oy = (box.h - H * k) / 2;

  /* Pan and zoom, on the map only. The picture at "cover" is s = 1 (what the view always opened at); lib/panzoom.js keeps it
     covering the frame. `view` null = home. While a finger is down the committed picture is only moved with a CSS transform
     (cheap); labels are laid out again when the gesture ends, so the type stays a fixed size. */
  const g = useMemo(() => ({ vw: box.w, vh: box.h, pw: W * k, ph: H * k }), [box, k]);
  const [view, setView] = useState(null);
  /* The picture's top at home: centred, lifted only when a short frame (browser toolbars) would put a resort dot under the tab strip. */
  const oyHome = useMemo(() => homeTop(sc.L.resorts.map((r) => (r.chip[0] + 0.5) * (day?.k ?? 1) * k), oy, box.h - reserve, box.h - H * k), [sc, day, k, oy, box.h, reserve]);
  const v = useMemo(() => clampView(view ?? { s: 1, x: ox, y: oyHome }, g), [view, ox, oyHome, g]);
  const homeY = useRef(oyHome); homeY.current = oyHome;
  const vRef = useRef(v), gRef = useRef(g), live = useRef(null), svgRef = useRef(null), root = useRef(null), pz = useRef(null);
  vRef.current = v; gRef.current = g;
  useLayoutEffect(() => { if (svgRef.current) svgRef.current.style.transform = ""; live.current = null; }, [v]);
  const home = useCallback(() => ({ s: 1, x: (gRef.current.vw - gRef.current.pw) / 2, y: homeY.current }), []);
  const show = useCallback((nv) => {                   // draw the live view as a transform of the committed one
    live.current = nv;
    const c = vRef.current, r = nv.s / c.s;
    if (svgRef.current) svgRef.current.style.transform = `translate(${nv.x - r * c.x}px, ${nv.y - r * c.y}px) scale(${r})`;
  }, []);
  const commit = useCallback(() => { if (live.current) setView(live.current); }, []);
  const gest = useRef({ ptr: new Map(), last: null, moved: false, tap: null, wheelT: 0 });
  const local = (e) => { const r = pz.current.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const spread = (ps) => { const [a, b] = ps; return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dist: Math.hypot(a.x - b.x, a.y - b.y) }; };
  const onDown = (e) => {
    pz.current.setPointerCapture?.(e.pointerId);
    const G = gest.current, p = local(e);
    G.ptr.set(e.pointerId, p);
    G.last = G.ptr.size === 2 ? spread([...G.ptr.values()]) : null;
    if (G.ptr.size === 1) G.moved = false; else G.moved = true;
    G.t0 = e.timeStamp; G.p0 = p;
  };
  const onMove = (e) => {
    const G = gest.current;
    if (!G.ptr.has(e.pointerId)) return;
    const p = local(e), prev = G.ptr.get(e.pointerId);
    G.ptr.set(e.pointerId, p);
    const cur = live.current ?? vRef.current;
    if (G.ptr.size === 1) {
      if (!G.moved && Math.hypot(p.x - G.p0.x, p.y - G.p0.y) < 6) return;      // a tap, not a drag
      G.moved = true;
      show(panBy(cur, p.x - prev.x, p.y - prev.y, gRef.current));
    } else if (G.ptr.size === 2 && G.last) {
      const now = spread([...G.ptr.values()]);
      show(pinchStep(cur, G.last.mid, G.last.dist, now.mid, now.dist, gRef.current));
      G.last = now;
    }
  };
  const onUp = (e) => {
    const G = gest.current;
    if (!G.ptr.has(e.pointerId)) return;
    const p = G.ptr.get(e.pointerId);
    G.ptr.delete(e.pointerId);
    G.last = G.ptr.size === 2 ? spread([...G.ptr.values()]) : null;
    if (G.ptr.size === 1) G.p0 = [...G.ptr.values()][0];                   // finger lifted mid-pinch: the other keeps panning
    if (G.ptr.size) return;
    if (!G.moved && e.type === "pointerup") {                              // double tap / double click: fit <-> 2.5x
      const T = G.tap;
      if (T && e.timeStamp - T.t < 320 && Math.hypot(p.x - T.x, p.y - T.y) < 30) {
        const c = vRef.current;
        setView(doubleTapTarget(c, 1) === 1 ? home() : zoomAt(c, 2.5, p.x, p.y, gRef.current));
        G.tap = null;
      } else G.tap = { t: e.timeStamp, x: p.x, y: p.y };
    } else commit();
  };
  useEffect(() => {                                     // wheel / trackpad pinch: non-passive so it can stop the page
    const el = pz.current;
    if (!el) return undefined;
    const w = (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const gain = e.ctrlKey ? 0.01 : 0.0018, lines = e.deltaMode === 1 ? 16 : 1;
      const cur = live.current ?? vRef.current;
      show(zoomAt(cur, cur.s * Math.exp(-e.deltaY * lines * gain), e.clientX - r.left, e.clientY - r.top, gRef.current));
      clearTimeout(gest.current.wheelT);
      gest.current.wheelT = setTimeout(commit, 140);
    };
    const G = gest.current;
    el.addEventListener("wheel", w, { passive: false });
    return () => { el.removeEventListener("wheel", w); clearTimeout(G.wheelT); };
  }, [show, commit]);
  useEffect(() => {                                     // Safari's own page pinch fires gesture* events: never let it zoom the page
    const el = root.current;
    if (!el) return undefined;
    const stop = (e) => e.preventDefault();
    const ev = ["gesturestart", "gesturechange", "gestureend"];
    ev.forEach((n) => el.addEventListener(n, stop, { passive: false }));
    return () => ev.forEach((n) => el.removeEventListener(n, stop));
  }, []);

  const lay = useMemo(() => (day && !day.hidden ? layout(sc, day, k * v.s, v.x, v.y, [SAFE.side, SAFE.top, box.w - SAFE.side, box.h - reserve], v.s > 1.001) : null),
    [sc, day, k, v, box, reserve]);
  const pick = (id) => { if (id !== sid) { setSid(id); setQ(0); setView(null); setPlaying(true); } };

  return createPortal(
    <div className="rmf" ref={root} role="dialog" aria-modal="true" aria-label={`${sc.cfg.title}, snowfall map`}>
      <div className="rmf-frame" ref={frame}>
        {day && !day.hidden && lay && (
          <svg className="rmf-map" ref={svgRef} width={box.w} height={box.h} aria-hidden="true" focusable="false">
            <g transform={`translate(${v.x} ${v.y}) scale(${k * v.s})`}>
              <image href={rm.relief(sc)} x="0" y="0" width={W} height={H} preserveAspectRatio="none" />
              <MapLayers geo={day.geo} />
            </g>
            <Labels chips={lay.chips} placed={lay.placed} numbers={lay.numbers} />
          </svg>
        )}
        <div className="rmf-pz" ref={pz} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} aria-hidden="true" />
        <div className="rmf-top">
          <h3>{sc.cfg.title}</h3>
          <button type="button" className="rmf-x" onClick={onClose} aria-label="Close the snowfall map">
            <svg viewBox="0 0 32 32" aria-hidden="true"><path d={CLOSE} transform="translate(8 8)" /></svg>
          </button>
        </div>
        {rm.scenes.length > 1 && (            /* one scene left: no dots, no tab (a scene that cannot be shown leaves no trace) */
          <div className="rmf-dots" aria-hidden="true">
            {rm.scenes.map((s) => <i key={s.cfg.id} className={s.cfg.id === sc.cfg.id ? "on" : ""} />)}
          </div>
        )}
        <div className="rmf-bottom" ref={bottomEl}>
          {rm.scenes.length > 1 && (
            <div className="rmf-tabs" role="tablist">
              {rm.scenes.map((s) => (
                <button key={s.cfg.id} type="button" role="tab" aria-selected={s.cfg.id === sc.cfg.id}
                  className={s.cfg.id === sc.cfg.id ? "on" : ""} onClick={() => pick(s.cfg.id)}>{s.cfg.tab}</button>
              ))}
            </div>
          )}
          <div className="rmf-card">
            <div className="rmf-player">
              <button type="button" className="rmf-pp" onClick={() => setPlaying((p) => !p)} aria-label={playing ? "Pause" : "Play"}>
                <svg viewBox="0 0 36 36" aria-hidden="true"><path d={playing ? PAUSE : PLAY} /></svg>
              </button>
              {sc.win.dates.map((d, i) => (
                <button key={d} type="button" className={`rmf-day${i === q ? " on" : ""}`} aria-pressed={i === q}
                  onClick={() => { setPlaying(false); setQ(i); }}>{shortDay(d)}</button>
              ))}
            </div>
            <div className="rmf-lg-h"><b>Running snowfall</b><span>{rangeText(sc.win.dates[0], sc.win.dates[n - 1])}</span></div>
            <LevelLegend levels={day?.geo?.scale ?? rm.levels} />
            <div className="rmf-lg-f"><span>{LEGEND_SOURCE}</span></div>
            {hasNotes && (
              /* Every tab's note lines sit in ONE grid cell and only this tab's is seen, so the block is as tall as the longest tab's
                 at whatever the text size is: the card, and the tab strip above it, are the same on every tab. */
              <div className="rmf-lg-notes">
                {rm.scenes.map((s) => (
                  <div key={s.cfg.id} className={`rmf-lg-stack${s.cfg.id === sc.cfg.id ? "" : " off"}`} aria-hidden={s.cfg.id === sc.cfg.id ? undefined : true}>
                    {unscored && <div className="rmf-lg-n rmf-unscored">{UNSCORED_NOTE}</div>}
                    {legendNote(s.cfg, unscored) && <div className="rmf-lg-n">{legendNote(s.cfg, unscored)}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
