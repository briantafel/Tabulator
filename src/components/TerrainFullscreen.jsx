import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  clampView, doubleTapTarget, fitView, naturalSize, panBy, pinchStep, zoomAt,
} from "../lib/panzoom.js";
import TerrainLabels from "./TerrainLabels.jsx";
import TerrainLegend from "./TerrainLegend.jsx";
import { FULL } from "../lib/terrainLabels.js";

/* Fullscreen Snow by terrain (Brian, 2026-11-19, Figma 4026:546): the map fills
   the screen edge to edge under a floating title and close button, and can be
   panned and zoomed.

   Gestures: one finger / mouse drag pans, two fingers pinch, wheel (and a
   trackpad pinch, which arrives as ctrl+wheel) zooms about the cursor, double
   tap / double click toggles fit ↔ 2.5×. Keys: + − 0 and the arrows. The view
   is a ref written straight to the picture's transform — React state per
   pointer move would be a re-render per frame for nothing. */

const DOUBLE_MS = 300;
const DOUBLE_PX = 28;
const TAP_SLOP = 8;

/* The picture (2026-11-20): a portrait render sized for this screen. `ref` is its size in
   Figma px at the 402 x 874 reference phone, `focus` the outline's rect (0-1 fractions).
   At fit the outline sits centred in the band between the header and the legend; the
   rest of the render's terrain is there to pan to. No `ref` = the old square picture. */
const GAP = 20;
const SIDE = 10;      // px between the outline and the screen sides at the fit view (Brian 2026-11-20: tighter)
const SQUARE = [874, 874];

/* Strip the <svg> wrapper off a layer file; the app draws the contents itself. */
const inner = (txt) => txt.replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "");
const COMMIT_MS = 140;

/* Additive props for the regional map (2026-12-01; nothing changes when they are absent):
     overlay    labels drawn by the caller in the labels layer, positioned from the CSS var --k (px per picture px), never scaled
     bottom     replaces the legend card (the regional map's day strip, play button and scale)
     onInteract called when the viewer touches the map (pointer down, wheel, a zoom/pan key): the regional map pauses on it
     onSettle   called with (view, geometry) once a pan/zoom has settled (the same moment the vectors are redrawn)
     imgBox     {x, y, w, h} fractions of the picture box the <img> fills (the regional picture has blank margins above and below) */
export default function TerrainFullscreen({ src, alt, onClose, title = "Snow by terrain", labels = null, metric = false, legend = null, pic = null, focus = null, vec = null,
  overlay = null, bottom = null, onInteract = null, onSettle = null, imgBox = null }) {
  const root = useRef(null);
  const stage = useRef(null);
  const img = useRef(null);
  const closeBtn = useRef(null);
  const view = useRef({ s: 1, x: 0, y: 0 });
  const dims = useRef({ vw: 0, vh: 0, pw: 0, ph: 0 });
  const fit = useRef({ s: 1, x: 0, y: 0 });
  const ref = pic || SQUARE;
  const pointers = useRef(new Map());
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  const moved = useRef(false);
  const settle = useRef(0);
  /* Vector layers (outline, runs, lifts, snow bands) are drawn as inline SVG at screen size and
     re-drawn at the zoom the viewer settles on, so they stay sharp. While fingers move they are
     only CSS-scaled (cheap, briefly soft); `done` is the zoom/offset they were last drawn at. */
  const fillEl = useRef(null), fillG = useRef(null), linesEl = useRef(null), linesG = useRef(null), labEl = useRef(null);
  const done = useRef(null);
  const commitTimer = useRef(0);
  const onSettleRef = useRef(onSettle);
  onSettleRef.current = onSettle;
  const interactRef = useRef(onInteract);
  interactRef.current = onInteract;
  const [layers, setLayers] = useState(null);     // { fill, lines } markup, once fetched
  const hasLayers = !!layers;                     // the view is fitted when the layers first appear, not whenever their markup changes

  const commit = useCallback(() => {
    const v = view.current, { vw, vh, pw } = dims.current;
    if (!fillG.current) return;
    const f = (pw * v.s) / (vec ? vec.px[0] : 1);
    const tf = `translate(${v.x + vw / 2} ${v.y + vh / 2}) scale(${f})`;
    for (const g of [fillG.current, linesG.current]) g?.setAttribute("transform", tf);
    for (const e of [fillEl.current, linesEl.current]) if (e) { e.style.transition = "none"; e.style.transform = "none"; }
    done.current = { ...v };
    onSettleRef.current?.(v, dims.current);
  }, [vec]);

  const apply = useCallback((v, animate = false) => {
    view.current = v;
    const el = img.current;
    if (!el) return;
    const { pw, ph, vw, vh } = dims.current;
    el.style.width = `${pw}px`; el.style.height = `${ph}px`;
    const tr = animate ? "transform .26s cubic-bezier(.2,.8,.3,1)" : "none";
    el.style.transition = tr;
    el.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.s})`;
    /* Labels: positioned, never scaled, so their type stays crisp and Figma-sized. */
    if (labEl.current) {
      labEl.current.style.transform = `translate3d(${v.x}px, ${v.y}px, 0)`;
      labEl.current.style.setProperty("--k", `${(v.s * pw) / ref[0]}px`);
      /* A Base / Top label flips to the other side of its marker when it would leave the SCREEN (the picture is
         wider than the screen, so the picture-edge flip is not enough: Crystal's "Base" ran off the right). */
      const sl = stage.current?.getBoundingClientRect().left ?? 0;
      for (const t of labEl.current.querySelectorAll("[data-mark]")) {
        const c = t.parentNode.querySelector("circle")?.getBoundingClientRect();
        if (!c) continue;
        const cx = c.left + c.width / 2 - sl, w = +t.dataset.w, off = +t.dataset.off, m = 6;
        const flip = cx + off + w > vw - m && cx - off - w > m;
        t.setAttribute("transform", `translate(${flip ? -off - w : off}, 0)`);
      }
    }
    const d = done.current;
    if (d) {
      const r = v.s / d.s;
      for (const e of [fillEl.current, linesEl.current]) {
        if (!e) continue;
        e.style.transition = tr;
        e.style.transformOrigin = "0 0";
        e.style.transform = `translate(${v.x - r * d.x + (r - 1) * (-vw / 2)}px, ${v.y - r * d.y + (r - 1) * (-vh / 2)}px) scale(${r})`;
      }
    }
    clearTimeout(commitTimer.current);
    commitTimer.current = setTimeout(commit, animate ? 320 : COMMIT_MS);
    if (animate) {
      clearTimeout(settle.current);
      settle.current = setTimeout(() => { if (img.current) img.current.style.transition = "none"; }, 300);
    }
  }, [ref, commit]);

  /* Geometry: viewport, the picture at s = 1, and the fit view for the band the header
     and the legend leave free (measured, so safe areas and a taller legend just work). */
  const measure = useCallback(() => {
    const r = stage.current?.getBoundingClientRect();
    if (!r || !(r.height > 0)) return false;
    const { pw, ph } = naturalSize(ref, r.height);
    dims.current = { vw: r.width, vh: r.height, pw, ph };
    const u = Math.min(1, r.width / 402);
    const top = root.current?.querySelector(".tmf-top")?.getBoundingClientRect();
    const lg = root.current?.querySelector(".tmf-legend")?.getBoundingClientRect();
    const band = {
      side: SIDE * u,
      top: (top ? top.bottom - r.top : 44 * u) + GAP * u,
      bottom: (lg ? r.bottom - lg.top : 15 * u) + GAP * u,
    };
    fit.current = fitView(dims.current, focus, band);
    return true;
  }, [ref, focus]);

  useEffect(() => {
    if (!vec) return undefined;
    if (vec.inline) { setLayers(vec.inline); return undefined; }          // drawn by the app (terrainLive)
    let live = true;
    Promise.all([fetch(vec.fill), fetch(vec.lines)])
      .then((rs) => Promise.all(rs.map((r) => { if (!r.ok) throw new Error(r.status); return r.text(); })))
      .then(([f, l]) => { if (live) setLayers({ fill: inner(f), lines: inner(l) }); })
      .catch(() => { if (live) setLayers(null); });
    return () => { live = false; };
  }, [vec]);

  /* Fit before first paint, so there is never a frame of the picture at the wrong size. */
  useLayoutEffect(() => {
    if (!measure()) return;
    apply(fit.current);
    commit();
    const onResize = () => {
      if (!measure()) return;
      apply(clampView(view.current, dims.current));
    };
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); clearTimeout(settle.current); clearTimeout(commitTimer.current); };
  }, [apply, measure, commit, hasLayers]);

  /* Escape closes only this layer. Capture + stopImmediatePropagation: the
     resort sheet underneath also listens for Escape and would close too. */
  useEffect(() => {
    const prior = document.activeElement;
    closeBtn.current?.focus({ preventScroll: true });
    const k = (e) => {
      const g = dims.current, { vw, vh } = g;
      const v = view.current;
      const c = { x: vw / 2, y: vh / 2 };
      if (e.key === "Escape") { e.stopImmediatePropagation(); e.preventDefault(); onClose(); return; }
      if ("+=-_0".includes(e.key) || e.key.startsWith("Arrow")) interactRef.current?.();
      if (e.key === "+" || e.key === "=") apply(zoomAt(v, v.s * 1.5, c.x, c.y, g), true);
      else if (e.key === "-" || e.key === "_") apply(zoomAt(v, v.s / 1.5, c.x, c.y, g), true);
      else if (e.key === "0") apply(fit.current, true);
      else if (e.key === "ArrowLeft") apply(panBy(v, 80, 0, g), true);
      else if (e.key === "ArrowRight") apply(panBy(v, -80, 0, g), true);
      else if (e.key === "ArrowUp") apply(panBy(v, 0, 80, g), true);
      else if (e.key === "ArrowDown") apply(panBy(v, 0, -80, g), true);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", k, true);
    return () => {
      window.removeEventListener("keydown", k, true);
      if (prior instanceof HTMLElement) prior.focus({ preventScroll: true });
    };
  }, [apply, onClose]);

  /* Wheel has to be a non-passive native listener to be allowed to preventDefault. */
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const w = (e) => {
      e.preventDefault();
      interactRef.current?.();
      const g = dims.current;
      const r = el.getBoundingClientRect();
      /* ctrl+wheel is a trackpad pinch: its deltas are small, so it needs more gain. */
      const gain = e.ctrlKey ? 0.01 : 0.0018;
      const lines = e.deltaMode === 1 ? 16 : 1;
      const next = view.current.s * Math.exp(-e.deltaY * lines * gain);
      apply(zoomAt(view.current, next, e.clientX - r.left, e.clientY - r.top, g));
    };
    el.addEventListener("wheel", w, { passive: false });
    return () => el.removeEventListener("wheel", w);
  }, [apply]);

  const local = (e) => {
    const r = stage.current.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const pair = () => {
    const [a, b] = [...pointers.current.values()];
    return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, dist: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  const down = (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    stage.current.setPointerCapture?.(e.pointerId);
    interactRef.current?.();
    const at = local(e);
    pointers.current.set(e.pointerId, { ...at, sx: at.x, sy: at.y });
    if (pointers.current.size === 1) moved.current = false;
    else moved.current = true;       // a second finger is never a tap
  };

  const move = (e) => {
    const p = pointers.current.get(e.pointerId);
    if (!p) return;
    const g = dims.current;
    const n = local(e);
    if (pointers.current.size >= 2) {
      const before = pair();
      pointers.current.set(e.pointerId, { ...p, ...n });
      const after = pair();
      apply(pinchStep(view.current, before.mid, before.dist, after.mid, after.dist, g));
    } else {
      if (Math.hypot(n.x - p.sx, n.y - p.sy) > TAP_SLOP) moved.current = true;
      pointers.current.set(e.pointerId, { ...p, ...n });
      apply(panBy(view.current, n.x - p.x, n.y - p.y, g));
    }
  };

  const up = (e) => {
    const p = pointers.current.get(e.pointerId);
    pointers.current.delete(e.pointerId);
    stage.current?.releasePointerCapture?.(e.pointerId);
    if (!p || e.type === "pointercancel" || moved.current || pointers.current.size > 0) return;
    /* A tap. Two close together toggles zoom. */
    const now = performance.now();
    const t = lastTap.current;
    if (now - t.t < DOUBLE_MS && Math.hypot(p.x - t.x, p.y - t.y) < DOUBLE_PX) {
      const g = dims.current;
      const target = doubleTapTarget(view.current, fit.current.s);
      apply(target === fit.current.s ? fit.current : zoomAt(view.current, target, p.x, p.y, g), true);
      lastTap.current = { t: 0, x: 0, y: 0 };
    } else {
      lastTap.current = { t: now, x: p.x, y: p.y };
    }
  };

  return createPortal(
    <div className="tmf" ref={root} role="dialog" aria-modal="true" aria-label="Snow by terrain, full screen">
      <div
        className="tmf-stage" ref={stage}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
      >
        <div ref={img} className="tmf-img">
          <img src={src} alt={alt} draggable={false}
            style={imgBox ? { position: "absolute", left: `${imgBox.x * 100}%`, top: `${imgBox.y * 100}%`, width: `${imgBox.w * 100}%`, height: `${imgBox.h * 100}%` } : undefined} />
        </div>
        {vec && layers && (
          <>
            <svg ref={fillEl} className="tmf-vec tmf-vec-fill" aria-hidden="true" focusable="false"><g ref={fillG} dangerouslySetInnerHTML={{ __html: layers.fill }} /></svg>
            <svg ref={linesEl} className="tmf-vec" aria-hidden="true" focusable="false"><g ref={linesG} dangerouslySetInnerHTML={{ __html: layers.lines }} /></svg>
          </>
        )}
        {(labels || overlay) && (
          <div ref={labEl} className="tmf-labs">
            {labels ? <TerrainLabels labels={labels} metric={metric} S={{ ...FULL, w: ref[0], h: ref[1] }} screen /> : overlay}
          </div>
        )}
      </div>
      {bottom ? <div className="tmf-legend rm-bottom">{bottom}</div> : legend && <TerrainLegend {...legend} metric={metric} />}
      <div className="tmf-top">
        <h3>{title}</h3>
        <button type="button" className="tmf-x" ref={closeBtn} onClick={onClose} aria-label="Close full screen map">
          <svg viewBox="0 0 18 18" aria-hidden="true"><path d="M2 2 16 16M16 2 2 16" /></svg>
        </button>
      </div>
    </div>,
    document.body,
  );
}
