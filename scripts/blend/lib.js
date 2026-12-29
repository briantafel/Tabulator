/* Our own snowfall forecast, live (Brian, 2026-11-16).
 *
 * The same arithmetic the scoring job judges as "ours (blend × SLR)"
 * (scripts/model/blend.py, scripts/verify/digest.py), applied to today's
 * ECMWF / GFS / GEM forecasts:
 *   1. water per model per local day (sum of hourly precipitation; an hour's
 *      value is the hour ENDING at its timestamp, so it is dated by t − 1 h);
 *   2. × the model's wet/dry factor for the resort's region and lead
 *      (pooled factor when the region has none). Resorts named in public/blend-factor-overrides.json use 1.0
 *      instead, every model and lead (2026-12-23); its leadRules do the same at some leads only, each behind a switch.
 *      Its farRules (2026-12-25, each behind a switch): GFS at leads 5-7 uses the region's lead-4 factor, and at leads 4-7 the
 *      correction acts on the first 25 mm of the day only;
 *   3. weighted by the model's lead weight, re-normalised over the models
 *      present (missing is dropped, never zero);
 *   4. snow = water × SLR(T) ÷ 10, T = the models' mean precipitation-weighted
 *      2 m temperature; warmer than 2 °C → rain, no snow. Where slr.json's
 *      warm cap is promoted for the lead group, the ratio is min(SLR, R(T)),
 *      R = observed snow per water on warm days (2026-11-22: rain counted as snow).
 *      Where slr.json's sub-daily split is promoted instead (2026-11-23), each
 *      hour gets its own phase: snow = water × Σ share_h · ratio(T + anom_h) ÷ 10,
 *      share/anom = the models' own within-day precipitation shape.
 * Leads outside the fitted 1–7 use the nearest fitted lead's weights.
 * Negative hourly precipitation (2026-12-22): down to NEGATIVE_LIMIT_MM it is feed noise, set to 0 and counted;
 * below that the feed is broken and build.js writes nothing.
 */
import { hourlyRatio, slrLineFor, slrOf, warmGroup, warmRatio } from "../projections/lib.js";
import { nbmDecision } from "./nbm-line.js";

export const RAIN_ABOVE_C = 2;
export const NEGATIVE_LIMIT_MM = -0.5;

/** What dailyFromHourly saw below zero: hours set to 0, and hours past the limit (their day is dropped). */
export const negativeTally = () => ({ floored: 0, lowest: 0, broken: 0 });

export function localDate(ms, tz) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(ms));
}

/** Hourly series → Map(date → { water, t }), complete 24-hour local days only. */
export function dailyFromHourly(time, series, tz, neg = negativeTally()) {
  const days = new Map();
  time.forEach((ts, i) => {
    const start = Date.parse(`${ts}Z`) - 3600e3;
    const d = localDate(start, tz);
    if (!days.has(d)) days.set(d, { hours: 0, water: 0, pt: 0, tSum: 0, ok: true, hp: [] });
    const a = days.get(d);
    let p = series.precipitation?.[i];
    const t = series.temperature_2m?.[i];
    // Negatives first: a broken value is flagged even when the same hour has no temperature.
    if (p < 0) {
      neg.lowest = Math.min(neg.lowest, p);
      if (p < NEGATIVE_LIMIT_MM) { neg.broken++; a.ok = false; return; }
      neg.floored++;
      p = 0;
    }
    if (typeof p !== "number" || typeof t !== "number" || !Number.isFinite(p) || !Number.isFinite(t)) { a.ok = false; return; }
    a.hours++; a.water += p; a.pt += p * t; a.tSum += t; a.hp.push([p, t]);
  });
  const out = new Map();
  for (const [d, a] of days) {
    // DST days have 23 or 25 hours; anything else is a partial day at the edges.
    if (!a.ok || a.hours < 23) continue;
    const t = a.water > 0 ? a.pt / a.water : a.tSum / a.hours;
    // Within-day shape: each hour's share of the day's water and its temperature minus the day's mean.
    const shape = a.hp.map(([p, th]) => [a.water > 0 ? p / a.water : 1 / a.hp.length, th - t]);
    out.set(d, { water: a.water, t, shape });
  }
  return out;
}

const nearestLead = (table, lead) => {
  const leads = Object.keys(table ?? {}).map(Number).filter(Number.isFinite).sort((x, y) => x - y);
  if (!leads.length) return null;
  return String(leads.reduce((b, l) => (Math.abs(l - lead) < Math.abs(b - lead) ? l : b), leads[0]));
};

/** perModel: { model: { water, t } } for one resort-day → { water, t, models } or null. */
/** bigDay (farRules): { mm, leads: Set of FITTED leads }. The unfactored blend above mm is not multiplied.
 *  factorOne: water factor 1.0 at every lead. factorOneLeads: a Set of FITTED leads with factor 1.0; a day past lead 7 borrows
 *  lead 7's parameters, so it follows lead 7 here too (as REFIT_GROUPS does). */
export function blendDay(perModel, { lead, region, params, factorOne = false, factorOneLeads = null, bigDay = null }) {
  const key = nearestLead(params.weights, lead);
  if (key == null) return null;
  const one = factorOne || (factorOneLeads?.has(Number(key)) ?? false);
  let wSum = 0, wWater = 0, wRaw = 0, tSum = 0, n = 0;
  const shapes = [];
  for (const [model, v] of Object.entries(perModel)) {
    const w = params.weights[key]?.[model];
    if (!(w > 0) || v?.water == null) continue;
    const f = one ? 1 : params.factors?.[`${model}|${key}|${region}`] ?? params.pooled_factors?.[`${model}|${key}`] ?? 1;
    wSum += w; wWater += w * v.water * f; wRaw += w * v.water; tSum += v.t; n++;
    if (v.shape) shapes.push(v.shape);
  }
  if (!n) return null;
  // Trace floor (blend.py, promoted per lead): a blended day under F mm is called dry.
  const floor = params.trace_floor_promote?.[key] ? params.trace_floor_mm?.[key] ?? 0 : 0;
  const raw = wRaw / wSum;
  let water = wWater / wSum;
  if (bigDay?.leads.has(Number(key)) && raw > bigDay.mm) water = raw + ((water - raw) * bigDay.mm) / raw;
  // Shape: the models' within-day shapes averaged with equal weight (as t is), or null if any is missing.
  const shape = shapes.length === n ? shapes.flatMap((sh) => sh.map(([s, a]) => [s / n, a])) : null;
  return { water: water < floor ? 0 : water, t: tSum / n, models: n, shape };
}

/** Leads forecast.warmCapFar adds the warm cap to (never 7 and up: nothing has scored them). */
export const CAP_FAR_LEADS = Object.freeze([4, 5, 6]);

/* The warm cap applies at leads 0-3 where slr.json promotes "1-3", and at CAP_FAR_LEADS only when capFar is set
   (forecast.warmCapFar). promote["4-7"] is deliberately not read: the daily promote job cannot turn the cap on by itself. */
export function snowFrom(water, t, slrLine, lead = null, shape = null, { capFar = false } = {}) {
  const h = slrLine?.hourly;
  if (lead != null && shape && h?.promote?.[warmGroup(lead)]) {
    let eff = 0;
    for (const [s, a] of shape) eff += s * hourlyRatio(t + a, slrLine, h);
    return (water * eff) / 10;
  }
  if (t > RAIN_ABOVE_C) return 0;
  let ratio = slrOf(t, slrLine);
  const capped = lead != null && ((lead <= 3 && slrLine?.warm?.promote?.["1-3"]) || (capFar && CAP_FAR_LEADS.includes(lead)));
  if (capped) ratio = Math.min(ratio, warmRatio(t, slrLine.warm));
  return (water * ratio) / 10;
}

/** public/blend-factor-overrides.json → Set of resort ids whose water factor is 1.0. Throws on anything else than a list of
 *  known ids: a bad file must not put the region factors back without saying so. */
export function factorOneIds(doc, knownIds) {
  const ids = doc?.waterFactorOne;
  if (!Array.isArray(ids)) throw new Error("waterFactorOne is not a list");
  const known = new Set(knownIds);
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`waterFactorOne names unknown resort(s): ${unknown.join(", ")}`);
  return new Set(ids);
}

/** public/blend-factor-overrides.json leadRules, for the rules whose switch is on → Map(resort id → Set of fitted leads with water
 *  factor 1.0). Every rule is checked, on or off, and anything wrong throws. */
export function factorOneLeadRules(doc, knownIds, isOn) {
  const rules = doc?.leadRules ?? [];
  if (!Array.isArray(rules)) throw new Error("leadRules is not a list");
  const known = new Set(knownIds), taken = new Set(doc?.waterFactorOne ?? []), out = new Map();
  for (const r of rules) {
    const name = `leadRules "${r?.flag}"`;
    if (typeof r?.flag !== "string" || typeof isOn(r.flag) !== "boolean") throw new Error(`${name}: flag is not a known switch`);
    if (!Array.isArray(r.leads) || !r.leads.length || r.leads.some((l) => !Number.isInteger(l) || l < 1 || l > 7)) throw new Error(`${name}: leads must be a list of 1 to 7`);
    if (!Array.isArray(r.resorts) || !r.resorts.length) throw new Error(`${name}: resorts is not a list`);
    for (const id of r.resorts) {
      if (!known.has(id)) throw new Error(`${name} names unknown resort ${id}`);
      if (taken.has(id)) throw new Error(`${name}: ${id} already has a water factor rule`);
      taken.add(id);
      if (isOn(r.flag)) out.set(id, new Set(r.leads));
    }
  }
  return out;
}

/** public/blend-factor-overrides.json farRules → { gfsLead: { leads, useLead } | null, bigDay: { leads: Set, mm } | null }, null for a rule whose
 *  switch is off. A missing or bad rule throws, on or off. */
export function farRules(doc, isOn) {
  const get = (name) => {
    const r = doc?.farRules?.[name], bad = (why) => { throw new Error(`farRules.${name}: ${why}`); };
    if (!r) bad("missing");
    if (typeof r.flag !== "string" || typeof isOn(r.flag) !== "boolean") bad("flag is not a known switch");
    if (!Array.isArray(r.leads) || !r.leads.length || r.leads.some((l) => !Number.isInteger(l) || l < 1 || l > 7)) bad("leads must be a list of 1 to 7");
    return { r, on: isOn(r.flag), bad };
  };
  const g = get("gfsLead"), b = get("bigDay");
  if (!Number.isInteger(g.r.useLead) || g.r.useLead < 1 || g.r.useLead > 7 || g.r.leads.includes(g.r.useLead)) g.bad("useLead must be another fitted lead");
  if (!(Number.isFinite(b.r.mm) && b.r.mm > 0)) b.bad("mm must be a positive number");
  return { gfsLead: g.on ? { leads: g.r.leads, useLead: g.r.useLead } : null, bigDay: b.on ? { leads: new Set(b.r.leads), mm: b.r.mm } : null };
}

/** The parameters with GFS's factors at rule.leads replaced by its factors at rule.useLead, region by region. Weights unchanged. */
export function withGfsLead(params, rule) {
  if (!rule) return params;
  const M = "gfs_seamless", from = params.pooled_factors?.[`${M}|${rule.useLead}`];
  if (!(from > 0)) throw new Error(`no pooled ${M} factor at lead ${rule.useLead}`);
  const factors = { ...params.factors }, pooled = { ...params.pooled_factors };
  for (const l of rule.leads) {
    pooled[`${M}|${l}`] = from;
    for (const k of Object.keys(factors)) {
      const [m, lead, region] = k.split("|");
      if (m === M && Number(lead) === l) factors[k] = params.factors[`${M}|${rule.useLead}|${region}`] ?? from;
    }
  }
  return { ...params, factors, pooled_factors: pooled };
}

/** One resort: { model: hourly series } + time → [{ date, lead, water, snow, t, models }].
 *  nbm (2026-12-07, forecast.nbmSnowLine; null = off, and then nothing below runs): { midM, days: Map(date → NBM day line
 *  info, scripts/blend/nbm-line.js nbmDays), none: what to say for a date the map lacks }. For a day it decides, snow is 0 where the resort's mid height is below NBM's
 *  line (the band too, so the chart's band and line agree). The day then also carries snow2c (the number the 2 °C rule gives,
 *  the shadow kept for scoring old rule against new), nbmLine (m), nbmCycle and snowSrc ("nbm" | "2c-fallback" | "2c").
 *  nbm.leadSet (vetoScope) replaces the default leads 1-3.
 *  capFar (2026-12-22, forecast.warmCapFar): the warm cap at leads 4-6 too, in the number and the band. Each such day then carries
 *  capFar: true and snowNoCap (the shown rule, veto included, without the far cap). snow2c never gets the far cap. */
export function resortDays({ time, byModel, tz, region, issueDate, params, slr, resortId, bands = null, nbm = null, neg = negativeTally(), capFar = false, factorOne = false, factorOneLeads = null, bigDay = null }) {
  const daily = {};
  for (const [m, s] of Object.entries(byModel)) daily[m] = dailyFromHourly(time, s, tz, neg);
  const dates = [...new Set(Object.values(daily).flatMap((d) => [...d.keys()]))].sort();
  const line = slrLineFor(slr, resortId);
  const out = [];
  for (const date of dates) {
    const lead = Math.round((Date.parse(date) - Date.parse(issueDate)) / 864e5);
    if (lead < 0) continue;
    const perModel = {};
    for (const [m, d] of Object.entries(daily)) if (d.has(date)) perModel[m] = d.get(date);
    const b = blendDay(perModel, { lead, region, params, factorOne, factorOneLeads, bigDay });
    if (!b) continue;
    const r1 = (x) => Math.round(x * 10) / 10;
    const dec = nbm ? nbmDecision(nbm.days.get(date) ?? nbm.none, nbm.midM, lead, { leadSet: nbm.leadSet }) : null;
    const snowOf = (w, cap = capFar) => (dec?.zero ? 0 : snowFrom(w, b.t, line, lead, b.shape, { capFar: cap }));
    const far = capFar && CAP_FAR_LEADS.includes(lead);
    /* Band (cm) through the SAME ratio and temperature as the number, so the
       chart's band and line always agree. */
    const bw = bands ? bandFor(bands, lead, b.water) : null;
    const band = bw && line ? Object.fromEntries(Object.entries(bw).map(([k, v]) => [k, r1(snowOf(v))])) : null;
    out.push({ date, lead, water: r1(b.water), snow: line ? r1(snowOf(b.water)) : null,
      t: r1(b.t), models: b.models, ...(band ? { band } : {}),
      ...(dec ? { snow2c: line ? r1(snowFrom(b.water, b.t, line, lead, b.shape)) : null, nbmLine: dec.line == null ? null : Math.round(dec.line),
        nbmCycle: dec.cycle, snowSrc: dec.src, ...(dec.reason ? { nbmWhy: dec.reason } : {}) } : {}),
      ...(far ? { capFar: true, snowNoCap: line ? r1(snowOf(b.water, false)) : null } : {}) });
  }
  return out;
}

/* ── Bands v1 (scripts/model/bands.py, 2026-11-18) ─────────────────────────
 * Likely / possible range for our water forecast, from our own past misses.
 * MUST match bands.py band_for() exactly; test/blend-bands.test.js pins it. */
const BAND_GROUP = (lead, groups) => {
  for (const [g, [lo, hi]] of Object.entries(groups)) if (lead >= lo && lead <= hi) return g;
  return Object.keys(groups).at(-1);
};
const BAND_BIN = (f, edges) => {
  let i = 0;
  while (i + 1 < edges.length && f >= edges[i + 1]) i++;
  return i;
};
/** Band in mm water for one day's blended water `f` at `lead`, or null. */
export function bandFor(bands, lead, f) {
  if (!bands?.table || typeof f !== "number" || !Number.isFinite(f)) return null;
  const c = bands.table[BAND_GROUP(lead, bands.groups)]?.[String(BAND_BIN(f, bands.edges_mm))];
  if (!c) return null;
  const s = c.kind === "ratio" ? f : 1;
  const q = Object.fromEntries(["p10", "p25", "p50", "p75", "p80", "p90"].map((k) => [k, Math.max(0, c[k] * s)]));
  const b = { p10: q.p10, p90: q.p10 > 0 ? q.p90 : q.p80, p25: q.p25, p75: q.p25 > 0 ? q.p75 : q.p50 };
  b.p25 = Math.min(b.p25, f); b.p75 = Math.max(b.p75, f);
  b.p10 = Math.min(b.p10, b.p25); b.p90 = Math.max(b.p90, b.p75);
  return b;
}

/** Which parameter set builds the blend (2026-11-29, scheduled refit). v1 is the default and the fallback; the weekly
 *  refit (scripts/model/refit.py -> public/blend-refit.json) is used only when the site-wide switch
 *  forecast.blendRefit is on AND the file is a judged refit that has not been reverted and is fresh. Anything else
 *  falls back to v1 and says why: a bad refit must never block the blend or put a wrong number in the app.
 *
 *  2026-12-22 (Brian): the switch is split by lead. groupsOn = { "1-3": bool, "4-7": bool } (REFIT_GROUPS); each group needs its
 *  own gate, refit.groups[g].status === "ok", and falls back to v1 alone. refitOn is the old all-leads switch: when on it
 *  overrides both and behaves exactly as before. */
export function chooseParams({ v1, refit, refitOn, groupsOn = {}, now = Date.now(), maxAgeDays = 10 }) {
  const wanted = Object.keys(REFIT_GROUPS).filter((g) => groupsOn[g] === true);
  if (!refitOn && wanted.length) return chooseByGroup({ v1, refit, wanted, now, maxAgeDays });
  if (!refitOn) return { params: v1, used: v1.version ?? "blend-v1", note: null };
  const bad = (why) => ({ params: v1, used: v1.version ?? "blend-v1", note: `forecast.blendRefit is on but ${why}; using ${v1.version ?? "blend-v1"}` });
  if (!refit?.weights || !refit?.factors || refit.version !== "blend-v1-refit") return bad("public/blend-refit.json is missing or not a refit");
  if (refit.status === "reverted") return bad(`the refit was auto-reverted (${refit.reason ?? "no reason recorded"})`);
  if (refit.status !== "ok") return bad(`its status is "${refit.status}", not "ok"`);
  const made = Date.parse(refit.generatedAt ?? "");
  if (!Number.isFinite(made) || now - made > maxAgeDays * 864e5) return bad(`the refit is older than ${maxAgeDays} days (generated ${refit.generatedAt ?? "unknown"})`);
  return { params: refit, used: refit.version, note: null };
}

/** Lead group → its switch and its fitted leads. Leads outside 1-7 have no parameters of their own: nearestLead() gives lead 0
 *  lead 1's and leads 8-10 lead 7's, so they follow whichever group owns that lead. Nothing scores leads 8-10, so they get no gate. */
export const REFIT_GROUPS = Object.freeze({
  "1-3": Object.freeze({ flag: "forecast.blendRefitNear", leads: Object.freeze([1, 2, 3]) }),
  "4-7": Object.freeze({ flag: "forecast.blendRefitFar", leads: Object.freeze([4, 5, 6, 7]) }),
});

function chooseByGroup({ v1, refit, wanted, now, maxAgeDays }) {
  const base = v1.version ?? "blend-v1";
  const v1Only = (why) => ({ params: v1, used: base, note: why });
  if (!refit?.weights || !refit?.factors || refit.version !== "blend-v1-refit")
    return v1Only(`leads ${wanted.join(", ")}: public/blend-refit.json is missing or not a refit; using ${base}`);
  const made = Date.parse(refit.generatedAt ?? "");
  if (!Number.isFinite(made) || now - made > maxAgeDays * 864e5)
    return v1Only(`leads ${wanted.join(", ")}: the refit is older than ${maxAgeDays} days (generated ${refit.generatedAt ?? "unknown"}); using ${base}`);
  const use = [], notes = [];
  for (const g of wanted) {
    const gate = refit.groups?.[g];
    const missing = REFIT_GROUPS[g].leads.filter((l) => !Object.keys(refit.weights[l] ?? {}).length);
    if (gate?.status !== "ok") notes.push(`leads ${g}: its gate is "${gate?.status ?? "missing"}"${gate?.reason ? ` (${gate.reason})` : ""}; using ${base}`);
    else if (missing.length) notes.push(`leads ${g}: the refit has no weights for lead ${missing.join(", ")}; using ${base}`);
    else use.push(g);
  }
  const note = notes.length ? notes.join("; ") : null;
  if (!use.length) return v1Only(note);
  const mine = new Set(use.flatMap((g) => REFIT_GROUPS[g].leads.map(String)));
  // Per table: v1's entries for the other leads, the refit's for these. Never a mix within one lead.
  const merge = (name, leadOf) => Object.fromEntries([
    ...Object.entries(v1[name] ?? {}).filter(([k]) => !mine.has(leadOf(k))),
    ...Object.entries(refit[name] ?? {}).filter(([k]) => mine.has(leadOf(k)))]);
  const byKey = (k) => k, byPipe = (k) => k.split("|")[1];
  const version = `${base}+refit-${use.join("+")}`;
  return { used: version, note, refitLeads: use, params: { ...v1, version,
    weights: merge("weights", byKey), factors: merge("factors", byPipe), pooled_factors: merge("pooled_factors", byPipe),
    trace_floor_mm: merge("trace_floor_mm", byKey), trace_floor_promote: merge("trace_floor_promote", byKey) } };
}
