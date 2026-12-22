/* Observed snow depth and 72 h depth gain (switch season.observedDepth, Brian
 * 2026-12-22): replaces Snow-Forecast's paid base/top depths and the "-3 days"
 * sum of its nowcast.
 *
 * In order: a paired station (NRCS SNOTEL, season.json `resorts`; BC snow
 * pillow, `bcDepth`), then the resort's own report where season.json holds a
 * fresh one, else nothing. Never Snow-Forecast, never 0 for a missing value.
 *
 * Stations read once a day. A reading more than MAX_AGE_DAYS old is blank.
 * The gain adds up each day's rise in depth over the last 3 days (Brian,
 * 2026-12-22), so settling on one day does not cancel snow from another. It
 * needs all four daily readings, else it is blank. */

export const MAX_AGE_DAYS = 2;
const num = (x) => typeof x === "number" && Number.isFinite(x);
const shift = (iso, k) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + k);
  return d.toISOString().slice(0, 10);
};
const current = (day, today) => typeof day === "string" && day >= shift(today, -MAX_AGE_DAYS);

export const NO_OBSERVED = Object.freeze({ source: null, depthCm: null, baseCm: null, topCm: null, gainCm: null, asOf: null, station: null });

function fromStation(s, source, today) {
  if (!s || !current(s.asOf, today) || !num(s.depthCm) || s.depthCm < 0) return null;
  const by = new Map(s.depthSeries ?? []);
  const depths = [-3, -2, -1].map((k) => by.get(shift(s.asOf, k))).concat(s.depthCm);
  const gainCm = depths.every(num) ? depths.slice(1).reduce((sum, v, i) => sum + Math.max(0, v - depths[i]), 0) : null;
  return {
    ...NO_OBSERVED, source, asOf: s.asOf, station: s.station?.name ?? null,
    depthCm: s.depthCm, gainCm,
  };
}

/* A report the build carried forward (stale) is not used. A 0 depth is read as
   not reported (resorts print 0 before they report). The 3-day figure is the
   resort's reported snowfall, and only when all three days are there. */
function fromReport(r, today) {
  if (!r || r.stale) return null;
  const days = new Map(r.days ?? []);
  const last = [...days.keys()].sort().pop();
  if (!current(last, today)) return null;
  const three = [0, 1, 2].map((k) => days.get(shift(last, -k)));
  const baseCm = num(r.baseCm) && r.baseCm > 0 ? r.baseCm : null;
  const topCm = num(r.summitCm) && r.summitCm > 0 ? r.summitCm : null;
  const gainCm = three.every(num) ? three.reduce((a, b) => a + b, 0) : null;
  if (baseCm == null && topCm == null && gainCm == null) return null;
  return { ...NO_OBSERVED, source: "resort", asOf: last, baseCm, topCm, gainCm };
}

export function observedFor(season, id, today) {
  return fromStation(season?.resorts?.[id], "snotel", today)
    ?? fromStation(season?.bcDepth?.[id], "bc", today)
    ?? fromReport(season?.resorts?.[id]?.reported, today)
    ?? NO_OBSERVED;
}

/** Every resort gets an `observed` field, all-null when there is nothing (or
 *  season.json did not load), so no screen can fall back to Snow-Forecast. */
export const withObserved = (feed, today) => feed && {
  ...feed,
  resorts: feed.resorts.map((r) => ({ ...r, observed: observedFor(feed.season, r.id, today) })),
};

export const SOURCE_LABEL = { snotel: "SNOTEL", bc: "BC pillow", resort: "Resort" };
