import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadGrids } from "./terrainGrids.js";
import { drawDay, regionalProblem } from "./regionalMap.js";

/* The regional map's data (pilot, flag radar.regionalMap). `base` is the folder that holds index.json, the two grid PNGs and the
   relief; `sheets` = { blendStamp, resorts: { id: sheet } } (regionalMap.regionalProblem).
   state: "off" | "loading" | "ready" | "hidden" (the numbers did not match the sheet, or the data is older than the terrain rule)
        | "failed" (could not be fetched or decoded). Anything but "ready" means: no section. Never a half-drawn map:
   `day(k)` exists only in "ready", and a day whose field cannot be built hides the whole section.
   Days are drawn on demand and cached; once the last day (the inline still) is up, the others are warmed one per idle slice so
   playback never waits. */
export function useRegionalMap({ base, enabled, sheets, now = Date.now() }) {
  const [data, setData] = useState(null);                 // { L, grids }
  const [failed, setFailed] = useState(false);
  const cache = useRef(new Map());
  const times = useRef([]);
  const [bad, setBad] = useState(null);                   // a day that could not be drawn: the section hides
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    cache.current = new Map(); times.current = []; setData(null); setFailed(false); setBad(null);
    fetch(`${base}index.json`, { cache: "no-cache" })
      .then((r) => { if (!r.ok) throw new Error(`index.json: HTTP ${r.status}`); return r.json(); })
      .then(async (L) => ({ L, grids: await loadGrids(base, L, L.nbm_cycle) }))
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { console.warn("regional map: not shown", e); if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [enabled, base]);

  const problem = useMemo(() => (data ? regionalProblem(data.L, sheets, now) : null), [data, sheets, now]);
  const day = useCallback((k) => {
    if (!data || problem) return null;
    if (!cache.current.has(k)) {
      let d;
      try { d = drawDay(data.L, data.grids, k); } catch (e) { d = { hidden: String(e.message || e) }; }
      if (d.hidden) { console.warn("regional map: not shown:", d.hidden); setBad(d.hidden); return null; }
      times.current[k] = d.ms;
      cache.current.set(k, d);
    }
    return cache.current.get(k);
  }, [data, problem]);

  const n = data?.L.dates.length ?? 0;
  const ready = !!data && !problem && !bad;
  useEffect(() => {                                       // first the last day (the still), then the rest, one per slice
    if (!ready) return undefined;
    let alive = true, h = 0;
    const order = [n - 1, ...[...Array(n - 1).keys()]];
    let i = 0;
    const step = () => {
      if (!alive) return;
      if (i >= order.length) { setTick((t) => t + 1); return; }
      day(order[i++]);
      setTick((t) => t + 1);
      h = setTimeout(step, 0);
    };
    h = setTimeout(step, 0);
    return () => { alive = false; clearTimeout(h); };
  }, [ready, n, day]);

  if (!enabled) return { state: "off" };
  if (failed) return { state: "failed" };
  if (!data) return { state: "loading" };
  if (problem) return { state: "hidden", reason: problem };
  if (bad) return { state: "hidden", reason: bad };
  const still = cache.current.get(n - 1) ?? null;
  return { state: still ? "ready" : "loading", L: data.L, day, still, times: times.current, tick, relief: `${base}${data.L.relief}` };
}
