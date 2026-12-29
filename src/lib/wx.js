/* The weather strip in the maximized resort sheet.
 *
 * Source is the US National Weather Service, api.weather.gov. Brian:
 * "we'll need to build a URL list of that data, which is pulling from
 * weather.gov. We will need to get the ski resort data, not the town data."
 *
 * We do, and it is worth saying how, because it is the whole reason this
 * works: NWS is not a place-name API. You hand it a COORDINATE —
 * /points/{lat},{lon} — and it answers for the ~2.5km grid cell that
 * coordinate falls in. Give it the mountain and you get the mountain.
 * Snowbird's base coordinate comes back labelled "Snowbird UT, elevation
 * 9,298 ft" rather than Salt Lake City, four thousand feet below it.
 *
 * Two limits, both real:
 *   - NWS is UNITED STATES ONLY. The four Canadian resorts (Revelstoke,
 *     Whistler, Lake Louise, Kicking Horse) come from Environment Canada
 *     instead (scripts/eccc.js, 2026-10-31): the forecast for the nearest
 *     town, mapped into this same shape, so this file treats both alike.
 *   - 2.5km is a grid cell, not a summit. It is the mountain's neighbourhood
 *     at roughly the right elevation, which is the useful answer, but it is
 *     not a point forecast for the top of the tram.
 */

import { WX_ICONS } from "./wx-icons.js";

/** NWS writes prose, not codes. Its `shortForecast` is a human phrase —
 *  "Heavy Snow", "Chance Rain Showers then Slight Chance Snow Showers" — so
 *  the mapping is ordered and first-match-wins, worst-and-most-specific
 *  first. Snow beats rain in a mixed phrase because snow is the thing this
 *  app exists to find; "blizzard" beats plain "snow" because it is worse.
 *
 *  Anything unmatched falls to `cloudy` rather than to nothing: a missing
 *  icon in a six-column row reads as a broken build, and "we are not sure"
 *  is closer to cloudy than to sunshine. */
const ICON_RULES = [
  [/blizzard/i, "snow--blizzard"],
  [/heavy snow|snow at times heavy/i, "snow--heavy"],
  [/wintry|freezing rain|ice pellet/i, "wintry-mix"],
  [/sleet/i, "sleet"],
  // Rain and snow together: Carbon's sleet glyph is a snowflake beside rain
  // streaks. Must sit above the plain snow rules, which would claim it.
  [/rain\s+(and|&)\s+snow|snow\s+(and|&)\s+rain/i, "sleet"],
  [/blowing snow|snow.*wind|wind.*snow/i, "windy--snow"],
  // Environment Canada: "Chance of rain showers or wet flurries".
  [/rain.*(or|and).*flurr|flurr.*(or|and).*rain|wet flurr/i, "sleet"],
  [/scattered.*snow|snow shower|isolated.*snow|chance.*(snow|flurr)|periods of snow/i, "snow--scattered"],
  [/snow|flurr/i, "snow"],
  [/heavy rain|t-storm|thunderstorm/i, "rain--heavy"],
  [/drizzle/i, "rain--drizzle"],
  [/scattered.*(rain|shower)|isolated.*(rain|shower)|chance.*(rain|shower)|rain shower/i, "rain--scattered"],
  [/rain|showers/i, "rain"],
  [/wind|breezy|blustery/i, "windy--strong"],
  // Environment Canada writes "a mix of sun and cloud", "a few clouds",
  // "mainly sunny", "cloudy periods" where the NWS writes "partly cloudy".
  [/mostly sunny|partly cloudy|mix of sun and cloud|a few clouds|mainly sunny/i, "partly-cloudy"],
  [/mostly cloudy|partly sunny|cloudy periods|mainly cloudy|increasing cloudiness/i, "mostly-cloudy"],
  [/sunny|clear|fair/i, "sun"],
  [/cloud|overcast|fog|haze/i, "cloudy"],
];

export function iconFor(shortForecast) {
  /* The FIRST clause only, matching shortLabel(). "Sunny then Isolated
     T-storms" was drawing a heavy-rain cloud over the word "Sunny" — the
     icon and the label have to describe the same half of the day or the
     column contradicts itself. */
  const t = firstClause(shortForecast);
  for (const [re, name] of ICON_RULES) if (re.test(t)) return name;
  return "cloudy";
}

const firstClause = (s) => String(s ?? "").split(/\s+then\s+/i)[0].trim();

export const iconPaths = (name) => WX_ICONS[name] ?? WX_ICONS.cloudy;

/** NWS phrases run long — "Slight Chance Rain Showers then Mostly Cloudy" is
 *  fifty characters into a column sixty-seven wide. The design gives each
 *  column two lines, so the label has to be short enough to land in them.
 *
 *  Cutting at "then" rather than truncating: a compound phrase describes a
 *  change through the day, and the FIRST half is the one the icon is drawn
 *  from, so keeping them in step matters more than completeness. The rest of
 *  the phrase survives as the cell's title attribute. */
export function shortLabel(shortForecast) {
  if (!shortForecast) return "—";
  let t = firstClause(shortForecast);
  t = t.replace(/^(a )?(slight chance of|chance of|periods of)\s+/i, ""); // Environment Canada
  t = t.replace(/^(Slight Chance|Chance|Isolated|Scattered|Likely)\s+/i, "");
  t = t.replace(/^a (mix of sun and cloud)$/i, "$1").replace(/^a few clouds$/i, "few clouds");
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

/** NWS returns alternating day and night periods, and the design wants one
 *  column per DAY carrying both numbers. A period is a day when
 *  `isDaytime`, so the high comes from the day and the low from the night
 *  that follows it.
 *
 *  The first period is often a night — you open the app in the evening — and
 *  that night has no day of its own. It is dropped rather than rendered as a
 *  half-empty column: a column with a low and no high is a column that looks
 *  like a bug. */
export function toDays(periods, limit = 6) {
  const out = [];
  for (let i = 0; i < (periods?.length ?? 0); i++) {
    const p = periods[i];
    if (!p.isDaytime) continue;
    const night = periods[i + 1];
    out.push({
      date: (p.startTime ?? "").slice(0, 10),
      name: p.name,
      short: p.shortForecast,
      icon: iconFor(p.shortForecast),
      hi: typeof p.temperature === "number" ? p.temperature : null,
      lo: night && !night.isDaytime && typeof night.temperature === "number" ? night.temperature : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/* ---- The same row, from Snow-Forecast instead ----------------------- *
 * Settings can switch the row's source. Snow-Forecast writes a sky per
 * period in its own shorthand — "mod. snow", "snow shwrs", "some clouds" —
 * so each phrase is translated into the NWS wording the icons and labels
 * already understand, rather than given a second set of rules. */
const SF_WORDS = [
  [/^clear/i, "Clear"],
  [/some clouds|part cloud/i, "Partly Cloudy"],
  [/^cloudy|overcast/i, "Cloudy"],
  [/heavy snow/i, "Heavy Snow"],
  [/mod\.? snow/i, "Snow"],
  [/light snow/i, "Light Snow"],
  [/snow shwrs|snow showers/i, "Snow Showers"],
  [/sleet/i, "Sleet"],
  [/freezing|wintry|mixed/i, "Wintry Mix"],
  [/thunder/i, "Thunderstorms"],
  [/heavy rain/i, "Heavy Rain"],
  [/mod\.? rain/i, "Rain"],
  [/light rain|drizzle/i, "Light Rain"],
  [/rain shwrs|rain showers/i, "Rain Showers"],
];

export function sfSky(phrase) {
  const t = String(phrase ?? "").trim();
  if (!t) return null;
  for (const [re, words] of SF_WORDS) if (re.test(t)) return words;
  // Unknown shorthand: spell it out as best we can and let the icon fall to cloudy.
  return t.replace(/shwrs/gi, "showers").replace(/\bmod\.\s*/gi, "").replace(/\b\w/g, (c) => c.toUpperCase());
}

/* Which sky a DAY gets when its morning and afternoon differ: the worse one,
   because that is the half of the day that decides whether you go. */
const SEVERITY = [
  "snow--blizzard", "snow--heavy", "wintry-mix", "sleet", "windy--snow", "snow",
  "snow--scattered", "rain--heavy", "rain", "rain--scattered", "rain--drizzle",
  "windy--strong", "cloudy", "mostly-cloudy", "partly-cloudy", "sun",
];
const rankOf = (sky) => {
  const i = SEVERITY.indexOf(iconFor(sky));
  return i === -1 ? SEVERITY.length : i;
};

const toF = (c) => (typeof c === "number" ? Math.round((c * 9) / 5 + 32) : null);

/** Snow-Forecast days, in the same shape toDays() gives for NWS: one column
 *  per day, °F, so the sheet draws both sources with the same markup. The
 *  daytime periods choose the sky; the night only stands in when a day has
 *  no daytime left in the table (the evening of the first day). */
export function sfDays(days, limit = 6) {
  const out = [];
  for (const d of days ?? []) {
    if (!d?.date) continue;
    const ps = d.periods ?? [];
    const daytime = ps.filter((p) => p.name !== "night" && p.phrase);
    const pool = daytime.length ? daytime : ps.filter((p) => p.phrase);
    const skies = pool.map((p) => sfSky(p.phrase)).filter(Boolean);
    if (!skies.length) continue;
    const short = skies.reduce((a, b) => (rankOf(b) < rankOf(a) ? b : a));
    out.push({ date: d.date, name: d.date, short, icon: iconFor(short), hi: toF(d.tempMax), lo: toF(d.tempMin) });
    if (out.length >= limit) break;
  }
  return out;
}

/* ── TEMPORARY: the sky row follows the snow chart (Brian, 2026-11-11) ──
 *
 * The snow chart's days 1–6 come from Snow-Forecast; the sky row comes from
 * the government forecast. When they disagree — the chart shows snow, the sky
 * says "Sunny" — the column contradicts itself. Until our own snow model
 * drives the chart, a day where the chart shows at least SKY_SNOW_MIN_CM and
 * the government sky has no snow in it takes Snow-Forecast's sky for that day
 * (icon and words only; the temperatures stay whatever the strip shows).
 *
 * REMOVE when the Tabulator snow model is promoted for days 1–6 — tracked in
 * the "Tabulator — Open Issues & Questions" doc (claude/open-issues-doc.md
 * links it), Forecast accuracy section. One call site: components/Detail.jsx.
 */
export const SKY_SNOW_MIN_CM = 1; // ≈0.4", the smallest amount the chart labels as more than a trace

const SNOWY = new Set(["snow--blizzard", "snow--heavy", "wintry-mix", "sleet", "windy--snow", "snow", "snow--scattered"]);
export const isSnowySky = (short) => SNOWY.has(iconFor(short));

/** Snow-Forecast's snowiest sky for a day, from ALL its periods — snow
 *  overnight counts, since the chart's number includes it. Null if none of
 *  its periods mention snow. */
function sfSnowSky(day) {
  const skies = (day?.periods ?? []).map((p) => sfSky(p.phrase)).filter((s) => s && isSnowySky(s));
  return skies.length ? skies.reduce((a, b) => (rankOf(b) < rankOf(a) ? b : a)) : null;
}

/** The government strip, with each snow-vs-sky mismatch day taking
 *  Snow-Forecast's sky. Projected days (7+) are not touched: the chart's
 *  purple numbers are not Snow-Forecast's. */
export function skyFollowsSnow(govDays, sfSourceDays) {
  const byDate = Object.fromEntries((sfSourceDays ?? []).filter((d) => d?.date && !d.projected).map((d) => [d.date, d]));
  return (govDays ?? []).map((w) => {
    const d = byDate[w.date];
    if (!d || !(d.snow >= SKY_SNOW_MIN_CM) || isSnowySky(w.short)) return w;
    const short = sfSnowSky(d);
    return short ? { ...w, short, icon: iconFor(short), skyFrom: "sf" } : w;
  });
}

/* ── Sky words from OUR snowfall (switch weather.skyOurs, Brian 2026-12-22) ──
 *
 * Replaces skyFollowsSnow (never run both) on a resort whose chart shows our
 * snowfall, so the words and icon agree with our number and no Snow-Forecast
 * wording is left. `day.snow` is our cm there; ourWater (mm) and ourT (C) come
 * from the blend (lib/ours.js). A missing amount leaves the sky as it was. */
const HAZARD = /blizzard|blowing snow|freezing rain|freezing drizzle|sleet|ice pellet|wintry mix/i;
/* Thunder words alone do not count as rain; "showers" does unless it is snow showers. */
const saysRain = (s) => /rain|drizzle/i.test(s) || (/\bshowers?\b/i.test(s) && !/snow|flurr/i.test(s));

function ourSky(full, d) {
  if (!d || d.projected || !Number.isFinite(d.snow) || HAZARD.test(full)) return null;
  const { snow: s, ourWater: W, ourT: t } = d;
  const water = Number.isFinite(W) ? W : null, temp = Number.isFinite(t) ? t : null;
  if (s < 1) { // no snow to speak of: only a snowy sky needs changing
    if (!isSnowySky(full)) return null;
    if (water != null && water >= 2.5) return "Rain And Snow";
    return saysRain(firstClause(full)) ? null : "Chance Flurries";
  }
  const mixed = (temp != null && temp >= 1)
    || (water > 0 && (s * 10) / water < 6) // under 6:1 snow to water
    || (saysRain(full) && (temp == null || temp >= -1));
  if (mixed) return "Rain And Snow";
  return snowWord(s);
}

/** The approved snow words by our day's cm. null under 1 cm: nothing to name. Also the read-out's heaviness word. */
export const snowWord = (cm) => (!(cm >= 1) ? null : cm < 5 ? "Light Snow" : cm < 15 ? "Snow" : "Heavy Snow");

/** The sky row (government or Snow-Forecast) reworded from our amounts. A day
 *  whose words do not change is returned as the same object. */
export function skyFromOurs(skyDays, ourDays) {
  const byDate = Object.fromEntries((ourDays ?? []).filter((d) => d?.date).map((d) => [d.date, d]));
  return (skyDays ?? []).map((w) => {
    const short = ourSky(String(w.short ?? ""), byDate[w.date]);
    return short && short !== w.short ? { ...w, short, icon: iconFor(short), skyFrom: "ours" } : w;
  });
}
