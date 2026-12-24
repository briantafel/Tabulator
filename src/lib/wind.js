/* Wind from the wind chain (public/wind.json, scripts/wind), behind the switch forecast.summitWind.
 * Spec: claude/wind-veto-spec-2026-12-22.md, sections 3 and 5.
 *
 * With the switch off none of this runs: applyWind is not called and no day ever carries windGap, so
 * windowWind is the plain "windiest day" the app has always shown.
 *
 * A missing wind is never zero. A day with no value from any rule is a GAP (windMax null, windGap true):
 * it shows as a dash, and it holds the resort back from being the pick unless a known day is already
 * over the deal breaker. */
import { VETO_WIND } from "./constants.js";

/* Palisades and Park City: the scrape merges windMax across both pages but keeps only the first page's
   periods, so their mid-mountain fallback has to look at both. Listed here, not read from resorts.json,
   because some workflow steps run with src/lib alone; test/wind-app.test.js holds the two together. */
export const TWO_PAGE = new Set(["palisades", "park-city"]);

const num = (x) => typeof x === "number" && Number.isFinite(x);

function midWind(id, day) {
  const w = (day.periods ?? []).filter((p) => p.name === "am" || p.name === "pm").map((p) => p.wind);
  if (TWO_PAGE.has(id)) w.push(day.windMax);
  const known = w.filter(num);
  return known.length ? Math.max(...known) : null;
}

/* Just over the deal breaker would print as "45" beside a veto: round it up to 46, as the chain does (spec 3.10). */
const MPH46 = 46 * 1.60934;
const shown = (w) => (w > VETO_WIND && w < MPH46 ? MPH46 : w);

/** The file's days for one resort, by date. A file in any other unit is not read at all, loudly. */
function entriesOf(wind, id) {
  if (!wind) return null;
  if (wind.units?.wind !== "km/h") return null;
  const days = wind.resorts?.[id]?.days;
  return Array.isArray(days) ? new Map(days.map((d) => [d.date, d])) : null;
}

const live = (e, now) => !!e && (e.windMax === null || num(e.windMax)) && Date.parse(e.until) > now;

/** Is any value in the file still inside its time limit? False for a missing file: Settings says so. */
export function windCurrent(wind, now = Date.now()) {
  if (!wind || wind.units?.wind !== "km/h") return false;
  return Object.values(wind.resorts ?? {}).some((r) => (r.days ?? []).some((e) => live(e, now)));
}

/** The feed with each forecast day's windMax replaced by the chain's value. Projected days are untouched.
 *  Run it whenever the switch is on, with or without a file, so a day with no wind is still a gap. */
export function applyWind(feed, wind, now = Date.now()) {
  if (!feed?.resorts) return feed;
  if (wind && wind.units?.wind !== "km/h") console.warn(`wind.json is in ${JSON.stringify(wind.units?.wind)}, not km/h: not used`);
  /* forecast.json newer than the one the build read: the chain has not seen these numbers, so a stronger
     mid-mountain wind there must not be hidden by the older value. The file's own build time can't answer
     this (a scrape is stamped when it starts and goes live minutes later). A missing stamp counts as unseen. */
  const unseen = !(Date.parse(wind?.forecastGeneratedAt) >= Date.parse(feed.generatedAt));
  return {
    ...feed,
    resorts: feed.resorts.map((r) => {
      const entries = entriesOf(wind, r.id);
      return {
        ...r,
        days: (r.days ?? []).map((d) => {
          if (d.projected) return d;
          const e = entries?.get(d.date);
          let w;
          if (!live(e, now)) w = num(d.windMax) ? d.windMax : null;
          else if (e.windMax === null) w = midWind(r.id, d);
          else {
            const mid = unseen ? midWind(r.id, d) : null;
            w = mid == null ? e.windMax : Math.max(e.windMax, mid);
          }
          return w == null ? { ...d, windMax: null, windGap: true } : { ...d, windMax: shown(w) };
        }),
      };
    }),
  };
}

/** A window's wind, from its forecast days: the windiest day, unless a day is a gap. Then a known day over
 *  the deal breaker still speaks (vetoed); otherwise the wind is unknown and the resort is held. */
export function windowWind(days) {
  const known = (days ?? []).map((d) => d.windMax).filter(num);
  const top = known.length ? Math.max(...known) : null;
  const gap = (days ?? []).some((d) => d.windGap);
  if (gap && !(top != null && top > VETO_WIND)) return { wind: null, windHeld: true };
  return { wind: top, windHeld: false };
}
