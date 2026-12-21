/* Carry forward the previous run's resort report when this run could not read one (OnTheSnow slow, down, or out of time).
 *
 * Why: 2026-12-20 a push-triggered build shipped OnTheSnow reports for only 18 of 33 resorts, and the other 15 simply vanished from the
 * app until the next good run. A report that is a few hours old is far better than none, as long as it is LABELLED old.
 *
 * Rules (Brian's: missing data is never zero, failures are loud):
 *  - the carried value is the previous run's value, unchanged, plus `stale: true` and `asOf` (when it was really read: the previous
 *    file's own `asOf` if it was already carried, else that file's generatedAt). Never zero-filled, never re-stamped as fresh.
 *  - older than MAX_CARRY_MS (72 h) from asOf: dropped (missing), so a long outage cannot make an old number look current.
 *  - no previous file / no previous value / no usable timestamp: nothing is carried (missing). */
export const MAX_CARRY_MS = 72 * 3600e3;

/** prevResort = the previous file's resorts[id]; returns the stale report or null. */
export function carryReported(prevResort, { prevGeneratedAt, nowMs = Date.now(), maxAgeMs = MAX_CARRY_MS } = {}) {
  const r = prevResort?.reported;
  if (!r || typeof r !== "object" || r.last7Cm === undefined) return null;
  const asOf = r.asOf ?? prevGeneratedAt ?? null;
  const t = Date.parse(asOf);
  if (!Number.isFinite(t)) return null;
  const age = nowMs - t;
  if (age < 0 || age > maxAgeMs) return null;
  return { ...r, stale: true, asOf: new Date(t).toISOString() };
}

/** Fill every resort in `out` that has no `reported` (and has an OnTheSnow page) from the previous file.
 *  Returns { carried: [ids], dropped: [ids] } for the log; dropped = had a previous value too old to keep. */
export function carryForwardReports(out, resorts, prevDoc, { nowMs = Date.now(), maxAgeMs = MAX_CARRY_MS } = {}) {
  const carried = [], dropped = [];
  for (const r of resorts) {
    if (!out[r.id] || !r.otsPath || out[r.id].reported) continue;
    const prev = prevDoc?.resorts?.[r.id];
    const c = carryReported(prev, { prevGeneratedAt: prevDoc?.generatedAt, nowMs, maxAgeMs });
    if (c) { out[r.id].reported = c; carried.push(r.id); }
    else if (prev?.reported) dropped.push(r.id);
  }
  return { carried, dropped };
}
