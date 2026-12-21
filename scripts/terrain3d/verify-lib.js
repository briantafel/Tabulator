/* Pure scoring helpers for the 3D viewer's weather inputs. No network, no files, so tests can run them.
 * Snow is mostly zeros, so snow is scored with yes/no hit rates at thresholds (POD, FAR, CSI), never average error.
 * A pair that has a missing forecast or observation is dropped, never counted as zero. */

export const SNOW_THRESHOLDS_CM = [1, 5, 10, 20];
export const MIN_PAIRS_FOR_CLAIM = 30; // below this a number is reported but flagged "too few to trust"

const num = (v) => typeof v === "number" && Number.isFinite(v);
const r3 = (v) => (v == null ? null : Number(v.toFixed(3)));

/** pairs: [{f: forecast, o: observed}] in the same unit. */
export function thresholdScores(pairs, thr) {
  let hits = 0, misses = 0, falseAlarms = 0, correctRejects = 0;
  for (const { f, o } of pairs) {
    if (!num(f) || !num(o)) continue;
    const fy = f >= thr, oy = o >= thr;
    if (fy && oy) hits++; else if (!fy && oy) misses++; else if (fy && !oy) falseAlarms++; else correctRejects++;
  }
  const n = hits + misses + falseAlarms + correctRejects;
  const div = (a, b) => (b > 0 ? r3(a / b) : null);
  return {
    thr, n, hits, misses, falseAlarms, correctRejects,
    pod: div(hits, hits + misses), far: div(falseAlarms, hits + falseAlarms), csi: div(hits, hits + misses + falseAlarms),
    tooFew: n < MIN_PAIRS_FOR_CLAIM,
  };
}

/** Bias (forecast − observed) and mean absolute error. */
export function biasStats(pairs) {
  const ok = pairs.filter((p) => num(p.f) && num(p.o));
  if (!ok.length) return { n: 0, bias: null, mae: null, tooFew: true };
  const bias = ok.reduce((a, p) => a + (p.f - p.o), 0) / ok.length;
  const mae = ok.reduce((a, p) => a + Math.abs(p.f - p.o), 0) / ok.length;
  return { n: ok.length, bias: r3(bias), mae: r3(mae), tooFew: ok.length < MIN_PAIRS_FOR_CLAIM };
}

/** Lead buckets, in hours between the forecast's issue and the time it describes. */
export function leadBucket(h) {
  if (!num(h) || h < 0) return null;
  return h < 3 ? "0-3h" : h < 6 ? "3-6h" : h < 12 ? "6-12h" : "12-24h";
}

/** Local clock parts in a time zone for an ISO instant. */
export function zoned(iso, tz = "America/Denver") {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" })
    .formatToParts(new Date(iso)).reduce((a, p) => ((a[p.type] = p.value), a), {});
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** "YYYY-MM-DD" + local hour in America/Denver → UTC ISO hour. Tries both offsets and keeps the one that round-trips. */
export function denverHourToUtc(date, hour, tz = "America/Denver") {
  for (const off of [7, 6]) {
    const t = new Date(Date.parse(`${date}T${String(hour).padStart(2, "0")}:00:00Z`) + off * 3600e3);
    const z = zoned(t.toISOString(), tz);
    if (z.date === date && z.hour === hour) return t.toISOString();
  }
  throw new Error(`no UTC time for ${date} ${hour}:00 in ${tz}`);
}

/** Observed new snow (cm) for one date from SNOTEL daily snow depth. Missing day before or after → null (never 0). */
export function observedNewSnowCm(depthByDate, date) {
  const prev = new Date(Date.parse(`${date}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);
  const a = depthByDate[prev], b = depthByDate[date];
  if (!num(a) || !num(b)) return null;
  return Math.max(0, b - a);
}

/** One report from forecast files "as issued" and station observations.
 *  issued: [{generatedAt, date, snowCm (day total), hourly:{tempF[24], windMph[24], ...}}]
 *  obs: { tempC: {utcIso: °C}, depthCm: {date: cm} } */
export function buildReport(issued, obs, { tz = "America/Denver" } = {}) {
  const snow = {}; const temp = {}; const days = new Set();
  for (const f of issued) {
    const { hour: issueHour } = zoned(f.generatedAt, tz);
    const bucket = issueHour < 6 ? "issued 0-6am" : issueHour < 12 ? "issued 6am-noon" : issueHour < 18 ? "issued noon-6pm" : "issued after 6pm";
    const o = observedNewSnowCm(obs.depthCm, f.date);
    if (num(f.snowCm) && o != null) { (snow[bucket] ??= []).push({ f: f.snowCm, o }); days.add(f.date); }
    const t = f.hourly?.tempF;
    if (Array.isArray(t)) for (let h = 0; h < 24; h++) {
      if (h < issueHour || !num(t[h])) continue;
      const ob = obs.tempC[denverHourToUtc(f.date, h, tz)];
      if (!num(ob)) continue;
      const lb = leadBucket(h - issueHour);
      (temp[lb] ??= []).push({ f: (t[h] - 32) / 1.8, o: ob });
    }
  }
  const out = { snow: {}, temperatureC: {}, wind: { checked: false, why: "SNOTEL has no wind sensor at Lone Mountain; needs a Synoptic token and a ridge station id" }, daysScored: days.size };
  for (const [k, pairs] of Object.entries(snow)) out.snow[k] = { pairs: pairs.length, byThreshold: SNOW_THRESHOLDS_CM.map((th) => thresholdScores(pairs, th)), bias: biasStats(pairs) };
  for (const [k, pairs] of Object.entries(temp)) out.temperatureC[k] = biasStats(pairs);
  return out;
}
