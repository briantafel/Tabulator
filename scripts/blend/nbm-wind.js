/* Model wind for the sheet: NBM's 10 m sustained wind, as the highest value in the lift hours (08:00-16:00 local), per local day.
 *
 * Brian, 2026-12-18: when Snow-Forecast's scrape is down the sheet had no wind at all, so the 45 mph deal-breaker could not trip.
 * This is the public stand-in. It is NOT scored for lift-top wind (no wind observations exist for most app resorts; see
 * claude/wind-model-plan-2026-11-23.md) and it is a 10 m SUSTAINED wind, not a gust, so it reads lower than ridge gusts and the veto
 * built on it will miss windy days. Labelled "model wind" wherever it is shown. Replaced cell by cell when the wind scorecard says
 * a public model beats Snow-Forecast (that plan's gate).
 *
 * A day's value = the largest wind_speed_max over every 6-hour block that overlaps 08:00-16:00 local (blocks start 00/06/12/18 UTC),
 * from the NEWEST cycle (not older than maxAgeH) that has a value for EVERY one of those blocks. Any gap in the newest complete
 * cycle falls back to an older complete cycle; no complete cycle = no wind for that day. A missing block is never zero.
 * Blocks outside the lift hours are included only where they overlap, so this errs high, never low. Units: km/h in, km/h out.
 *
 * Switch: flags.json "forecast.modelWind" (file-only). Anything but "on": build.js does not read the file and writes no wind. */
export const NBM_WIND = Object.freeze({ version: "nbm-wind-1", liftFrom: 8, liftTo: 16, maxAgeH: 36, blockH: 6 });

const H = 3600e3;

/** UTC ms of local wall-clock `hour`:00 on `date` (YYYY-MM-DD) in `tz`, DST-safe by iteration. */
export function localToUtcMs(date, hour, tz) {
  const [y, m, d] = date.split("-").map(Number);
  let t = Date.UTC(y, m - 1, d, hour);
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(t)).filter((x) => x.type !== "literal").map((x) => [x.type, Number(x.value)]));
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const want = Date.UTC(y, m - 1, d, hour);
    if (shown === want) return t;
    t -= shown - want;
  }
  return t;
}

const localDate = (ms, tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

/** cycles: { "<cycle ISO>": [[valid_start ISO, km/h | null], ...] } for one resort → Map(date → { kmh, cycle }). */
export function windDays(cycles, tz, nowMs, { maxAgeH = NBM_WIND.maxAgeH } = {}) {
  const out = new Map();
  if (!cycles) return out;
  const usable = Object.entries(cycles)
    .map(([c, blocks]) => ({ c, t: Date.parse(c), by: new Map((blocks ?? []).map(([v, x]) => [Date.parse(v), typeof x === "number" && Number.isFinite(x) ? x : null])) }))
    .filter((x) => Number.isFinite(x.t) && nowMs - x.t <= maxAgeH * H)
    .sort((a, b) => b.t - a.t);
  const dates = new Set();
  for (const u of usable) for (const vs of u.by.keys()) dates.add(localDate(vs + 3 * H, tz));
  for (const date of [...dates].sort()) {
    const a = localToUtcMs(date, NBM_WIND.liftFrom, tz), b = localToUtcMs(date, NBM_WIND.liftTo, tz);
    const starts = [];
    for (let s = Math.floor(a / (NBM_WIND.blockH * H)) * NBM_WIND.blockH * H; s < b; s += NBM_WIND.blockH * H) if (s + NBM_WIND.blockH * H > a) starts.push(s);
    for (const u of usable) {
      const vals = starts.map((s) => u.by.get(s));
      if (vals.every((v) => v != null)) { out.set(date, { kmh: Math.max(...vals), cycle: u.c }); break; }
    }
  }
  return out;
}
