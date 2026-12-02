import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadGrids } from "./terrainGrids.js";
import { computeRegionalWindow } from "./regionalField.js";
import { drawGeometry, sceneWindow } from "./regionalDraw.js";

/* The regional snowfall map's data (switch radar.regionalMap).

   Static, from main: public/regional/scenes.json (scene geometry, titles, tabs) and each scene's relief.
   Per run, from the terrain refresh (scripts/maps/regional_app.py, published with the terrain maps): terrain/regional/<scene>.json
   and its two grid PNGs.

   A scene is shown only when everything adds up: its NBM run is under 30 h old, its days are the sheet's days (from the sheet's own
   first day: no stale day shown as today), every chip's per-day blend snow equals the sheet's, and every day's field reaches each
   chip's running total exactly. Anything else: the scene is left out, and the reason is logged with console.error and returned in
   `status` (Settings shows it). The still needs its own scene; without it the read-out is exactly as it was. Missing is never zero.

   state: "off" | "loading" | "ready" | "hidden" (nothing to show; see status) | "failed" (could not fetch or decode). */
const logged = new Set();
function loud(msg, err) {
  if (logged.has(msg)) return;
  logged.add(msg);
  console.error(`regional map: ${msg}`, err ?? "");
}

export function useRegionalMap({ enabled, sheets, now = Date.now() }) {
  const B = import.meta.env.BASE_URL;
  const [cfg, setCfg] = useState(null);
  const [live, setLive] = useState(null);         // { [sceneId]: { L, grids } | { error } }
  const [failed, setFailed] = useState(null);
  const cache = useRef(new Map());                // `${scene}|${j}|${q}|${totals}` -> { F, geo, totals, ms }
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    setFailed(null);
    fetch(`${B}regional/scenes.json`, { cache: "no-cache" })
      .then((r) => { if (!r.ok) throw new Error(`scenes.json: HTTP ${r.status}`); return r.json(); })
      .then(async (c) => {
        if (!alive) return;
        setCfg(c);
        const base = `${B}terrain/regional/`;
        const got = {};
        await Promise.all(c.scenes.map(async (s) => {
          try {
            const r = await fetch(`${base}${s.id}.json`, { cache: "no-cache" });
            if (!r.ok) throw new Error(`${s.id}.json: HTTP ${r.status}`);
            const L = await r.json();
            const grids = await loadGrids(base, L, `${L.nbm_cycle}|${L.built_at}`);
            got[s.id] = { L, grids };
          } catch (e) {
            got[s.id] = { error: String(e.message || e) };
          }
        }));
        if (alive) setLive(got);
      })
      .catch((e) => { loud("could not load the scene list", e); if (alive) setFailed(String(e.message || e)); });
    return () => { alive = false; };
  }, [enabled, B]);

  /* Per scene: the window the phone shows, or why not. */
  const scenes = useMemo(() => {
    if (!cfg || !live) return null;
    return cfg.scenes.map((s) => {
      const d = live[s.id];
      if (!d || d.error) return { cfg: s, problem: d?.error ?? "no data" };
      const w = sceneWindow(d.L, sheets, now);
      if (w.problem) return { cfg: s, problem: w.problem };
      return { cfg: s, L: d.L, grids: d.grids, win: w };
    });
    // `now` moves every render; the window only changes with the data or the sheets (and the 30 h rule is re-read on reload)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg, live, sheets]);

  /** Day q of a scene's window (running total through that day): field + geometry in css px of the 402 x 874 frame. */
  const day = useCallback((sceneId, q) => {
    const sc = scenes?.find((x) => x.cfg.id === sceneId);
    if (!sc?.win) return null;
    const totals = sc.win.totals[q];
    if (!totals) return null;
    const key = `${sceneId}|${sc.win.j}|${q}|${totals.map((t) => t.toFixed(6)).join(",")}|${sc.L.built_at}`;
    if (!cache.current.has(key)) {
      const t0 = performance.now();
      let out;
      try {
        const f = computeRegionalWindow(sc.L, sc.grids, sc.win.j, sc.win.j + q, totals);
        if (f.hidden) out = { hidden: f.hidden };
        else {
          const k = (sc.L.cell / (cfg?.dpr ?? 3));
          out = { F: f.F, a: f.a, totals, geo: drawGeometry(f.F, sc.L.gw, sc.L.gh, k), k };
        }
      } catch (e) { out = { hidden: `could not draw: ${e.message || e}` }; }
      out.ms = performance.now() - t0;
      cache.current.set(key, out);
    }
    return cache.current.get(key);
  }, [scenes, cfg]);

  /* Warm every day of every good scene, one per slice, the still's day first; a day that cannot be drawn hides its scene. */
  const [bad, setBad] = useState({});
  useEffect(() => {
    if (!scenes) return undefined;
    let alive = true, h = 0;
    const order = [];
    const stillId = cfg ? Object.values(cfg.regions)[0]?.still : null;
    for (const s of scenes) if (s.win) {
      const n = s.win.dates.length;
      if (s.cfg.id === stillId) order.unshift([s.cfg.id, n - 1]);
      for (let q = 0; q < n; q++) order.push([s.cfg.id, q]);
    }
    let i = 0;
    const step = () => {
      if (!alive) return;
      if (i >= order.length) { setTick((t) => t + 1); return; }
      const [id, q] = order[i++];
      const d = day(id, q);
      if (d?.hidden) { loud(`${id} day ${q}: ${d.hidden}`); setBad((b) => (b[id] ? b : { ...b, [id]: d.hidden })); }
      h = setTimeout(step, 0);
    };
    h = setTimeout(step, 0);
    return () => { alive = false; clearTimeout(h); };
  }, [scenes, day, cfg]);

  const out = useMemo(() => {
    if (!enabled) return { state: "off" };
    if (failed) return { state: "failed", status: `regional map not shown: ${failed}` };
    if (!scenes) return { state: "loading" };
    const good = scenes.filter((s) => s.win && !bad[s.cfg.id]);
    for (const s of scenes) if (!s.win || bad[s.cfg.id]) loud(`${s.cfg.id} not shown: ${s.problem ?? bad[s.cfg.id]}`);
    const region = Object.entries(cfg.regions)[0];
    const [, rg] = region;
    const still = good.find((s) => s.cfg.id === rg.still);
    const problems = scenes.filter((s) => !good.includes(s)).map((s) => `${s.cfg.tab}: ${s.problem ?? bad[s.cfg.id]}`);
    const status = problems.length ? `Regional map: ${problems.join("; ")}` : null;
    if (!still) return { state: "hidden", status: status ?? "Regional map: the still's scene is not available" };
    const n = still.win.dates.length;
    const stillDay = day(still.cfg.id, n - 1);
    if (!stillDay || stillDay.hidden) return { state: "loading", status };
    return {
      state: "ready", status, cfg, region: rg, scenes: good, still, stillDay, day,
      relief: (s) => `${B}regional/${s.cfg.relief}`,
      times: [...cache.current.values()].map((v) => v.ms),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, failed, scenes, bad, cfg, day, tick, B]);
  /* A status field anyone can read (Safari's Web Inspector on the phone, or a test): window.tabulatorRegional. */
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.tabulatorRegional = { state: out.state, status: out.status ?? null, dayMs: out.times ?? [] };
  }, [out]);
  return out;
}
