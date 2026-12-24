import { rank } from "./rank.js";
import { localToday } from "./dates.js";
import { coldLow } from "./temps.js";
import { windowWind } from "./wind.js";
import {
  HISTORY_DAYS,
  COLD_RED, COLD_AMBER_LO, COLD_AMBER_HI,
  WARM_AMBER_LO, WARM_AMBER_HI, WARM_RED,
  WIND_AMBER, WIND_RED,
} from "./constants.js";

/** The three days before the window, summed from our own archive of
 *  Snow-Forecast's day-0 nowcast (public/history.json).
 *
 *  Returns null — never 0 — when the archive doesn't reach back far enough.
 *  A missing base and a bare mountain look identical as a number and are
 *  opposite as a decision, so the UI must be able to tell them apart. */
export function before(history, resortId, startDate, days = HISTORY_DAYS) {
  if (!history || !startDate) return null;
  const start = new Date(`${startDate}T12:00:00Z`);
  let sum = 0;
  let found = 0;
  for (let i = 1; i <= days; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() - i);
    const v = history[d.toISOString().slice(0, 10)]?.[resortId];
    if (typeof v === "number") { sum += v; found++; }
  }
  return found === days ? Number(sum.toFixed(2)) : null;
}

/** Scores one resort against a window of forecast days. All units metric,
 *  matching forecast.json.
 *
 *  `before` is the three days before TODAY, whatever the window is. It used to
 *  be the three days before the window's first day, so the same resort showed
 *  0.4" in a trip table and 0" on its sheet (the sheet has always read today).
 *  It is a fact about the mountain now, so it has one anchor everywhere.
 *  `today` is a parameter only so tests can pin it. */
export function score(resort, a, b, history, today = localToday()) {
  const win = resort.days.slice(a, b + 1);
  const nums = (arr) => arr.filter((x) => typeof x === "number" && Number.isFinite(x));

  /* Projected days (lib/projections.js) are shown but never scored: the total,
     the markers, the rank and the verdict all stand on Snow-Forecast's own
     days. Their snow is reported separately as `projected`. With the switch
     off there are no projected days and this is exactly the old behaviour. */
  const fc = win.filter((d) => !d.projected);
  const pj = win.filter((d) => d.projected);

  const tempMax = nums(fc.map((d) => d.tempMax));
  const tempMin = nums(fc.map((d) => d.tempMin));
  // Lift-hours low where our temperature model supplied one (lib/temps.js).
  const coldMin = nums(fc.map(coldLow));
  const { wind, windHeld } = windowWind(fc);
  const freeze = nums(fc.map((d) => d.freezeMin));

  let cum = 0;
  const out = {
    ...resort,
    /* `win` stays Snow-Forecast's days, so every existing reader — rank,
       voice, verdict, table, chart — is unchanged by projections. The range
       chart and the sheet's date line read `winAll`. */
    win: fc,
    winAll: win,
    cumulative: fc.map((d) => (cum += d.snow ?? 0)),
    /* Switch season.observedDepth: `observed` (lib/observed.js) is on the resort, and its 3-day sum of daily depth rises is the number,
       null included (dropped from the rank, never Snow-Forecast's). Absent: the old sum. */
    before: resort.observed ? resort.observed.gainCm : before(history, resort.id, today),
    total: Number(fc.reduce((s, d) => s + (d.snow ?? 0), 0).toFixed(2)),
    /* A window that holds only projected days has no forecast total at all. `total` stays 0 so the sort and rank keep
       working; this flag is what the screens read, so they never show that 0 as "no snow" (missing is not zero). */
    noForecast: win.length > 0 && fc.length === 0,
    projected: pj.length ? Number(pj.reduce((s, d) => s + (d.snow ?? 0), 0).toFixed(2)) : null,
    hi: tempMax.length ? Math.max(...tempMax) : null,
    lo: coldMin.length ? Math.min(...coldMin) : null,
    loNight: tempMin.length ? Math.min(...tempMin) : null,
    wind,
    /* Switch forecast.summitWind: a forecast day with no wind from anywhere. Never set with the switch off. */
    ...(windHeld ? { windHeld: true } : {}),
    freezeMin: freeze.length ? Math.min(...freeze) : null,
  };
  /* Attached here rather than at the sort, so the table, the verdict and
     anything added later cannot disagree about which resort is best. */
  return { ...out, rank: rank(out) };
}

/** Severity of the temperature reading, worst-first.
 *
 *  Temperature is bad in two directions and shares one column, so the marker
 *  answers "is temperature a problem, and how much" rather than naming which
 *  direction — the number in the cell tells you that. Cold is judged on the
 *  window's minimum, warm on its maximum; whichever is worse wins. */
export function tempSeverity(hi, lo) {
  if (lo != null && lo <= COLD_RED) return "red";
  if (hi != null && hi > WARM_RED) return "red";
  if (lo != null && lo >= COLD_AMBER_LO && lo <= COLD_AMBER_HI) return "amber";
  if (hi != null && hi >= WARM_AMBER_LO && hi <= WARM_AMBER_HI) return "amber";
  return null;
}

/** Wind is bad in one direction only, so this is a simple ladder. */
export function windSeverity(w) {
  if (w == null) return null;
  if (w >= WIND_RED) return "red";
  if (w >= WIND_AMBER) return "amber";
  return null;
}

/** Absent data raises nothing — a partial scrape must not mark every resort
 *  dangerous. Both helpers return null rather than a severity for null input. */
export const flags = (r) => ({
  temp: tempSeverity(r.hi, r.lo),
  wind: windSeverity(r.wind),
});

/** Snow-Forecast gives freezing level per period, so rain-vs-snow can be read
 *  rather than inferred from temperature. True when the freezing level sits
 *  above the mid station for the whole window — precipitation arrives as rain. */
export const rainRisk = (r) =>
  r.freezeMin != null && r.elevation?.mid != null && r.freezeMin > r.elevation.mid;
