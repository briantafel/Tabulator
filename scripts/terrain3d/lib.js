/* Big Sky 3D viewer weather (Brian, 2026-12-21: "changing the time of day doesn't change the snow conditions").
 *
 * Pure functions, tested in test/terrain3d-weather.test.js; build-weather.js does the fetching.
 *
 * Hourly temperature, cloud, wind and snowfall for the resort's mid elevation, from the same three public models the
 * app's temperature model uses (Open-Meteo), averaged over the models that have the hour. A model without an hour is
 * dropped for that hour and the rest re-normalised; no model at all gives null, never 0 (settled rule).
 * The day's snow TOTAL comes from our own blend (public/blend-forecast.json); the models only say WHEN it falls.
 * If the models show no snow for the day but the blend does, the timing is unknown: the snow is spread over 24 h and
 * the file says so (timingKnown: false).
 */
export const MODELS = ["ecmwf_ifs025", "gem_seamless", "gfs_seamless"];
export const VARS = ["temperature_2m", "cloud_cover", "wind_speed_10m", "wind_direction_10m", "snowfall"];
const round1 = (x) => Math.round(x * 10) / 10;
const mean = (a) => { const v = a.filter(num); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : 0; };
const num = (v) => typeof v === "number" && Number.isFinite(v);

/** Circular mean of compass degrees; null for an empty list. */
export function circMean(degs) {
  const d = degs.filter(num);
  if (!d.length) return null;
  const s = d.reduce((a, v) => a + Math.sin((v * Math.PI) / 180), 0);
  const c = d.reduce((a, v) => a + Math.cos((v * Math.PI) / 180), 0);
  if (Math.hypot(s, c) < 1e-9) return null;
  return (((Math.atan2(s, c) * 180) / Math.PI) + 360) % 360;
}

/** Open-Meteo multi-model hourly response -> one series per variable, averaged over the models that have each hour.
 *  Returns { times, models: {var: [model names used at least once]}, temperature_2m: [...], ... }. */
export function combineModels(resp, models = MODELS) {
  const h = resp?.hourly;
  if (!h?.time?.length) throw new Error("no hourly block in the response");
  const out = { times: h.time, used: {} };
  for (const v of VARS) {
    const cols = models.map((m) => [m, h[`${v}_${m}`] ?? (models.length === 1 ? h[v] : undefined)]).filter(([, a]) => Array.isArray(a));
    out.used[v] = cols.filter(([, a]) => a.some(num)).map(([m]) => m);
    out[v] = h.time.map((_, i) => {
      const vals = cols.map(([, a]) => a[i]).filter(num);
      if (!vals.length) return null;
      return v === "wind_direction_10m" ? circMean(vals) : vals.reduce((a, b) => a + b, 0) / vals.length;
    });
  }
  return out;
}

/** The viewer's file for one local date. `blendSnowCm` = our blend's total for that date (or null/undefined). */
export function buildDay(series, date, blendSnowCm) {
  const idx = series.times.map((t, i) => [t, i]).filter(([t]) => t.startsWith(date)).map(([, i]) => i);
  if (idx.length < 23) throw new Error(`only ${idx.length} hours for ${date}`);
  const at = (v) => idx.map((i) => series[v][i]);
  const tempF = at("temperature_2m"), cloud = at("cloud_cover"), wind = at("wind_speed_10m"), dir = at("wind_direction_10m");
  if (tempF.filter(num).length < 20) throw new Error("fewer than 20 hours of temperature");
  const snowAll = series.snowfall;
  const modelDay = idx.reduce((a, i) => a + (num(snowAll[i]) ? snowAll[i] : 0), 0);
  const haveSnow = idx.some((i) => num(snowAll[i]));
  const degraded = [];
  let snow = idx.map((i) => (num(snowAll[i]) ? snowAll[i] : 0));
  let snowCm, snowFrom, timingKnown = true;
  if (num(blendSnowCm)) {
    snowCm = blendSnowCm;
    snowFrom = "Tabulator blend (daily total); hourly timing from the models";
    if (modelDay >= 0.3) snow = snow.map((x) => (x * blendSnowCm) / modelDay);
    else if (blendSnowCm >= 0.3) { snow = snow.map(() => blendSnowCm / snow.length); timingKnown = false; }
    else snow = snow.map(() => 0);
  } else if (haveSnow) {
    snowCm = modelDay;
    snowFrom = "models only (the blend had no value for this day)";
    degraded.push("no-blend-snow");
  } else {
    throw new Error("no snow value from the blend or the models");
  }
  // snow that fell in the 48 h before each hour of the day (past hours: model mean, not blend-scaled)
  const first = idx[0];
  const roll = idx.map((_, k) => {
    let s = 0;
    for (let j = Math.max(0, first + k - 47); j < first; j++) if (num(snowAll[j])) s += snowAll[j];
    for (let j = 0; j <= k; j++) s += snow[j];
    return s;
  });
  // day-level wind, daytime 9-16; null when no hour has it (missing is not 0 mph, or north)
  const dayWind = wind.slice(9, 17).filter(num), dayDir = circMean(dir.slice(9, 17));
  let cum = 0;
  const cumToday = snow.map((x) => (cum += x));
  const nulls = [tempF, cloud, wind, dir].reduce((a, arr) => a + arr.filter((x) => !num(x)).length, 0);
  if (nulls) degraded.push(`missing-hours:${nulls}`);
  const r = (arr, f = round1) => arr.map((x) => (num(x) ? f(x) : null));
  return {
    date,
    hourly: {
      tempF: r(tempF), cloudPct: r(cloud, Math.round), windMph: r(wind), windFromDeg: r(dir, Math.round),
      snowCm: r(snow, (x) => Math.round(x * 100) / 100), snowTodayCm: r(cumToday, (x) => Math.round(x * 100) / 100),
      snow48Cm: r(roll, (x) => Math.round(x * 100) / 100),
    },
    snowCm: round1(snowCm), snowFrom, timingKnown, degraded,
    lowF: Math.round(Math.min(...tempF.filter(num))), highF: Math.round(Math.max(...tempF.filter(num))),
    // day-level fallbacks for the viewer's manual controls (daytime 9-16)
    cloudPct: Math.round(mean(cloud.slice(9, 17))), windMph: dayWind.length ? Math.round(mean(dayWind)) : null,
    windFromDeg: dayDir == null ? null : Math.round(dayDir),
    snowStartHour: timingKnown ? (snow.findIndex((x) => x >= 0.05) >= 0 ? snow.findIndex((x) => x >= 0.05) : null) : null,
  };
}
