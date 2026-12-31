import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadGrids } from "./terrainGrids.js";
import { computeRegionalWindow } from "./regionalField.js";
import { drawGeometry, sceneWindow, peakIn, MIN_PEAK_IN, sceneShapeProblem, frameProblem, regionGate, openScenes, isPreviewRegion, pickStill, pickWideStill, areaLevels, sheetSources } from "./regionalDraw.js";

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

/* preview (radar.regionalPreview, this phone only): "pending" ranges are fetched and drawn like open ones, under every other rule, and
   each such range is marked `preview: true` (the components add the "Preview, not scored" caption). false: exactly as before. */
export function useRegionalMap({ enabled, sheets, now = Date.now(), refreshSheets, preview = false, wide = false, sheet = false }) {
  const B = import.meta.env.BASE_URL;
  const [cfg, setCfg] = useState(null);
  const [live, setLive] = useState(null);         // { [sceneId]: { L, grids } | { error } }
  const [failed, setFailed] = useState(null);
  const cache = useRef(new Map());                // `${scene}|${j}|${q}|${totals}` -> { F, geo, totals, ms }
  const [tick, setTick] = useState(0);
  const [reloadN, setReloadN] = useState(0);      // bump = fetch the scene list and grids again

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
        await Promise.all(openScenes(c, { preview, wide, sheet }).map(async (s) => {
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
  }, [enabled, B, reloadN, preview, wide, sheet]);

  /* Per scene: the window the phone shows, or why not. */
  const scenes = useMemo(() => {
    if (!cfg || !live) return null;
    return openScenes(cfg, { preview, wide, sheet }).map((s) => {
      const shape = sceneShapeProblem(s);
      if (shape) return { cfg: s, problem: shape };
      const d = live[s.id];
      if (!d || d.error) return { cfg: s, problem: d?.error ?? "no data" };
      const frame = frameProblem(s, d.L);
      if (frame) return { cfg: s, problem: frame };
      const w = sceneWindow(d.L, sheets, now);
      if (w.problem) return { cfg: s, problem: w.problem };
      return { cfg: s, L: d.L, grids: d.grids, win: w };
    });
    // `now` moves every render; the window only changes with the data or the sheets (and the 30 h rule is re-read on reload)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg, live, sheets, preview, wide, sheet]);

  /* The sheet the phone holds and the map's grids are published a minute or so apart, and a phone keeps the app open for hours, so
     one can be a run behind the other. The strict match then drops a scene (it never shows a number that disagrees with the sheet).
     Instead of staying dropped, fetch both again: 45 s after a drop, up to 3 times, and when the app comes back to the front after
     5 minutes away. A scene that is still wrong after that stays out, and says why in Settings. */
  const retries = useRef(0);
  const refresh = useRef(refreshSheets);
  refresh.current = refreshSheets;
  /* A new resort that has no forecast yet (scenes.json "awaits") is not a run mismatch: fetching again would not help. */
  const dropped = !!scenes && scenes.some((s) => !s.win && !s.cfg.awaits?.some((id) => !sheets?.[id]));
  useEffect(() => {
    if (!enabled || !scenes) return undefined;
    if (!dropped) { retries.current = 0; return undefined; }
    if (retries.current >= 3) return undefined;
    const t = setTimeout(() => { retries.current += 1; refresh.current?.(); setReloadN((n) => n + 1); }, 45000);
    return () => clearTimeout(t);
  }, [enabled, scenes, dropped]);
  useEffect(() => {
    if (!enabled) return undefined;
    let hiddenAt = 0;
    const onVis = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 5 * 60 * 1000) { retries.current = 0; refresh.current?.(); setReloadN((n) => n + 1); }
      hiddenAt = 0;
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [enabled]);

  const dayKey = (sc, q) => `${sc.cfg.id}|${sc.win.j}|${q}|${sc.win.totals[q].map((t) => t.toFixed(6)).join(",")}|${sc.L.built_at}`;
  const isCached = useCallback((sceneId, q) => {
    const sc = scenes?.find((x) => x.cfg.id === sceneId);
    return !!sc?.win?.totals[q] && cache.current.has(dayKey(sc, q));
  }, [scenes]);

  /** Day q of a scene's window (running total through that day): field + geometry in css px of the 402 x 874 frame. */
  const day = useCallback((sceneId, q) => {
    const sc = scenes?.find((x) => x.cfg.id === sceneId);
    if (!sc?.win) return null;
    const totals = sc.win.totals[q];
    if (!totals) return null;
    const key = dayKey(sc, q);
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
  const wasReady = useRef(new Set());             // ranges already on screen: their scale is worked out at once, so they never blink
  useEffect(() => {
    if (!scenes) return undefined;
    let alive = true, h = 0;
    const order = [];
    const stills = new Set(cfg ? Object.values(cfg.regions).flatMap((r) => [r.still, r.wideStill]) : []);
    for (const s of scenes) if (s.win) {
      const n = s.win.dates.length;
      if (stills.has(s.cfg.id)) order.unshift([s.cfg.id, n - 1]);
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

  /* One result per range (Brian, 2026-12-07: maps for more ranges, in the read-out AND the range's own sheet). Each region object has
     the shape the components always took ({ state: "ready", region, scenes, still, stillDay, day, relief }), so a range is drawn the
     same wherever it appears. A range that cannot be shown says why in its own status; the others are unaffected. */
  const out = useMemo(() => {
    if (!enabled) return { state: "off" };
    if (failed) return { state: "failed", status: `regional map not shown: ${failed}` };
    if (!scenes) return { state: "loading" };
    const regions = {};
    const scales = new Map();   // rid -> { maxIn, scaledTo(levels) } for the ready regions
    for (const [rid, rg] of Object.entries(cfg.regions)) {
      if (rg.sheetOf && !sheet) continue;
      /* The snow-level gate: a range that has not passed it is off, quietly (no status line, no retry, no fetch). */
      const gate = regionGate(rg, { preview });
      if (gate) { regions[rid] = { state: gate.state, region: rg, status: null, note: gate.note }; continue; }
      /* a sheet region may borrow another region's scenes for fullscreen (Tahoe and Bear Valley taps into North and South Tahoe) */
      const mine = scenes.filter((s) => (rg.sheetOf || (s.cfg.region ?? rid) === rid) && rg.scenes.includes(s.cfg.id));
      const good = mine.filter((s) => s.win && !bad[s.cfg.id]);
      for (const s of mine) if (!good.includes(s)) loud(`${s.cfg.id} not shown: ${s.problem ?? bad[s.cfg.id]}`);
      const problems = mine.filter((s) => !good.includes(s)).map((s) => `${s.cfg.tab}: ${s.problem ?? bad[s.cfg.id]}`);
      let status = problems.length ? `${rg.title}: ${problems.join("; ")}` : null;
      /* The still is the range's named scene; if that one is out (its own problem, logged and in status above), the range's first
         open scene stands in, so one scene's fault does not take the others' maps with it. */
      const still = pickStill(rg, good);
      if (!still) { regions[rid] = { state: "hidden", region: rg, status: status ?? `${rg.title}: the still's scene is not available` }; continue; }
      /* The range rule: a range with no meaningful snow gets no map. Quiet, not a fault: no status line, no retry. */
      if (Math.max(...good.map((s) => peakIn(s.win))) < MIN_PEAK_IN) { regions[rid] = { state: "quiet", region: rg, status: null }; continue; }
      /* The one editorial picture with every mountain (radar.regionalWideStill). It is only ever the picture: fullscreen still opens on
         `still`. Anything wrong with it: said here and in Settings, and the picture stays the range's own still. */
      const w = wide ? pickWideStill(rg, scenes, still, bad) : null;
      let poster = w?.scene ?? null, why = w?.problem ?? null;
      /* One scale per range, from the biggest value any day of any of its scenes draws, the all-mountain one included. A range not yet
         on screen waits for the warm-up above to have computed every day; one already on screen computes what is missing at once. */
      const drawn = poster ? [...good, poster] : good;
      const all = drawn.flatMap((s) => s.win.dates.map((_, q) => [s.cfg.id, q]));
      if (!wasReady.current.has(rid) && !all.every(([id, q]) => isCached(id, q))) { regions[rid] = { state: "loading", region: rg, status }; continue; }
      if (poster) {
        const hidden = poster.win.dates.map((_, q) => day(poster.cfg.id, q)).find((d) => !d || d.hidden);
        if (hidden !== undefined) { why = `${poster.cfg.tab}: ${hidden?.hidden ?? "not drawn"}`; poster = null; }
      }
      if (why) { loud(`${rg.wideStill} not shown: ${why}`); status = status ? `${status}; ${why}` : `${rg.title}: ${why}`; }
      const inScale = poster ? drawn : good;
      const ds = inScale.flatMap((s) => s.win.dates.map((_, q) => day(s.cfg.id, q)));
      if (ds.some((d) => !d || d.hidden)) { regions[rid] = { state: "loading", region: rg, status }; continue; }
      const maxIn = Math.max(...ds.map((d) => d.geo.maxIn));
      const scaledTo = (levels) => {
        const tag = levels.join();
        const dayOf = (id, q) => {
          const d = day(id, q);
          if (!d || d.hidden) return d;
          d.scaled ??= new Map();
          if (!d.scaled.has(tag)) {
            const sc = inScale.find((s) => s.cfg.id === id);
            d.scaled.set(tag, { ...d, geo: drawGeometry(d.F, sc.L.gw, sc.L.gh, d.k, levels) });
          }
          return d.scaled.get(tag);
        };
        const stillDay = dayOf(still.cfg.id, still.win.dates.length - 1);
        if (!stillDay || stillDay.hidden) return { state: "loading", region: rg, status };
        const posterDay = poster ? dayOf(poster.cfg.id, poster.win.dates.length - 1) : null;
        return {
          state: "ready", status, id: rid, region: rg, scenes: good, still, stillDay, day: dayOf, levels, ...(poster ? { poster, posterDay } : {}), captionCfgs: (cfg.scenes ?? []).filter((c) => rg.scenes.includes(c.id)),
          relief: (s) => `${B}regional/${s.cfg.relief}`,
        };
      };
      regions[rid] = null;   // drawn below, once every area's scale is known; this keeps the regions' order
      const finals = good.map((s) => [s.cfg.id, day(s.cfg.id, s.win.dates.length - 1).F]);
      scales.set(rid, { maxIn, finals, scaledTo });
    }
    /* Regions that share a "scaleGroup" (the Sierra: Kirkwood is on two of its maps) share one scale. */
    const areaOf = (rid) => cfg.regions[rid].scaleGroup ?? rid;
    const levelsFor = (rid) => {
      const members = [...scales].filter(([other]) => areaOf(other) === areaOf(rid)).map(([, v]) => v);
      const finals = new Map(members.flatMap((v) => v.finals));
      return areaLevels([...finals.values()], Math.max(...members.map((v) => v.maxIn)));
    };
    for (const rid of scales.keys()) regions[rid] = scales.get(rid).scaledTo(levelsFor(rid));
    /* One colour scale for the pictures that sit together on a range's sheet, so the same blue is the same snow in both. A sheet
       region that borrows its fallback's picture gets it under its own id, rescaled; the fallback's own entry is not touched. */
    const sources = sheetSources(regions);
    for (const [rid, from] of Object.entries(sources)) {
      const drawn = scales.get(from).scaledTo(levelsFor(from));
      if (drawn.state === "ready") regions[rid] = { ...drawn, id: rid, status: regions[rid].status, region: { ...drawn.region, sheetOf: cfg.regions[rid].sheetOf, alsoIn: cfg.regions[rid].alsoIn } };
    }
    /* previewed: the ranges this phone sees only through the preview switch (whatever their state), each marked preview: true for the
       caption; the field is absent when the preview is off, so the result is exactly as before. */
    const previewed = Object.keys(regions).filter((rid) => isPreviewRegion(cfg.regions[rid], preview));
    for (const rid of previewed) regions[rid] = { ...regions[rid], preview: true };
    const all = Object.values(regions);
    const statuses = all.map((r) => r.status).filter(Boolean);
    const status = statuses.length ? `Regional map: ${statuses.join(" · ")}` : null;
    const has = (st) => all.some((r) => r.state === st);
    const state = has("ready") ? "ready" : has("loading") ? "loading" : has("hidden") ? "hidden" : all.length && all.every((r) => r.state === "off-pending") ? "off-pending" : "quiet";
    /* The ready map for a read-out section or a range sheet: keyed by the read-out's region key ("the Wasatch"), or null. */
    wasReady.current = new Set(Object.keys(regions).filter((r) => regions[r].state === "ready"));
    const byKey = (key) => all.find((r) => r.state === "ready" && r.region.readoutKey === key) ?? null;
    /* The pictures on a range's sheet: its own sheet regions when it has them, else the read-out map of the same name. */
    const sheetMaps = (key) => {
      const own = all.filter((r) => r.state === "ready" && (r.region.sheetOf === key || r.region.alsoIn === key));
      if (own.length) return own;
      const one = byKey(key);
      return one ? [one] : [];
    };
    return { state, status, regions, byKey, sheetMaps, times: [...cache.current.values()].map((v) => v.ms), ...(previewed.length ? { previewed } : {}) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, failed, scenes, bad, cfg, day, isCached, tick, B, preview, wide, sheet]);
  /* A status field anyone can read (Safari's Web Inspector on the phone, or a test): window.tabulatorRegional. */
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.tabulatorRegional = {
      state: out.state, status: out.status ?? null, dayMs: out.times ?? [],
      regions: Object.fromEntries(Object.entries(out.regions ?? {}).map(([k, r]) => [k, { state: r.state, status: r.status ?? null, ...(r.note ? { note: r.note } : {}), ...(r.preview ? { preview: true } : {}) }])),
      ...(out.previewed ? { previewed: out.previewed } : {}),
    };
  }, [out]);
  return out;
}
