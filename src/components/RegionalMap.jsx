import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import TerrainFullscreen from "./TerrainFullscreen.jsx";
import { useRegionalMap } from "../lib/useRegionalMap.js";
import {
  CHIP_FONT, CONTOUR_FONT, DOT_R, FRAME_PAD, LEVELS_IN, RAMP, chipText, layoutChips, layoutContours,
} from "../lib/regionalMap.js";
import { snowTxt, snowUnit } from "../lib/units.js";

/* Regional snowfall map (pilot 2026-12-01; flag radar.regionalMap, off; not on the Radar screen yet). An inline still of the final
   frame (the running total through the last day), and the same expand button as the terrain map: full screen with pan and zoom
   (TerrainFullscreen, panzoom.js) and the day-by-day animation. Bands, contours, dots, chips and contour numbers are drawn here, by
   the app, for exactly the day shown. Labels are screen elements of fixed size. If the data cannot be fetched, is not the sheet's
   blend, a day does not match, or it is older than the terrain rule: no section (hook state != "ready"). */

const FRAME_MS = 500;          // 2 frames a second
const HOLD_MS = 2000;          // the last frame stays this long, then it loops
const PX = 3072;

/** Autoplay state: day index, playing. Reduced motion: never plays by itself. */
function usePlayback(n, reduced) {
  const [day, setDay] = useState(n - 1);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return undefined;
    const t = setTimeout(() => setDay((d) => (d + 1 >= n ? 0 : d + 1)), day === n - 1 ? HOLD_MS : FRAME_MS);
    return () => clearTimeout(t);
  }, [playing, day, n]);
  const pause = useCallback(() => setPlaying(false), []);
  const start = useCallback(() => { if (!reduced) { setDay(0); setPlaying(true); } }, [reduced]);
  return { day, setDay, playing, setPlaying, pause, start };
}

const prefersReduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Fixed-size labels over the map. Positions are in picture px (X, Y), scaled by the CSS var --k (px per picture px); the label's
 *  offset from its dot and the type are in screen px and never scale. */
function Labels({ chips, layout, contours, metric, yOff = 0 }) {
  const at = (x, y) => ({ transform: `translate(calc(var(--k) * ${x.toFixed(2)}), calc(var(--k) * ${(y + yOff).toFixed(2)}))` });
  const by = new Map((layout ?? []).map((l) => [l.id, l]));
  return (
    <svg className="rm-labs" width="1" height="1" aria-hidden="true" focusable="false">
      {contours.map((c, i) => (
        <g key={`c${i}`} style={at(c.x, c.y)}>
          <text className="rm-cn" x="0" y="0" textAnchor="middle" dominantBaseline="central" fontSize={CONTOUR_FONT}>{metric ? snowTxt(c.level * 2.54, true) : c.level}{snowUnit(metric)}</text>
        </g>
      ))}
      {chips.map((c) => {
        const l = by.get(c.id);
        return (
          <g key={c.id} style={at(c.x, c.y)}>
            {l?.leader && <><line className="rm-lead-h" x1="0" y1="0" x2={l.dx} y2={l.dy} /><line className="rm-lead" x1="0" y1="0" x2={l.dx} y2={l.dy} /></>}
            <circle r={DOT_R} className="rm-dot" /><circle r={DOT_R - 2.6} className="rm-dot-i" />
            {l && <text className="rm-chip" x={l.dx} y={l.dy} textAnchor={l.anchor} dominantBaseline="central" fontSize={CHIP_FONT}>{chipText(c.name, c.cm, metric)}</text>}
          </g>
        );
      })}
    </svg>
  );
}

function Card({ L, k, draw, pb, setDay, metric, reduced }) {
  const first = L.dates[0];
  return (
    <div className="rm-card">
      <div className="tmf-lg-h"><b>Running total</b><span>{draw?.label}</span></div>
      <div className="rm-days" role="group" aria-label="Day">
        {!reduced && (
          <button type="button" className="rm-play" onClick={() => (pb.playing ? pb.pause() : (k === L.dates.length - 1 ? pb.start() : pb.setPlaying(true)))}
            aria-label={pb.playing ? "Pause" : "Play"}>
            {pb.playing ? <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 2v10M10.5 2v10" /></svg> : <svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 1.8v10.4L12 7z" fill="currentColor" stroke="none" /></svg>}
          </button>
        )}
        {L.dates.map((d, i) => {
          const [, m, dd] = d.split("-").map(Number);
          return <button key={d} type="button" className={`rm-day${i === k ? " on" : ""}`} aria-pressed={i === k} onClick={() => { pb.pause(); setDay(i); }}>{["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]} {dd}</button>;
        })}
      </div>
      <div className="rm-scale" aria-hidden="true">
        {LEVELS_IN.map((l, i) => <i key={l} style={{ background: RAMP[i] }} />)}
      </div>
      <div className="rm-scale-l" aria-hidden="true">
        {LEVELS_IN.map((l, i) => <span key={l}>{metric ? snowTxt(l * 2.54, true) : l}{i === LEVELS_IN.length - 1 ? "+" : ""}</span>)}
      </div>
      <div className="rm-note">{draw?.nocolour ? `Under ${snowTxt(2 * 2.54, metric)}${snowUnit(metric)} everywhere so far` : " "}</div>
      <span className="rm-first" hidden>{first}</span>
    </div>
  );
}

function Fullscreen({ L, rm, metric, onClose, relief }) {
  const n = L.dates.length;
  const reduced = prefersReduced();
  const pb = usePlayback(n, reduced);
  useEffect(() => { pb.start(); /* opens playing from the first day */ }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const draw = rm.day(pb.day) ?? rm.still;
  const Hv = PX * (1 + 2 * FRAME_PAD), yOff = FRAME_PAD * PX;
  const pic = useMemo(() => [PX, Hv], [Hv]);
  const focus = useMemo(() => {                       // the resorts' box, in fractions of the padded picture
    const xs = L.resorts.map((r) => (r.chip[1] + 0.5) * L.cell), ys = L.resorts.map((r) => (r.chip[0] + 0.5) * L.cell + yOff);
    const m = 0.07 * PX;
    return { x0: Math.max(0, (Math.min(...xs) - m) / PX), x1: Math.min(1, (Math.max(...xs) + m) / PX), y0: Math.max(0, (Math.min(...ys) - m) / Hv), y1: Math.min(1, (Math.max(...ys) + m) / Hv) };
  }, [L, Hv, yOff]);
  const imgBox = useMemo(() => ({ x: 0, y: yOff / Hv, w: 1, h: PX / Hv }), [Hv, yOff]);
  const vec = useMemo(() => ({ inline: { fill: `<g transform="translate(0 ${yOff})">${draw.fill}</g>`, lines: `<g transform="translate(0 ${yOff})">${draw.lines}</g>` }, px: [PX, Hv] }), [draw, yOff, Hv]);
  const [view, setView] = useState(null);             // { k, x, y, vw, vh, top, bottom } once settled
  const onSettle = useCallback((v, g) => {
    const root = document.querySelector(".tmf");
    const top = root?.querySelector(".tmf-top")?.getBoundingClientRect().bottom ?? 50;
    const bot = root?.querySelector(".tmf-legend")?.getBoundingClientRect().top ?? g.vh;
    setView({ k: (v.s * g.pw) / PX, x: v.x, y: v.y, vw: g.vw, vh: g.vh, top, bottom: bot });
  }, []);
  /* Layout of the chips at the view the viewer settled on (screen px). Widths come from the last day's numbers (the widest), so a
     chip does not jump between days; offsets are fixed in screen px, so panning moves them rigidly with their dots. */
  const final = rm.still;
  const layout = useMemo(() => {
    if (!view) return null;
    const vis = final.chips.map((c) => ({ id: c.id, label: chipText(c.name, c.cm, metric), x: view.x + c.x * view.k, y: view.y + (c.y + yOff) * view.k }));
    const inView = vis.filter((c) => c.x > -40 && c.x < view.vw + 40 && c.y > -40 && c.y < view.vh + 40);
    const reserved = [[0, 0, view.vw, view.top], [0, view.bottom - 4, view.vw, view.vh]];
    const got = layoutChips(inView, view.vw, view.vh, { reserved }) ?? layoutChips(inView, view.vw, view.vh, {});
    const out = new Map((got ?? []).map((l) => [l.id, l]));
    return { by: out, vis, reserved };
  }, [view, final, metric, yOff]);
  const contours = useMemo(() => {
    if (!view || !layout) return [];
    const cands = draw.contours.map((c) => ({ ...c, x: view.x + c.x * view.k, y: view.y + (c.y + yOff) * view.k, len: c.len * view.k }));
    const boxes = [...layout.by.values()].map((l) => l.box);
    for (const c of layout.vis) boxes.push([c.x - DOT_R - 4, c.y - DOT_R - 4, c.x + DOT_R + 4, c.y + DOT_R + 4]);
    const placed = layoutContours(cands, boxes, view.vw, view.vh, { reserved: layout.reserved });
    return placed.map((p) => ({ level: p.level, x: (p.x - view.x) / view.k, y: (p.y - view.y) / view.k - yOff }));
  }, [view, layout, draw, yOff]);
  const chips = useMemo(() => draw.chips, [draw]);
  const lay = useMemo(() => (layout ? chips.map((c) => ({ id: c.id, ...(layout.by.get(c.id) ?? { dx: 8, dy: 0, anchor: "start" }) })) : null), [layout, chips]);
  return (
    <TerrainFullscreen src={relief} alt={`Forecast snowfall across ${L.title}, running total ${draw.label}`} title={L.title.split(":")[0]} metric={metric}
      pic={pic} focus={focus} imgBox={imgBox} vec={vec} onClose={onClose} onInteract={pb.pause} onSettle={onSettle}
      overlay={lay ? <Labels chips={chips} layout={lay} contours={contours} metric={metric} yOff={yOff} /> : null}
      bottom={<Card L={L} k={pb.day} draw={draw} pb={pb} setDay={pb.setDay} metric={metric} reduced={reduced} />} />
  );
}

export default function RegionalMap({ base, sheets, metric = false, enabled = false, now }) {
  const rm = useRegionalMap({ base, enabled, sheets, now });
  const [full, setFull] = useState(false);
  const box = useRef(null);
  const [w, setW] = useState(0);
  const shown = rm.state === "ready" && !!rm.L;
  useLayoutEffect(() => {
    if (!shown || !box.current) return undefined;
    const ro = new ResizeObserver(() => setW(box.current.getBoundingClientRect().width));
    ro.observe(box.current); setW(box.current.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, [shown]);
  const L = rm.L, still = rm.still;
  const inline = useMemo(() => {
    if (!still || !(w > 0)) return null;
    const k = w / PX;
    const dots = still.chips.map((c) => ({ id: c.id, label: chipText(c.name, c.cm, metric), x: c.x * k, y: c.y * k }));
    const btn = [w - 40, w - 40, w - 4, w - 4];
    const got = layoutChips(dots, w, w, { reserved: [btn], fs: CHIP_FONT - 1, r: DOT_R - 1 });
    if (!got) return null;
    const boxes = got.map((g) => g.box);
    for (const d of dots) boxes.push([d.x - DOT_R - 4, d.y - DOT_R - 4, d.x + DOT_R + 4, d.y + DOT_R + 4]);
    const cands = still.contours.map((c) => ({ ...c, x: c.x * k, y: c.y * k, len: c.len * k }));
    const cn = layoutContours(cands, boxes, w, w, { per: 1, reserved: [btn], fs: CONTOUR_FONT });
    return { k, lay: got, cn: cn.map((p) => ({ level: p.level, x: p.x / k, y: p.y / k })) };
  }, [still, w, metric]);
  if (rm.state !== "ready" || !L) return null;
  const alt = `Forecast snowfall across ${L.title}, running total ${still.label}`;
  return (
    <section className="tm rm" aria-label="Regional snowfall">
      <div className="tm-h"><h3>Snowfall by region</h3><span>{still.label}</span></div>
      <div className="tm-img" ref={box} style={{ "--k": `${w / PX}px` }}>
        <img src={rm.relief} alt={alt} />
        <svg className="tm-vec rm-still-fill" viewBox={`0 0 ${PX} ${PX}`} aria-hidden="true" focusable="false"><g dangerouslySetInnerHTML={{ __html: still.fill }} /></svg>
        <svg className="tm-vec" viewBox={`0 0 ${PX} ${PX}`} aria-hidden="true" focusable="false"><g dangerouslySetInnerHTML={{ __html: still.lines }} /></svg>
        {inline && <Labels chips={still.chips} layout={inline.lay.map((l, i) => ({ ...l, id: still.chips[i].id }))} contours={inline.cn} metric={metric} />}
        <button type="button" className="tm-expand" onClick={() => setFull(true)} aria-label="Full screen map and animation">
          <svg viewBox="0 0 18 18" aria-hidden="true"><path d="M10.5 2H16v5.5M16 2 10.2 7.8M7.5 16H2v-5.5M2 16l5.8-5.8" /></svg>
        </button>
      </div>
      <div className="tm-cap tm-cap-live">
        <span>{L.caption}</span>
        <span>{L.title}</span>
      </div>
      {full && <Fullscreen L={L} rm={rm} metric={metric} relief={rm.relief} onClose={() => setFull(false)} />}
    </section>
  );
}

