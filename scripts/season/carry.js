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
  /* A file that already says "stale" but has no usable asOf lost its real read time: it must not be re-stamped with the file's
     generatedAt as if it had been read then (that would make an old number look fresh). Dropped (missing). */
  if (r.stale && !r.asOf) return null;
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

/** The loud part (Brian: failures must be loud). Anything carried, dropped (too old) or still missing means a resort report was not read
 *  fresh today: the build must write degraded=onthesnow-carried so the deduped season-failure issue fires, whatever the cause (timeout,
 *  every page 403, a parse error). Returns { names, text }; names is empty only when every resort with an OnTheSnow page has a
 *  fresh report. `out` is read after carryForwardReports ran (carried values have stale: true). */
export const CARRY_PHASE = "onthesnow-carried";
export function describeCarry(out, resorts, cf, { nowMs = Date.now(), maxAgeMs = MAX_CARRY_MS } = {}) {
  const missing = resorts.filter((r) => out[r.id] && r.otsPath && !out[r.id].reported).map((r) => r.id);
  if (!cf.carried.length && !cf.dropped.length && !missing.length) return { names: [], text: "", oldestMs: 0, missing };
  const oldestMs = Math.max(0, ...cf.carried.map((id) => nowMs - Date.parse(out[id].reported.asOf)));
  const h = (ms) => `${Math.round(ms / 3600e3)} h`;
  const list = (a) => (a.length ? ` (${a.join(", ")})` : "");
  /* `missing` includes the dropped ones (they have no report either); say each resort once: dropped, or never had a previous value. */
  const neverHad = missing.filter((id) => !cf.dropped.includes(id));
  const text = `OnTheSnow resort reports not read fresh this run: ${cf.carried.length} carried forward from the previous run (stale: a visitor sees a dash for these unless they turned on the older-reports setting, which shows them marked "older" for up to 48 h${cf.carried.length ? `; oldest ${h(oldestMs)}` : ""})${list(cf.carried)}; ${cf.dropped.length} dropped because older than ${h(maxAgeMs)} (a dash for everyone)${list(cf.dropped)}; ${neverHad.length} with no previous report to carry${list(neverHad)}.`;
  return { names: [CARRY_PHASE], text, oldestMs, missing };
}
