/* NBM's own snow level as the rain/snow line in the sheet's snow number (Brian approved 2026-12-07).
 *
 * WHAT IT DOES (the variant scripts/verify/sheet_warm_check.py scored as "CF-veto"):
 *   For a resort in the Cascades, the Coast Mountains or Tahoe, on lead days 1-3, the sheet's snow for the day is set to
 *   0 where the resort's mid height is BELOW NBM's day snow line; otherwise it is the number the 2 °C rule gives today.
 *   It can only remove snow. The 2 °C cut in snowFrom stays as the second guard (the scored counterfactual "switch", which
 *   replaces it, differed on practically no day because NBM almost never calls snow at mid where our t is above 2 °C).
 *
 *   NBM's day line = the precipitation-weighted mean of the day's four 6-hour blocks of (snow_level_min + snow_level_max) / 2,
 *   weights = NBM's own 6-hour precipitation of each block (plain mean when the day has 0.5 mm or less). The day needs all
 *   four blocks with a precipitation value and at least two blocks with a snow level, else NBM gives no line for it.
 *   A block belongs to the local day of its start + 3 h. Mirror: scripts/verify/snow_level_check.py nbm_day_line / nbm_days;
 *   scripts/verify/test_nbm_line_check.py pins this file against it.
 *
 * WHEN NBM HAS NO LINE: the day falls back to the 2 °C rule exactly as today, and says so (snowSrc "2c-fallback", a reason in
 *   meta.nbmSnowLine, a console error and a workflow warning). Missing is never zero and never "no rain".
 *
 * WIDER SCOPE (2026-12-22, claude/spec-rain-snow-build-2026-12-22.md; both file-only and OFF): forecast.snowLineFar adds leads 0, 4, 5
 *   and 6 at the same resorts; forecast.snowLineWide adds the ranges listed by hand in public/snow-line.json, at the leads each entry names.
 *
 * REVERT: flags.json "forecast.nbmSnowLine" to "off" (or anything but "on"), or revert the commit. Off = today's output byte
 *   for byte: this module is not even read.
 */
import { RANGES } from "../../src/lib/outlook.js";

export const NBM_LINE = Object.freeze({
  version: "nbm-line-1",
  /* The ranges the check supports (read-out keys in RANGES, src/lib/outlook.js). Everything else is untouched. */
  scope: Object.freeze([{ range: "the Cascades" }, { range: "the Coast Mountains" }, { sub: "Tahoe" }]),
  /* Leads the veto is applied to: the scored ones (sheet_warm_check.py scored leads 1-3). Other leads keep the 2 °C rule
     but still record the NBM line, so they can be scored before anyone extends this. */
  leads: Object.freeze([1, 3]),
  /* Only the 00z and 12z cycles, the ones the check scored. */
  cycleHours: Object.freeze([0, 12]),
  /* A cycle older than this when the blend is built is stale: that resort-day falls back to 2 °C. NBM 00z/12z reach the
     archive within ~3-6 h of issue; 30 h tolerates one missed cycle and no more. */
  maxAgeH: 30,
});

/** Resort ids covered, from RANGES: "the Cascades", "the Coast Mountains" and the "Tahoe" sub-range. */
export function nbmLineResorts(ranges = RANGES) {
  return Object.entries(ranges)
    .filter(([, v]) => NBM_LINE.scope.some((s) => (s.range && v.range === s.range) || (s.sub && v.sub === s.sub)))
    .map(([id]) => id)
    .sort();
}

/** Leads forecast.snowLineFar adds at the resorts of NBM_LINE.scope. */
export const FAR_LEADS = Object.freeze([0, 4, 5, 6]);
export const SNOW_LINE_VERSION = "snow-line-1";   // public/snow-line.json

/* What each verdict covers (claude/prereg-snow-line-tests-2026-12-22.md): a stage 2 PASS covers lead 1 and is enough alone only for the
   Northeast, which has no strict pairs; every other range needs stage 3 (ACCEPT...). An entry asking for more is ignored. */
const VERDICT_LEADS = Object.freeze({ PASS: [1], ACCEPT: [1, 2, 3], "ACCEPT AT LEAD 1 ONLY": [1] });

/** Why a public/snow-line.json entry cannot be used, or { ids, leads, name } when it can. */
function snowLineEntry(e, ranges, base) {
  if (!e || typeof e !== "object") return { why: "it is not an object" };
  const range = e.range ?? null, sub = e.sub ?? null;
  if (range === null && sub === null) return { why: "it names no range or sub" };
  const ids = Object.entries(ranges).filter(([, v]) => (range === null || v.range === range) && (sub === null || v.sub === sub)).map(([id]) => id);
  if (!ids.length) return { why: `range ${JSON.stringify(range)} / sub ${JSON.stringify(sub)} is not in RANGES` };
  if (!Array.isArray(e.leads) || !e.leads.length || !e.leads.every((l) => Number.isInteger(l) && l >= 0 && l <= 6))
    return { why: "leads must be a non-empty list of whole numbers from 0 to 6" };
  if (!/^[0-9]+$/.test(String(e.run ?? ""))) return { why: "run must be an Actions run id (digits)" };
  if (typeof e.approved !== "string" || !e.approved.trim()) return { why: "approved is not filled in" };
  const covers = Object.hasOwn(VERDICT_LEADS, e.verdict) ? VERDICT_LEADS[e.verdict] : null;
  if (!covers) return { why: `verdict is not one of ${Object.keys(VERDICT_LEADS).join(", ")}` };
  if (!e.leads.every((l) => covers.includes(l))) return { why: `verdict ${e.verdict} covers only lead${covers.length > 1 ? "s" : ""} ${covers.join(", ")}` };
  if (e.verdict === "PASS" && range !== "the Northeast") return { why: "a stage 2 PASS is enough only for the Northeast; other ranges need stage 3 (ACCEPT)" };
  if (ids.some((id) => base.has(id))) return { why: "it overlaps the Cascades, the Coast Mountains or Tahoe" };
  return { ids, leads: e.leads, name: sub ?? range };
}

/** Which resorts the veto covers, and at which leads.
 *  → { leads: Map(id → Set of leads), used: [names of the snow-line.json ranges in use], problems: [why something was ignored] }.
 *  With far and wide both off this is nbmLineResorts() at leads 1-3 and nothing else. */
export function vetoScope({ far = false, wide = false, wideDoc = null } = {}, ranges = RANGES) {
  const [lo, hi] = NBM_LINE.leads;
  const near = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  const base = new Set(nbmLineResorts(ranges));
  const leads = new Map([...base].map((id) => [id, new Set(far ? [...near, ...FAR_LEADS] : near)]));
  const used = [], problems = [];
  if (!wide) return { leads, used, problems };
  if (!wideDoc) problems.push("public/snow-line.json is missing or not readable");
  else if (wideDoc.version !== SNOW_LINE_VERSION || !Array.isArray(wideDoc.ranges)) problems.push(`public/snow-line.json is not a ${SNOW_LINE_VERSION} file`);
  else if (!wideDoc.ranges.length) problems.push("public/snow-line.json lists no ranges");
  else for (const [i, e] of wideDoc.ranges.entries()) {
    const got = snowLineEntry(e, ranges, base);
    if (got.why) { problems.push(`public/snow-line.json entry ${i + 1} ignored: ${got.why}`); continue; }
    for (const id of got.ids) leads.set(id, new Set([...(leads.get(id) ?? []), ...got.leads]));
    used.push(got.name);
  }
  return { leads, used, problems };
}

const fin = (x) => typeof x === "number" && Number.isFinite(x);

/** blocks: [[precip_mm, snow_level_min_m, snow_level_max_m], ...] for one local day → day line in m, or null.
 *  Needs >= 2 blocks with a snow level (snow_level_nbm_day_line in snow_level_check.py). */
export function dayLine(blocks) {
  const have = blocks.filter(([, lo, hi]) => fin(lo) && fin(hi)).map(([p, lo, hi]) => [fin(p) ? p : 0, (lo + hi) / 2]);
  if (have.length < 2) return null;
  const psum = have.reduce((a, [p]) => a + p, 0);
  if (psum > 0.5) return have.reduce((a, [p, s]) => a + p * s, 0) / psum;
  return have.reduce((a, [, s]) => a + s, 0) / have.length;
}

const fmts = new Map();   // one formatter per time zone: building one per call is slow
const localDate = (ms, tz) => {
  let f = fmts.get(tz);
  if (!f) fmts.set(tz, (f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })));
  return f.format(new Date(ms));
};

/** One resort's cycles → Map(local date → { line, cycle, precip } | { missing: reason }).
 *  cycles: { "<cycle ISO>": [[valid_start ISO, precip, snow_level_min, snow_level_max], ...] } (public/nbm-snowlevel.json shape).
 *  For each local date the NEWEST usable cycle wins: a cycle of an allowed hour, not older than maxAgeH at `nowMs`, with all
 *  four blocks of the day carrying a precipitation value and a line from >= 2 blocks. */
export function nbmDays(cycles, tz, nowMs, { maxAgeH = NBM_LINE.maxAgeH, cycleHours = NBM_LINE.cycleHours } = {}) {
  const usable = [];
  const rejected = [];
  for (const iso of Object.keys(cycles ?? {})) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t) || !cycleHours.includes(new Date(t).getUTCHours())) continue;
    if (nowMs - t > maxAgeH * 3600e3) { rejected.push(iso); continue; }
    usable.push([iso, t]);
  }
  usable.sort((a, b) => b[1] - a[1]);
  const out = new Map();
  const dates = new Set();
  const byCycle = new Map();
  for (const [iso] of usable) {
    const days = new Map();
    for (const b of cycles[iso]) {
      const d = localDate(Date.parse(b[0]) + 3 * 3600e3, tz);
      if (!days.has(d)) days.set(d, []);
      days.get(d).push(b);
      dates.add(d);
    }
    byCycle.set(iso, days);
  }
  for (const d of [...dates].sort()) {
    let why = "no cycle covers this day";
    for (const [iso] of usable) {
      const g = byCycle.get(iso).get(d);
      if (!g) continue;
      if (g.length !== 4 || g.some((b) => !fin(b[1]))) { why = `${iso}: not all four blocks have precipitation`; continue; }
      const line = dayLine(g.map((b) => [b[1], b[2], b[3]]));
      if (line == null) { why = `${iso}: fewer than two blocks carry a snow level`; continue; }
      out.set(d, { line, cycle: iso, precip: g.reduce((a, b) => a + b[1], 0) });
      why = null;
      break;
    }
    if (why) out.set(d, { missing: usable.length ? why : (rejected.length ? `newest cycle ${rejected.sort().at(-1)} is older than ${maxAgeH} h` : "no 00z/12z cycle in the file") });
  }
  return { days: out, usedCycles: usable.map(([iso]) => iso), staleCycles: rejected };
}

/** The decision for one resort-day. info = nbmDays(...).days.get(date) (or undefined: no cycle reaches the day).
 *  → { src: "nbm" | "2c-fallback" | "2c", line, cycle, zero, reason }
 *  zero = the veto removes the day's snow (mid is below NBM's line). leadSet (vetoScope), when given, replaces the leads range. */
export function nbmDecision(info, midM, lead, { leads = NBM_LINE.leads, leadSet = null } = {}) {
  const inScope = leadSet ? leadSet.has(lead) : lead >= leads[0] && lead <= leads[1];
  const line = info?.line;
  if (!inScope) return { src: "2c", line: fin(line) ? line : null, cycle: info?.cycle ?? null, zero: false, reason: null };
  if (!fin(line) || !fin(midM)) {
    return { src: "2c-fallback", line: null, cycle: null, zero: false,
      reason: !fin(midM) ? "the resort has no mid height" : info?.missing ?? "no NBM line for this day" };
  }
  return { src: "nbm", line, cycle: info.cycle, zero: midM < line, reason: null };
}
