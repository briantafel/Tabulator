import resortData from "../data/resorts.json" with { type: "json" };
import { blendFresh } from "./ours.js";

/* The sheet's skeleton from OUR files, for when Snow-Forecast's scrape is missing or old.
 *
 * Why (Brian, 2026-12-18): forecast.json is the app's backbone (resort list, dates, temps, wind), and the scrape is
 * blocked on some days. The app threw "forecast.json has no resorts" or showed a stale day as current. Everything
 * but wind and the base/top depths already exists in our own files:
 *   resort list      src/data/resorts.json (the app's resorts, not archiveOnly)
 *   dates + snow     public/blend-forecast.json, leads 0-5 (six days, the sheet's horizon)
 *   temps            public/temps.json, hi/lo in C
 *   wind             blend-forecast.json windMax (km/h) when forecast.modelWind put it there (scripts/blend/nbm-wind.js: NBM 10 m
 *                    SUSTAINED wind, max over lift hours; not a gust, not scored). The 45 mph veto then applies to it like to any
 *                    wind, and the app labels it "model wind". A day without it stays null.
 * What it does NOT have, and never invents:
 *   wind             a day with no model wind has windMax null. Readers filter nulls (scoring, voice, verdict), so that is NO
 *                    veto for the day, not a calm day. The feed says so (skeleton.noWind / windDays) and the app shows it.
 *   depths, summary, periods, freezing level   absent (empty), shown as unknown.
 * A resort is dropped, not zero-filled, if any of its six days has no snow number; the drop is counted and listed.
 * Used only when forecast.json is absent or older than SKELETON_AFTER_H AND the blend is fresh (36 h, ours.js). Off
 * with flags.json `forecast.skeleton: "off"` (the default when the key is missing), which restores today's behaviour. */
export const SKELETON_AFTER_H = 30;
export const SKELETON_DAYS = 6;

const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** Should the skeleton replace this scrape? `forecast` may be null (file missing). */
export function needsSkeleton(forecast, now = Date.now()) {
  if (!forecast?.resorts?.length) return true;
  const t = Date.parse(forecast.generatedAt);
  return !Number.isFinite(t) || now - t > SKELETON_AFTER_H * 3600e3;
}

/** forecast.json-shaped feed built from the blend and temps, or null when it cannot be built honestly
 *  (blend missing/old, or no resort has all six days of snow). */
export function buildSkeleton({ blend, temps, now = Date.now(), meta = resortData.resorts.filter((r) => !r.archiveOnly) } = {}) {
  if (!blendFresh(blend, now)) return null;
  const tempBy = temps?.resorts ?? {};
  const dropped = [];
  const resorts = [];
  for (const r of meta) {
    const bd = (blend.resorts?.[r.id]?.days ?? []).filter((d) => !d.projected && typeof d.date === "string").slice(0, SKELETON_DAYS);
    if (bd.length < SKELETON_DAYS || bd.some((d) => num(d.snow) == null)) { dropped.push(r.id); continue; }
    const td = new Map((tempBy[r.id]?.days ?? []).map((d) => [d.date, d]));
    const mid = num(tempBy[r.id]?.elevation);
    resorts.push({
      id: r.id, name: r.name, region: r.region, slugs: r.slugs,
      elevation: mid == null ? {} : { mid },
      days: bd.map((d) => {
        const at = new Date(`${d.date}T12:00:00`);
        const t = td.get(d.date);
        return { date: d.date, label: `${WEEKDAY[at.getDay()]}${at.getDate()}`, snow: d.snow, periods: [],
          tempMax: num(t?.hi), tempMin: num(t?.lo), windMax: num(d.windMax) };
      }),
      summary: {}, depths: {}, units: { snow: "cm", temp: "C", wind: "km/h", elevation: "m" },
    });
  }
  if (!resorts.length) return null;
  // One date axis for the whole sheet: the feed reads dates off the first resort, so all must agree.
  const axis = resorts[0].days.map((d) => d.date).join();
  const ok = resorts.filter((r) => r.days.map((d) => d.date).join() === axis);
  for (const r of resorts) if (!ok.includes(r)) dropped.push(r.id);
  const windDays = ok.reduce((n, r) => n + r.days.filter((d) => d.windMax != null).length, 0);
  return {
    generatedAt: blend.fetchedAt ?? blend.generatedAt,
    source: "tabulator-skeleton", tier: "ours",
    units: { snow: "cm", temp: "C", wind: "km/h", elevation: "m" },
    horizonDays: SKELETON_DAYS,
    skeleton: { noWind: windDays === 0, windModel: windDays ? "nbm-10m" : null, windDays, totalDays: ok.length * SKELETON_DAYS, dropped, built: ok.length },
    resorts: ok,
  };
}
