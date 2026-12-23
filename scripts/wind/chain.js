/* The wind chain: one summit-or-best-available wind per resort and lift day.
 * Spec: claude/wind-veto-spec-2026-12-22.md, sections 1-3. Pure functions, no network, no files.
 *
 *   step 1  Snow-Forecast top tier, the higher of AM and PM (raised by a NEWER mid scrape)
 *   step 2  the highest of every other source that covers the day, gust or steady
 *   step 3  nothing: windMax null, a gap. Never 0.
 *
 * Everything is km/h. None of this is scored: it is a safety rule, not an accuracy claim. */
import { zonedToUtc } from "../archive/common.js";

export const VERSION = "wind-chain-1";
export const RULE = "strongest forecast wind, 08:00-16:00 local";
export const MPH_KMH = 1.60934; // the app's own factor (src/lib/constants.js)
export const VETO_KMH = 45 * MPH_KMH;
const SHOWN_OVER_KMH = 46 * MPH_KMH;
export const RED_KMH = 31 * MPH_KMH; // the app's red wind marker (WIND_RED, ">=")
export const MAX_KMH = 300;
export const LIFT_START = 8;
export const LIFT_END = 16;
export const DAYS = 7; // local today through today + 6
export const GAP_HOURS = 6;
const COVER_H = 6;
const MEMBER_SHARE = 0.8;
const H = 3600e3;

/* Sources, limits, codes and paid/public, in one place (section 2). Table order breaks ties. `age` is the time the limit
   is measured from; it also tells one run from another. */
const S = (code, source, variable, age, limitH, extra = {}) =>
  Object.freeze({ code, source, variable, age, limitH, tier: null, model: null, members: null, periods: false, paid: false, ...extra });
export const SOURCES = Object.freeze([
  S("paid-top", "snow-forecast", "wind_speed", "fetched", 26, { tier: "top", periods: true, paid: true }),
  S("paid-mid", "snow-forecast", "wind_speed", "fetched", 26, { tier: "mid", periods: true, paid: true }),
  S("nws-gust", "nws", "wind_gust", "fetched", 26),
  S("nws-steady", "nws", "wind_speed", "fetched", 26),
  S("ecmwf-gust", "dynamical-ens", "gust_max", "issued", 42, { model: "ecmwf_ifs_ens", members: 51 }),
  S("ecmwf-steady", "dynamical-ens", "wind_speed_max", "issued", 42, { model: "ecmwf_ifs_ens", members: 51 }),
  S("gefs-steady", "dynamical-ens", "wind_speed_max", "issued", 42, { model: "gefs", members: 31 }),
  S("aifs-steady", "dynamical-ens", "wind_speed_max", "issued", 42, { model: "ecmwf_aifs_ens", members: 51 }),
  S("ecmwf-om-steady", "open-meteo-ensemble", "wind_speed_max", "fetched", 28, { model: "ecmwf_ifs025", members: 51 }),
  S("nbm-steady", "nbm", "wind_speed_max", "issued", 24, { model: "nbm" }),
  S("hrrr-steady", "noaa-hrrr", "wind_speed_max", "issued", 18, { model: "hrrr" }),
  S("hrdps-steady", "msc-hrdps", "wind_speed_max", "issued", 18, { model: "hrdps" }),
]);

const sourceFor = (s) => SOURCES.find((c) => c.source === s.source && c.variable === s.variable
  && (c.tier === null || c.tier === s.tier) && (c.model === null || c.model === s.model));

const fmts = new Map();
/** The calendar date (YYYY-MM-DD) of an instant in an IANA zone. */
export function localDate(ms, tz) {
  let f = fmts.get(tz);
  if (!f) fmts.set(tz, (f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(new Date(ms));
}
export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
export const liftWindow = (date, tz) => [Date.parse(zonedToUtc(date, LIFT_START, tz)), Date.parse(zonedToUtc(date, LIFT_END, tz))];

const usable = (v) => typeof v === "number" && Number.isFinite(v);
const maxOf = (a) => a.reduce((m, v) => (v > m ? v : m), -Infinity);
export function median(values) {
  const a = [...values].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/** A value in range, or null. Out of range is counted, never clipped and never zero. */
function inRange(v, code, stats) {
  if (v === null || v === undefined) return null;
  if (!usable(v) || v < 0 || v > MAX_KMH) { stats.outOfRange[code] = (stats.outOfRange[code] ?? 0) + 1; return null; }
  return v;
}

/** series (chain_read.py) → Map "resort|code" → runs, newest first. A unit other than km/h throws. */
export function indexSeries(series, resorts, stats) {
  const tzOf = new Map(resorts.map((r) => [r.id, r.tz]));
  const byKey = new Map();
  for (const s of series) {
    const src = sourceFor(s);
    const tz = tzOf.get(s.resort);
    if (!src || !tz) continue;
    if (s.unit !== "km/h") throw new Error(`wrong unit on ${src.code}: expected km/h`);
    const at = s[src.age];
    if (!usable(at)) throw new Error(`a ${src.code} row has no ${src.age} time`);
    const t = at * 1000;
    const key = `${s.resort}|${src.code}`;
    let runs = byKey.get(key);
    if (!runs) byKey.set(key, (runs = new Map()));
    let run = runs.get(t);
    if (!run) runs.set(t, (run = { t, members: new Map(), pages: new Map() }));
    for (const [start, end, raw] of s.blocks) {
      const v = inRange(raw, src.code, stats);
      if (v === null) continue;
      if (src.periods) {
        const period = s.period;
        if (period !== "am" && period !== "pm") continue; // night is never used
        const date = localDate(start * 1000, tz);
        let page = run.pages.get(s.station);
        if (!page) run.pages.set(s.station, (page = new Map()));
        const day = page.get(date) ?? {};
        day[period] = day[period] === undefined ? v : Math.max(day[period], v);
        page.set(date, day);
      } else {
        const m = s.member ?? -1;
        let list = run.members.get(m);
        if (!list) run.members.set(m, (list = []));
        list.push([start * 1000, end * 1000, v]);
      }
    }
  }
  for (const [key, runs] of byKey) byKey.set(key, [...runs.values()].sort((a, b) => b.t - a.t));
  return byKey;
}

/* The counted blocks of one member: every block that overlaps the lift window at all. Returns its highest value, or null
   when together they cover less than `need` of the window. */
function memberValue(blocks, [w0, w1], need) {
  const hit = blocks.filter(([a, b]) => a < w1 && b > w0).sort((x, y) => x[0] - y[0]);
  if (!hit.length) return null;
  let covered = 0, upTo = w0;
  for (const [a, b] of hit) {
    const from = Math.max(a, upTo), to = Math.min(b, w1);
    if (to > from) { covered += to - from; upTo = to; }
  }
  return covered >= need ? maxOf(hit.map((x) => x[2])) : null;
}

/* Snow-Forecast snapshot rule (section 3, point 3): the newest snapshot inside the age limit with BOTH AM and PM; on today
   only, if none has both, PM alone counts. Two pages: the higher of the two from the same snapshot. */
function periodValue(runs, src, date, isToday, now, pageCount) {
  const fresh = runs.filter((r) => now - r.t <= src.limitH * H);
  const read = (run) => {
    const days = [...run.pages.values()].map((p) => p.get(date)).filter(Boolean);
    const am = days.map((d) => d.am).filter(usable), pm = days.map((d) => d.pm).filter(usable);
    return { am, pm, pages: days.length };
  };
  let pick = null;
  for (const run of fresh) { const g = read(run); if (g.am.length && g.pm.length) { pick = { run, ...g }; break; } }
  if (!pick && isToday) for (const run of fresh) { const g = read(run); if (g.pm.length) { pick = { run, ...g }; break; } }
  if (!pick) return null;
  return { v: maxOf([...pick.am, ...pick.pm]), t: pick.run.t, onePage: pageCount > 1 && pick.pages < pageCount };
}

/* Every other source (section 3, points 7 and 8): the newest run inside the age limit that covers the day. */
function blockValue(runs, src, window, need, now) {
  for (const run of runs) {
    if (now - run.t > src.limitH * H) return null; // newest first: everything after is older still
    const values = [...run.members.values()].map((b) => memberValue(b, window, need)).filter((v) => v !== null);
    if (src.members) {
      if (values.length >= Math.ceil(MEMBER_SHARE * src.members)) return { v: median(values), t: run.t };
    } else if (values.length) return { v: maxOf(values), t: run.t };
  }
  return null;
}

/* public/forecast.json as paid-mid (section 3, point 6). Its `periods` hold the first page only for the two-page resorts,
   so those take the higher of periods and windMax. */
function forecastValue(doc, resort, date, isToday, now, stats) {
  if (!doc) return null;
  const src = SOURCES[1];
  const t = Date.parse(doc.generatedAt);
  if (!Number.isFinite(t) || now - t > src.limitH * H) return null;
  const day = doc.resorts?.find((r) => r.id === resort.id)?.days?.find((d) => d.date === date);
  if (!day) return null;
  const wind = (name) => (day.periods ?? []).filter((p) => p.name === name).map((p) => inRange(p.wind, src.code, stats)).filter((v) => v !== null);
  const am = wind("am"), pm = wind("pm");
  if (!pm.length || (!am.length && !isToday)) return null;
  const all = [...am, ...pm];
  if (resort.slugs.length > 1) { const w = inRange(day.windMax, src.code, stats); if (w !== null) all.push(w); }
  return { v: maxOf(all), t, onePage: false };
}

/** What gets stored: unrounded, except over 45 but under 46 mph is stored as 46 so it never shows as "45". */
export const storedValue = (v) => (v > VETO_KMH && v < SHOWN_OVER_KMH ? SHOWN_OVER_KMH : v);

/** resorts: resorts.json app entries; series: chain_read.py; forecast: public/forecast.json or null; now: ms.
 *  Returns { resorts: { id: [day] }, stats }. A day: { date, ahead, windMax, until, step: 1|2|null, code, raised,
 *  onePage, step1, alts: { code: value } }. `step1` and `alts` hold unrounded values and must never be printed. */
export function runChain({ resorts, series, forecast = null, now, paidOff = false }) {
  if (forecast && !paidOff && forecast.units?.wind !== "km/h") throw new Error("wrong unit on paid-mid: forecast.json wind is not km/h");
  const stats = { outOfRange: {}, newest: {}, tooOld: {}, omitted: 0 };
  const sources = SOURCES.filter((s) => !(paidOff && s.paid));
  const index = indexSeries(paidOff ? series.filter((s) => !sourceFor(s)?.paid) : series, resorts, stats);
  const doc = paidOff ? null : forecast;

  // Each source's newest run, and how many distinct runs are past their limit.
  const times = new Map(sources.map((s) => [s.code, new Set()]));
  for (const [key, runs] of index) for (const r of runs) times.get(key.split("|")[1])?.add(r.t);
  const docT = Date.parse(doc?.generatedAt);
  if (Number.isFinite(docT)) times.get("paid-mid").add(docT);
  for (const s of sources) {
    const all = [...times.get(s.code)];
    stats.newest[s.code] = all.length ? maxOf(all) : null;
    stats.tooOld[s.code] = all.filter((t) => now - t > s.limitH * H).length;
  }

  const out = {};
  for (const resort of resorts) {
    const today = localDate(now, resort.tz);
    const list = (out[resort.id] = []);
    for (let ahead = 0; ahead < DAYS; ahead++) {
      const date = addDays(today, ahead);
      const window = liftWindow(date, resort.tz);
      const isToday = ahead === 0;
      const need = isToday ? Math.min(COVER_H * H, Math.max(0, window[1] - now)) : COVER_H * H;

      const got = {};
      for (const src of sources) {
        const runs = index.get(`${resort.id}|${src.code}`) ?? [];
        const g = src.periods ? periodValue(runs, src, date, isToday, now, resort.slugs.length) : blockValue(runs, src, window, need, now);
        if (g) got[src.code] = { ...g, limitH: src.limitH };
      }
      if (!paidOff) {
        const f = forecastValue(doc, resort, date, isToday, now, stats);
        if (f && (!got["paid-mid"] || f.t > got["paid-mid"].t)) got["paid-mid"] = { ...f, limitH: SOURCES[1].limitH };
      }

      const top = got["paid-top"], mid = got["paid-mid"];
      const alts = Object.fromEntries(Object.entries(got).filter(([c]) => c !== "paid-top").map(([c, g]) => [c, g.v]));
      let win = null, step = null, code = null, raised = false;
      if (top) {
        raised = !!mid && mid.t > top.t && mid.v > top.v;
        win = raised ? mid : top;
        step = 1;
        code = "paid-top";
      } else {
        for (const src of sources) {
          const g = got[src.code];
          if (src.code !== "paid-top" && g && (!win || g.v > win.v)) { win = g; code = src.code; }
        }
        if (win) step = 2;
      }

      if (!win && isToday && now >= window[1]) { stats.omitted++; continue; } // lifts are shut: not a gap
      list.push({
        date, ahead,
        windMax: win ? storedValue(win.v) : null,
        until: new Date(win ? win.t + win.limitH * H : now + GAP_HOURS * H).toISOString(),
        step, code, raised, onePage: !!top?.onePage || (!top && !!mid?.onePage),
        step1: top ? win.v : null, alts,
      });
    }
  }
  return { resorts: out, stats };
}

/** The published file (section 5): no source, step or label. */
export function windDoc(result, now, forecastGeneratedAt = null) {
  return {
    version: VERSION,
    generatedAt: new Date(now).toISOString(),
    // The stamp of the forecast.json this run read (a time, no wind value): the app compares it with the one it has.
    forecastGeneratedAt,
    units: { wind: "km/h" },
    rule: RULE,
    resorts: Object.fromEntries(Object.entries(result.resorts).map(([id, days]) =>
      [id, { days: days.map(({ date, windMax, until }) => ({ date, windMax, until })) }])),
  };
}
