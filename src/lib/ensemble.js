/* The ensemble warning on the resort sheet (Brian, 2026-12-23; switch forecast.ensembleWarning).
 * Pure: what to mark and what to say, from the `ens` field scripts/blend/ens-check.js writes on each day
 * (lib/ours.js passes it through). It changes no number. The app never loads the ensemble file. */
import { cmToIn, snowTxt, snowUnit } from "./units.js";
import { fromIso, weekdayShort } from "./dates.js";

/** A day's amount as printed beside the warning: the range chart rounds inches to the half inch
 *  (RangeChart's label), the day list and everything in cm use snowTxt. */
export function shownSnow(cm, metric, chart = false) {
  return chart && !metric ? String(Math.round(cmToIn(cm) * 2) / 2) : snowTxt(cm, metric);
}

/** null: nothing to say (projected, or checked and not above). "over": mark it. "unchecked": say so.
 *  A day with no `ens`, or one that cannot be read, is unchecked, never passed. "over" also needs our number to
 *  still be higher than the highest run once both are rounded as printed. */
export function ensDay(d, metric, chart = false) {
  if (!d || d.projected) return null;
  const e = d.ens;
  if (!e || e.missing || typeof e.over !== "boolean" || ![e.min, e.max].every(Number.isFinite) || !(e.n > 0)) return "unchecked";
  if (!e.over || !Number.isFinite(d.snow)) return null;
  return Number(shownSnow(d.snow, metric, chart)) > Number(shownSnow(e.max, metric, chart)) ? "over" : null;
}

export const dayName = (date) => `${weekdayShort(date)} ${fromIso(date).getDate()}`;

/** "Ensemble run: Dec 23, 00z." from the file's run time (UTC), or null. */
export function runLine(init) {
  const t = new Date(init ?? NaN);
  if (!Number.isFinite(t.getTime())) return null;
  const day = t.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return `Ensemble run: ${day}, ${String(t.getUTCHours()).padStart(2, "0")}z.`;
}

/** The lines under the chart for the days in view: { over: [sentence], unchecked: sentence | null }. */
export function ensNotes(days, metric, chart = false) {
  const u = snowUnit(metric);
  const over = [], unchecked = [];
  for (const d of days) {
    const state = ensDay(d, metric, chart);
    if (state === "unchecked") unchecked.push(dayName(d.date));
    if (state !== "over") continue;
    const show = (cm) => shownSnow(cm, metric, chart);
    over.push(`${dayName(d.date)}: our ${show(d.snow)}${u} is above all ${d.ens.n} ensemble runs (${show(d.ens.min)} to ${show(d.ens.max)}${u}). Treat it as a high-end number.`);
  }
  return {
    over,
    unchecked: unchecked.length ? `${unchecked.join(", ")}: Ensemble check unavailable for ${unchecked.length > 1 ? "these days" : "this day"}.` : null,
  };
}
