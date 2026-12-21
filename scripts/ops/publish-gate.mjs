/* Publish gate: "is the file we are about to commit worse than the one already live?"
 *
 * Plain arithmetic, no LLM, no dependencies (Node 20). Design: claude/ (publish gate and gap reader, 2026-12-21).
 * Nothing calls this yet: no workflow uses it until the ops.publishGate switch in public/flags.json is turned on AND a
 * workflow is changed to call scripts/ops/gated-commit.sh.
 *
 * Two layers, so tests can hit the rules without files:
 *   extract(kind, doc, opts)            one artifact -> a small "metrics" object (counts and timestamps only, never content)
 *   compare(cfg, live, cand, opts)      two metrics objects -> { decision, reasons, ... }
 * and a CLI:
 *   node publish-gate.mjs compare --artifact temps --candidate out/temps.json --live git:origin/main:public/temps.json --report r.json
 *   node publish-gate.mjs replay  --artifact temps --history test/ops/fixtures/temps.jsonl
 *   node publish-gate.mjs verdict --artifact temps --report r.json --exit <code> --fail-mode open|closed --mode enforce|dry|off
 * plus small helpers used by gated-commit.sh: plan, flag, fresh, beside, annotate, summary.
 *
 * Rules that hold everywhere:
 *   - Missing data is never zero. A missing block is "unknown" (null). A missing or unreadable CANDIDATE FILE is a hold (the live
 *     file stays); it is never a gate failure and a deletion is never published.
 *   - A time more than 1 h in the future is not a time: in the candidate it is a hold (bounded, see below); in the live file it is
 *     treated as unknown, so one bad stamp can never hold every later correct file as "older than live".
 *   - Fail open for freshness-critical files: if the gate itself breaks (exit 3, no report, timeout) a fail-open artifact
 *     publishes, loudly and RED. Only an explicit "hold" in a readable report holds. A fail-closed artifact (model parameters,
 *     verify/latest) holds on a gate failure.
 *   - Every hold of a fail-open artifact has a bounded lifetime (the staleness override, below), except a "fatal" one (the
 *     candidate is not a usable file at all) and a "dependency" one (it describes a file that is not being published).
 *   - Every report is public-safe: counts, ratios and timestamps. No paid values (paid sources are only ever summed). */
import { readFileSync, writeFileSync, statSync, readdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const GATE_VERSION = "gate-3";
export const KINDS = Object.freeze(["resortsArray", "resortsMap", "blend", "editorial", "document", "params", "verifyStats", "terrainIndex"]);
/* Top-level timestamps worth keeping. Anything else in a file is content and is not looked at. */
const STAMP_KEYS = ["generatedAt", "updatedAt", "init", "sfGeneratedAt", "forecastGeneratedAt", "blendGeneratedAt", "writtenAt"];
/* A time later than now + this is not believed (clock or unit bug). */
export const FUTURE_SLACK_H = 1;
/* Which artifact a "beside" stamp names: editorial's forecastGeneratedAt must equal the generatedAt of the forecast that is live
   after this commit. Those artifacts are gated first, and a hold of one holds what describes it. */
export const BESIDE_SOURCE = Object.freeze({ forecastGeneratedAt: "forecast", blendGeneratedAt: "blend-forecast" });
/* Hold classes no override ever lifts. fatal: not a usable file (no JSON, no resorts block, file missing, producer minimum not
   met). dependency: it describes a file that is not the one being published (resolves itself when that file publishes). config:
   the gate was not given an input it needs (red, for the workflow author to fix). */
const NEVER_LIFTED = new Set(["fatal", "dependency", "config"]);
/* How far back the gate looks at a file's commit history: the live file's last commit time (for the staleness override) and ALL
   versions published in that window (for the coverage baseline). Must exceed every staleAfterH (36 h). publish-gate.json
   "history" overrides it. */
export const HISTORY_DEFAULTS = Object.freeze({ windowH: 48, maxVersions: 400 });
/* EVERY version committed in the window counts (gate-4: an 8-version cap let an hourly file ratchet down in ~9 h). maxVersions
   is a hard cost guard far above any producer (the busiest, editorial-ours, has ~54 commits per 48 h): above it the gate reads
   the newest maxVersions and the run goes RED (it cannot vouch for the baseline), it never samples silently.
   sampleEven (replay only, where the counts are known): evenly spread, newest and oldest kept, and the item with the most
   resorts ALWAYS kept, so a sample can never lower the baseline. */
export function sampleEven(list, max, weight = null) {
  if (list.length <= max) return list;
  if (max <= 1) return list.slice(0, max);
  const idx = new Set(Array.from({ length: max }, (_, i) => Math.round((i * (list.length - 1)) / (max - 1))));
  if (weight) {
    let best = 0;
    list.forEach((x, i) => { if ((weight(x) ?? -Infinity) > (weight(list[best]) ?? -Infinity)) best = i; });
    if (!idx.has(best)) { const drop = [...idx].filter((i) => i !== 0 && i !== list.length - 1)[0]; idx.delete(drop); idx.add(best); }
  }
  return [...idx].sort((a, b) => a - b).map((i) => list[i]);
}

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const ms = (s) => { if (typeof s !== "string") return null; const t = Date.parse(s); return Number.isFinite(t) ? t : null; };
const iso = (t) => new Date(t).toISOString();
const hours = (a, b) => +((a - b) / 3.6e6).toFixed(2);
export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* ------------------------------------------------------------------ extract */

function stampsOf(doc) {
  const stamps = {}, bad = [], unknown = [], raw = {};
  const take = (name, v) => {
    if (v === undefined) return;
    if (v === null) { unknown.push(name); return; } // present but unknown: not a time, not an error, not zero
    const t = ms(v);
    if (t === null) bad.push(name); else { stamps[name] = iso(t); raw[name] = v; }
  };
  for (const k of STAMP_KEYS) take(k, doc[k]);
  if (isObj(doc.modelRuns)) for (const [k, v] of Object.entries(doc.modelRuns)) take(`modelRuns.${k}`, v);
  return { stamps, bad, unknown, raw };
}

/* An entry "carries data" when it is a non-empty object or array. dataOnly artifacts (weather) count only those: a resort key
   with {} is a resort the producer has nothing for, not a resort covered. */
const hasData = (v) => (Array.isArray(v) ? v.length > 0 : isObj(v) && Object.keys(v).length > 0);
function resortBlock(doc, kind, inner, dataOnly = false) {
  const list = doc.resorts;
  let raw = null, entries = null, empty = 0;
  if (kind === "resortsArray" && Array.isArray(list)) {
    entries = list.filter(isObj);
    raw = entries.map((r) => r.id).filter((x) => typeof x === "string");
  } else if (kind !== "resortsArray" && isObj(list)) {
    let pairs = Object.entries(list);
    if (dataOnly) { const kept = pairs.filter(([, v]) => hasData(v)); empty = pairs.length - kept.length; pairs = kept; }
    raw = pairs.map(([k]) => k);
    entries = pairs.map(([, v]) => v).filter(isObj);
  }
  if (raw === null) return { resorts: null, ids: null, carried: null, innerMedian: null };
  /* Resorts are counted by UNIQUE id (gate-4, verifier round 3): a file listing a resort twice is not a file with more resorts.
     Counting entries froze forecast.json for ever after a live file with duplicates, and let a duplicated candidate pass. */
  const ids = [...new Set(raw)].sort();
  const out = { resorts: kind === "resortsArray" && !raw.length ? list.length : ids.length, ids, duplicates: raw.length - ids.length, emptyEntries: empty, carried: entries.filter((r) => r.carried === true).length, innerMedian: null };
  if (inner?.key) out.innerMedian = median(entries.map((r) => (Array.isArray(r[inner.key]) ? r[inner.key].length : 0)));
  return out;
}

/* Leaves that must be finite numbers in a parameter file. JSON has no NaN: a NaN written by JSON.stringify is null. */
function numberLeaves(x, out = []) {
  if (isObj(x)) for (const v of Object.values(x)) numberLeaves(v, out);
  else if (Array.isArray(x)) for (const v of x) numberLeaves(v, out);
  else if (typeof x === "number" || x === null) out.push(x);
  else out.push(NaN); // a string where a number belongs
  return out;
}

/* An object whose values are all numbers is a weight group (one lead's model weights). Returns every such group under x. */
function weightGroups(x, out = []) {
  if (!isObj(x)) return out;
  const vals = Object.values(x);
  if (vals.length && vals.every((v) => typeof v === "number" || v === null)) out.push(vals);
  else for (const v of vals) weightGroups(v, out);
  return out;
}

export function extract(kind, doc, opts = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown kind '${kind}'`);
  const m = { kind, bytes: isNum(opts.bytes) ? opts.bytes : null, topKeys: isObj(doc) ? Object.keys(doc).sort() : [] };
  if (!isObj(doc)) return { ...m, stamps: {}, badStamps: [], unknownStamps: [] };

  if (kind === "verifyStats") {
    /* doc: { pairs_with_truth, resorts_with_strict_pair, through, days_by_source: { <source>: <forecast days> } }.
       Counts only; a source's days are never summed across sources here. */
    const days = isObj(doc.days_by_source) ? Object.fromEntries(Object.entries(doc.days_by_source).filter(([, v]) => isNum(v))) : null;
    return { ...m, stamps: {}, badStamps: [], pairsWithTruth: isNum(doc.pairs_with_truth) ? doc.pairs_with_truth : null,
      strictResorts: isNum(doc.resorts_with_strict_pair) ? doc.resorts_with_strict_pair : null,
      through: typeof doc.through === "string" ? doc.through : null, daysBySource: days };
  }

  if (kind === "terrainIndex") {
    /* doc: public/terrain/index.json, { _note, <resort>: { run, ... } }. Fresh = run within maxAgeH of opts.now. */
    const now = opts.now, maxAgeH = opts.maxAgeH ?? 30;
    if (!isNum(now)) throw new Error("terrainIndex needs opts.now");
    const maps = Object.entries(doc).filter(([k, v]) => !k.startsWith("_") && isObj(v));
    const ages = maps.map(([, v]) => { const t = ms(v.run); return t === null ? null : (now - t) / 3.6e6; });
    return { ...m, stamps: {}, badStamps: [], maps: maps.length, fresh: ages.filter((a) => a !== null && a >= 0 && a <= maxAgeH).length, noRun: ages.filter((a) => a === null).length };
  }

  const { stamps, bad, unknown, raw } = stampsOf(doc);
  const out = { ...m, stamps, badStamps: bad, unknownStamps: unknown };

  /* editorial: the beside-stamps exactly as written, because the app compares them as strings (src/lib/readout.js). */
  if (kind === "editorial") return { ...out, rawStamps: Object.fromEntries(Object.keys(BESIDE_SOURCE).filter((k) => k in raw).map((k) => [k, raw[k]])) };
  if (kind === "document") return out;

  if (kind === "params") {
    const groups = weightGroups(doc.weights);
    const sums = groups.map((g) => (g.every(isNum) ? g.reduce((a, b) => a + b, 0) : NaN));
    /* Only the containers that are numbers all the way down (a lead's `form` in longrange-calib is a word, its `coef` numbers). */
    const coefs = isObj(doc.leads) ? Object.values(doc.leads).map((l) => (isObj(l) ? l.coef : undefined)) : [];
    const checked = [doc.weights, doc.factors, doc.pooled_factors, doc.high_bias, doc.low_bias, ...coefs].filter((x) => x !== undefined);
    const through = typeof doc.cutoff === "string" && ms(doc.cutoff) !== null ? iso(ms(doc.cutoff)) : null;
    return { ...out, nonFinite: checked.flatMap((x) => numberLeaves(x)).filter((v) => !isNum(v)).length,
      weightGroups: groups.length, weightSumMaxDev: sums.length ? Math.max(...sums.map((s) => (Number.isFinite(s) ? Math.abs(s - 1) : Infinity))) : null,
      leads: isObj(doc.weights) ? Object.keys(doc.weights).length : isObj(doc.leads) ? Object.keys(doc.leads).length : null,
      factors: isObj(doc.factors) ? Object.keys(doc.factors).length : null, fittedThrough: through,
      status: typeof doc.status === "string" ? doc.status : null };
  }

  const block = resortBlock(doc, kind, opts.inner, opts.dataOnly === true);
  Object.assign(out, block);
  if (kind === "blend") {
    const n = isObj(doc.nbmSnowLine) ? doc.nbmSnowLine : null;
    out.nbmOn = n ? n.on === true : null;
    out.nbmCoverage = n && isNum(n.resorts) ? n.resorts : null;
  }
  return out;
}

/* ------------------------------------------------------------------ compare */

/* Active allow-list entries for one artifact, plus a warning for each expired or malformed one (never silently ignored).
   change kinds: missing (a resort id), days-drop (a verify source), model-removed (a blend model key, e.g. "gem"). */
export function activeAllow(allow, artifact, now) {
  const active = [], warnings = [];
  for (const e of allow ?? []) {
    if (!isObj(e) || e.artifact !== artifact) continue;
    const t = ms(e.expires);
    if (t === null) warnings.push(`allow-list entry for ${e.entity ?? "?"} has no valid expires date; ignored`);
    else if (t <= now) warnings.push(`allow-list entry for ${e.entity} (${e.change}) expired ${e.expires}; ignored`);
    else active.push(e);
  }
  return { active, warnings };
}

/* The age of the live file: the OLDER of its own freshness stamp (unless that is in the future) and the time it was last
   committed (git), so neither a bogus future stamp nor a missing one can make a live file look young for ever. */
export function liveAgeOf(cfg, liveStamps, now, liveCommittedAt) {
  const ts = [];
  if (cfg.freshField && liveStamps?.[cfg.freshField]) ts.push(ms(liveStamps[cfg.freshField]));
  if (isNum(liveCommittedAt)) ts.push(liveCommittedAt);
  return ts.length ? hours(now, Math.min(...ts)) : null;
}

/* recent: metrics of the versions of this file published in the last history.windowH hours (newest first, live included or
   not), for the coverage baseline. historyWindowH is only used in report text. */
export function compare(cfg, live, cand, { allow = [], expectedIds = null, now = Date.now(), beside = null, provenance = null, liveCommittedAt = null, recent = [], historyWindowH = HISTORY_DEFAULTS.windowH } = {}) {
  const reasons = [];
  const add = (check, verdict, l, c, threshold, detail, cls = "regression") => reasons.push({ check, live: l ?? null, candidate: c ?? null, threshold: threshold ?? null, verdict, detail, class: cls });
  const { active, warnings } = activeAllow(allow, cfg.artifact, now);
  for (const w of warnings) add("allow-list", "warn", null, null, null, w, "info");
  const allowApplied = [];
  const allowed = (entity, change) => {
    const e = active.find((a) => a.entity === entity && a.change === change);
    if (e && !allowApplied.some((a) => a.entity === entity && a.change === change)) allowApplied.push({ entity, change, reason: e.reason, by: e.by, expires: e.expires });
    return !!e;
  };
  const haveLive = !!live;
  if (!haveLive) add("live baseline", "skip", null, null, null, "no live file to compare with", "info");

  /* 0. The candidate file itself. Missing or unreadable: hold, nothing else to look at. Never a deletion, never a gate failure. */
  if (cand.missing) {
    add("candidate file", "hold", null, null, null, "the candidate file is missing or unreadable; the live file stays (a deletion is never published)", "fatal");
    return { decision: "hold", reasons, liveAgeH: liveAgeOf(cfg, live?.stamps, now, liveCommittedAt), staleOverride: false, allowApplied };
  }

  /* 1. Times in the future. Candidate: a hold (bounded). Live: unknown, so it cannot hold every later correct file. */
  const limit = now + FUTURE_SLACK_H * 3.6e6;
  const liveStamps = {};
  for (const [k, v] of Object.entries(live?.stamps ?? {})) {
    if (ms(v) > limit) add(`live ${k}`, "warn", v, null, `<= now + ${FUTURE_SLACK_H} h`, `the live file's ${k} is ${hours(ms(v), now)} h in the future; treated as unknown`, "info");
    else liveStamps[k] = v;
  }
  const future = Object.entries(cand.stamps ?? {}).filter(([, v]) => ms(v) > limit);
  if (future.length) add("times not in the future", "hold", null, future.map(([k, v]) => `${k}=${v}`).join(", "), `<= now + ${FUTURE_SLACK_H} h`, `${future.map(([k, v]) => `${k} is ${hours(ms(v), now)} h ahead`).join("; ")}`, "schema");

  /* 2. Schema: required keys and readable timestamps. */
  if (cand.unparsed) add("valid JSON", "hold", null, null, null, "the candidate file is not valid JSON", "fatal");
  const missingKeys = (cfg.required ?? []).filter((k) => !cand.topKeys.includes(k));
  if (missingKeys.length) add("required keys", "hold", null, cand.topKeys.length, null, `missing: ${missingKeys.join(", ")}`, "schema");
  else if ((cfg.required ?? []).length) add("required keys", "ok", null, null, null, "all present", "schema");
  if (cand.badStamps?.length) add("timestamps", "hold", null, null, null, `not a readable time: ${cand.badStamps.join(", ")}`, "schema");

  /* 3. Not older than live, for each timestamp named in cfg.notOlder. Equal is fine (a rebuild of the same run).
        softNotOlder (blend model runs): those times come from Open-Meteo's meta.json at check time and can step back a cycle, so
        one of them being older is a WARNING while the file's own freshField is not older. A model key the candidate no longer
        has is a schema hold (a removed or renamed model), unless allow-listed (change "model-removed", with an expiry). */
  const soft = new Set(cfg.softNotOlder ?? []);
  const fresh = cfg.freshField;
  const freshOlder = !!(fresh && liveStamps[fresh] && cand.stamps?.[fresh] && ms(cand.stamps[fresh]) < ms(liveStamps[fresh]));
  for (const name of cfg.notOlder ?? []) {
    const l = liveStamps[name] ?? null, c = cand.stamps?.[name] ?? null;
    if (l === null) continue;
    if (c === null && cand.unknownStamps?.includes(name)) add(`${name} not older`, "warn", l, null, null, "the candidate gives no time for it (null), so it cannot be shown to be newer", "info");
    else if (c === null && name.startsWith("modelRuns.") && allowed(name.slice(10), "model-removed")) add(`${name} not older`, "warn", l, null, null, "the model is gone from the candidate (allow-listed: model-removed)", "info");
    else if (c === null) add(`${name} not older`, "hold", l, null, null, "the candidate has no such time but the live file does", "schema");
    else if (ms(c) < ms(l) && soft.has(name) && !freshOlder) add(`${name} not older`, "warn", l, c, null, `this model's run is ${hours(ms(l), ms(c))} h older than live, but the file itself is not older (meta can step back a cycle)`, "order");
    else if (ms(c) < ms(l)) add(`${name} not older`, "hold", l, c, null, `candidate is ${hours(ms(l), ms(c))} h older than live`, "order");
    else add(`${name} not older`, "ok", l, c, null, "same or newer");
  }

  /* 4. Beside-files (editorial must describe the forecast/blend that is live after this commit). Exact strings, like the app. */
  for (const name of cfg.beside ?? []) {
    const want = beside?.[name], c = cand.rawStamps?.[name] ?? cand.stamps?.[name] ?? null;
    /* beside === null: the caller did not look (replay, unit use). gated-commit.sh ALWAYS looks (D4), so an object without the
       key means there is no published file to describe: loud, not a silent skip. */
    if (beside === null) add(`${name} matches published`, "skip", null, c, null, "not checked: no published values were looked up", "info");
    else if (want === undefined || want === null) add(`${name} matches published`, "warn", null, c, null, `no published ${BESIDE_SOURCE[name] ?? name} found to compare with (none on origin, or it has no generatedAt)`, "info");
    else if (c === null) add(`${name} matches published`, "hold", want, null, null, "candidate lacks it", "dependency");
    else if (c !== want) add(`${name} matches published`, "hold", want, c, null, "the text describes a different file than the one that will be live", "dependency");
    else add(`${name} matches published`, "ok", want, c);
  }

  /* 5. Coverage (gate-3, verifier D1). Counted among the resorts the app expects (extra ids do not make up for missing ones).
        - A candidate with at least as many resorts as live is NEVER held for coverage: it cannot make the app worse. Same count
          and fresher, 45 of 65 after a live 40 of 65, 65 after adding 20 resorts Snow-Forecast does not cover: all publish.
        - Below live: the producer's own minimum (producerMinRatio x LIVE) is fatal; below holdBelowRatio x baseline is a hold
          (lifted by the staleness override), where baseline = max(live, the most resorts in any version published in the last
          history.windowH hours), so a run of slightly smaller files (65 -> 59 -> 54 -> 49) cannot ratchet it down.
        - The app's expected list (resorts.json) drives WARNINGS only (and issues, for issueOnWarn artifacts): it never holds,
          or a resort added to resorts.json that a source does not cover would freeze that file for ever.
        A resort the candidate lacks may be allow-listed (change "missing") and then leaves every count. */
  let candCount = null, baseCount = null;
  if (cfg.holdBelowRatio !== undefined) {
    const inExp = (id) => !expectedIds || expectedIds.includes(id);
    const countOf = (m) => (m.ids ? new Set(m.ids.filter(inExp)).size : m.resorts); // unique: metrics from older extracts may repeat ids
    candCount = cand.resorts === null || cand.resorts === undefined ? null : countOf(cand);
    if (candCount === null) add("resort coverage", "hold", live?.resorts ?? null, null, null, "the candidate has no resorts block", "fatal");
    else {
      const have = new Set(cand.ids ?? []);
      const pool = new Set([...(haveLive && live.ids ? live.ids.filter(inExp) : []), ...(expectedIds ?? []), ...recent.flatMap((m) => (m?.ids ? m.ids.filter(inExp) : []))]);
      const gone = cand.ids ? [...pool].filter((id) => !have.has(id) && allowed(id, "missing")) : [];
      const adj = (m) => (m && m.resorts !== null && m.resorts !== undefined ? countOf(m) - gone.filter((id) => m.ids?.includes(id)).length : null);
      const liveCount = haveLive ? adj(live) : null;
      const recentCounts = recent.map(adj).filter(isNum);
      const recentMax = recentCounts.length ? Math.max(...recentCounts) : null;
      const expCount = expectedIds ? expectedIds.length - gone.filter((id) => expectedIds.includes(id)).length : null;
      const carried = cand.carried ? `; ${cand.carried} of them carried forward from an earlier run` : "";
      const hold = cfg.holdBelowRatio, warnR = cfg.warnBelowRatio ?? hold;
      baseCount = Math.max(...[liveCount, recentMax].filter(isNum), -Infinity);
      if (!Number.isFinite(baseCount)) baseCount = null;
      const src = `live ${liveCount ?? "-"}, most in the last ${historyWindowH} h ${recentMax ?? "-"}${recentCounts.length ? ` (${recentCounts.length} versions)` : " (no history given)"}`;
      if (liveCount !== null && candCount < liveCount) {
        const floor = cfg.producerMinRatio !== undefined ? cfg.producerMinRatio * liveCount : null;
        if (floor !== null && candCount < floor) add("resort coverage", "hold", liveCount, candCount, `${cfg.producerMinRatio} x live (producer minimum)`, `${candCount} resorts against ${liveCount} live, below the producer's own minimum ${+floor.toFixed(2)}${carried}`, "fatal");
        else if (candCount < hold * baseCount) add("resort coverage", "hold", baseCount, candCount, `${hold} x baseline`, `${candCount} of ${baseCount} resorts (below ${+(hold * baseCount).toFixed(2)}; baseline = max(${src}))${carried}`);
        else if (candCount < warnR * baseCount) add("resort coverage", "warn", baseCount, candCount, `${warnR} x baseline`, `${candCount} of ${baseCount} resorts (fewer than live, within the hold limit; ${src})${carried}`);
        else add("resort coverage", "ok", baseCount, candCount, `${hold} x baseline`, `${candCount} of ${baseCount} resorts${carried}`);
      } else add("resort coverage", "ok", liveCount, candCount, ">= live", `${candCount} resorts${liveCount === null ? " (no live file)" : `, live has ${liveCount}`}: never held for coverage${carried}`);
      if (cand.duplicates > 0) add("duplicated resorts", "warn", null, cand.duplicates, "0", `${cand.duplicates} resort ids appear more than once; each is counted once`, "info");
      if (cand.emptyEntries > 0) add("resorts without data", "warn", null, cand.emptyEntries, "0", `${cand.emptyEntries} resort keys carry no data and are not counted`, "info");
      /* Warnings only: short of the app's list, or still short of what was published recently (a partial file after a partial file). */
      if (expCount !== null && candCount < warnR * expCount) add("expected resorts", "warn", expCount, candCount, `${warnR} x the app's list (warning only)`, `${candCount} of the ${expCount} resorts the app lists${carried}`);
      if (recentMax !== null && candCount < recentMax && !(liveCount !== null && candCount < liveCount)) add("recently published resorts", "warn", recentMax, candCount, "warning only", `${candCount} resorts; a version published in the last ${historyWindowH} h had ${recentMax}`);
    }
  }

  /* 6. Size (gate-5, verifier round 4). Compared with the MEDIAN size of the live file and the versions published in the history
        window, each scaled to its unique resorts: a live file listing every resort twice is twice the bytes, and must not hold a
        correct file for a whole staleness period. */
  if (cfg.minBytesRatio !== undefined && haveLive && isNum(live.bytes) && isNum(cand.bytes)) {
    const eff = (m) => (isNum(m?.bytes) ? (m.duplicates > 0 && m.ids?.length ? m.bytes * m.ids.length / (m.ids.length + m.duplicates) : m.bytes) : null);
    const sizes = [eff(live), ...recent.map(eff)].filter(isNum);
    const base = median(sizes), floor = cfg.minBytesRatio * base;
    add("file size", cand.bytes < floor ? "hold" : "ok", Math.round(base), cand.bytes, `${cfg.minBytesRatio} x median(live, last ${historyWindowH} h)`, `${cand.bytes} bytes vs a typical ${Math.round(base)} (${sizes.length} version${sizes.length === 1 ? "" : "s"}, duplicates discounted)`);
  }

  /* 7. Inner depth (forecast: median days per resort). Below cfg.inner.min is a hold; shorter than live is a warning. */
  if (cfg.inner && cand.resorts !== null && cand.resorts !== undefined) {
    const k = `median ${cfg.inner.key} per resort`;
    if (cand.innerMedian === null || cand.innerMedian === undefined) add("inner depth", "skip", null, null, null, "not measured", "info");
    else if (cand.innerMedian < cfg.inner.min) add(k, "hold", live?.innerMedian ?? null, cand.innerMedian, `>= ${cfg.inner.min}`, `${cand.innerMedian} entries`);
    else if (haveLive && isNum(live.innerMedian) && cand.innerMedian < live.innerMedian) add(k, "warn", live.innerMedian, cand.innerMedian, `>= live`, `${cand.innerMedian} entries, live has ${live.innerMedian}`);
    else add(k, "ok", live?.innerMedian ?? null, cand.innerMedian, `>= ${cfg.inner.min}`, `${cand.innerMedian} entries`);
  }

  /* 8. Blend: NBM snow-line coverage dropping to nothing while the line is switched on is a warning, never a hold. */
  if (cfg.kind === "blend" && haveLive && cand.nbmOn === true && live.nbmCoverage > 0 && !(cand.nbmCoverage > 0))
    add("nbm snow-line coverage", "warn", live.nbmCoverage, cand.nbmCoverage, null, "the snow line is on but covers no resorts (falls back to the 2 C rule)");

  /* 9. Model parameters (fail closed). */
  if (cfg.kind === "params") {
    if (cand.nonFinite > 0) add("finite numbers", "hold", null, cand.nonFinite, "0", `${cand.nonFinite} weight/factor/bias values are missing or not numbers`, "schema");
    if (cand.weightSumMaxDev !== null && cand.weightSumMaxDev !== undefined) add("weights sum to 1", cand.weightSumMaxDev > 0.01 ? "hold" : "ok", null, Number.isFinite(cand.weightSumMaxDev) ? +cand.weightSumMaxDev.toFixed(4) : null, "+/- 0.01", `largest miss ${cand.weightSumMaxDev.toFixed(4)}`, "schema");
    if (haveLive) {
      for (const f of ["leads", "factors"]) {
        if (live[f] === null) continue;
        if (cand[f] === null) add(`${f} count`, "hold", live[f], null, null, `the candidate has no ${f}`, "schema");
        else add(`${f} count`, cand[f] < live[f] ? "hold" : "ok", live[f], cand[f], ">= live", `${cand[f]} vs ${live[f]}`);
      }
      if (live.fittedThrough && cand.fittedThrough) add("fitted through not older", ms(cand.fittedThrough) < ms(live.fittedThrough) ? "hold" : "ok", live.fittedThrough, cand.fittedThrough);
      else if (live.fittedThrough) add("fitted through not older", "hold", live.fittedThrough, null, null, "the candidate has no fit date", "schema");
    }
    if (cfg.requireProvenance) {
      if (!provenance) add("source run provenance", "hold", null, null, "scheduled or dispatched run that passed", "no provenance input: the workflow must pass gated-commit.sh --provenance <file> ({event, conclusion} of the run that produced these numbers)", "config");
      else {
        const good = ["schedule", "workflow_dispatch"].includes(provenance.event) && provenance.conclusion === "success";
        add("source run provenance", good ? "ok" : "hold", null, `${provenance.event}/${provenance.conclusion}`, "scheduled or dispatched run that passed", good ? "verified" : "the run behind these numbers is not proven good", "schema");
      }
    }
  }

  /* 10. verify/latest (fail closed): the scored sample must not shrink. */
  if (cfg.kind === "verifyStats" && haveLive) {
    if (cfg.pairsRatio !== undefined && live.pairsWithTruth !== null) {
      if (cand.pairsWithTruth === null) add("pairs with truth", "hold", live.pairsWithTruth, null, null, "the candidate has no pair count", "schema");
      else add("pairs with truth", cand.pairsWithTruth < cfg.pairsRatio * live.pairsWithTruth ? "hold" : "ok", live.pairsWithTruth, cand.pairsWithTruth, `${cfg.pairsRatio} x live`);
    }
    if (live.strictResorts !== null) {
      if (cand.strictResorts === null) add("resorts with a strict pair", "hold", live.strictResorts, null, null, "the candidate has no count", "schema");
      else add("resorts with a strict pair", cand.strictResorts < live.strictResorts ? "hold" : "ok", live.strictResorts, cand.strictResorts, ">= live");
    }
    if (live.daysBySource && cand.daysBySource && live.through && live.through === cand.through) {
      for (const [src, l] of Object.entries(live.daysBySource)) {
        const c = cand.daysBySource[src];
        if (c === undefined) { add(`days of ${src}`, allowed(src, "days-drop") ? "warn" : "hold", l, null, null, "source missing from the candidate"); continue; }
        const down = l > 0 ? (l - c) / l : 0;
        if (down > (cfg.daysDropRatio ?? 0.005)) add(`days of ${src}`, allowed(src, "days-drop") ? "warn" : "hold", l, c, `down <= ${cfg.daysDropRatio ?? 0.005}`, `down ${(down * 100).toFixed(2)}%${allowApplied.some((a) => a.entity === src) ? " (allow-listed)" : ""}`);
      }
    } else if (live.daysBySource && cand.daysBySource) add("days per source", "skip", live.through, cand.through, null, "different `through` dates: not comparable", "info");
  }

  /* 11. Terrain/regional maps: the number of maps still inside the app's age limit must not fall by more than a couple. */
  if (cfg.kind === "terrainIndex" && haveLive) {
    const slack = cfg.freshSlack ?? 2;
    add("maps within age limit", cand.fresh < live.fresh - slack ? "hold" : "ok", live.fresh, cand.fresh, `>= live - ${slack}`, `${cand.fresh} fresh of ${cand.maps}`);
  }

  /* Decision. */
  let decision = reasons.some((r) => r.verdict === "hold") ? "hold" : reasons.some((r) => r.verdict === "warn") ? "warn" : "publish";
  const liveAgeH = haveLive ? liveAgeOf(cfg, liveStamps, now, liveCommittedAt) : null;
  let staleOverride = false;

  /* Bounded holds. A fail-open (freshness-critical) file is never held once the live file is staleAfterH old:
       - coverage/size/depth holds (class regression) lift, as long as the producer's own minimum is met (checked above: below it
         the hold is fatal);
       - schema and order holds (a future or missing time, a removed model, an older stamp) lift too, but only for a candidate that
         is itself fresh (its own freshField within staleAfterH of now): a stale live file never makes an OLD candidate better;
       - fatal, dependency and config holds never lift. Model parameters and verify (fail closed) never lift.
     The live age is the older of the live stamp and the live file's last commit, so a bogus stamp cannot dodge this. */
  if (decision === "hold" && cfg.failMode === "open" && cfg.staleAfterH && liveAgeH !== null && liveAgeH >= cfg.staleAfterH) {
    const holds = reasons.filter((r) => r.verdict === "hold");
    const cs = fresh ? cand.stamps?.[fresh] : null;
    const candAgeH = cs ? (now - ms(cs)) / 3.6e6 : null;
    const candFresh = candAgeH !== null && candAgeH >= 0 && candAgeH < cfg.staleAfterH; // >= 0: a time in the future is not fresh (D5)
    const liftable = (r) => !NEVER_LIFTED.has(r.class) && (r.class === "regression" || candFresh);
    if (holds.every(liftable)) {
      staleOverride = true;
      decision = "warn";
      const kinds = [...new Set(holds.map((r) => r.class))].join("/");
      add("stale override", "warn", liveAgeH, null, `live >= ${cfg.staleAfterH} h old`, `the live file is ${liveAgeH} h old (limit ${cfg.staleAfterH} h), so this file is published despite (${kinds}): ${holds.map((r) => r.check).join("; ")}`, "info");
    }
  }
  return { decision, reasons, liveAgeH, staleOverride, allowApplied, configProblem: reasons.some((r) => r.class === "config" && r.verdict === "hold") };
}

/* Mode: the global switch ops.publishGate (off | preview | on, already parsed by the app's parseFlags) over the artifact's mode. */
export function effectiveMode(flag, cfgMode) {
  if (flag === "on") return cfgMode === "enforce" ? "enforce" : "dry";
  if (flag === "preview") return "dry";
  return "off"; // "off", missing, or anything unreadable: today's behaviour
}

/* What the workflow does with the result of a mode. A dry run never holds; "off" never even looks. */
export function applyMode(result, mode) {
  if (mode === "off") return { ...result, computed: "publish", decision: "publish", wouldHold: false, reasons: [], staleOverride: false };
  const wouldHold = result.decision === "hold";
  return { ...result, computed: result.decision, wouldHold, decision: mode === "dry" && wouldHold ? "warn" : result.decision };
}

/* The one place that decides hold/publish from what the gate step left behind. A hold needs a readable report that says hold.
   Anything else (crash, timeout, no report) follows the artifact's failMode, and a dry/off run never holds.
   red: the gate could not do its job (it broke, or was not given an input it needs): the workflow run must end red. */
export function verdict({ report, exitCode, failMode, mode, gateOnly = false }) {
  const ok = isObj(report) && typeof report.decision === "string" && ["publish", "warn", "hold"].includes(report.decision);
  if (mode === "off") return { action: "publish", loud: null, red: false };
  if (ok && exitCode !== 3) {
    const red = report.configProblem === true || typeof report.historyProblem === "string";
    const loud = report.configProblem === true ? `::error::publish gate [${report.artifact}]: the gate was not given an input it needs (see the report); this run is red until the workflow is fixed`
      : red ? `::error::publish gate [${report.artifact}]: ${report.historyProblem}` : null;
    if (report.decision === "hold" && mode === "enforce") return { action: "hold", loud, red };
    return { action: "publish", loud, red };
  }
  const why = !isObj(report) ? "no report" : !ok ? "unreadable report" : "gate exit code 3";
  if (failMode === "closed" && mode === "enforce") return { action: "hold", loud: `::error::publish gate failed (${why}); this artifact fails closed, so it is held${gateOnly ? " (a --gate-only run: nothing changes either way)" : ""}`, red: true };
  return { action: "publish", loud: `::error::publish gate failed (${why}); ${gateOnly ? "this is a --gate-only run, so nothing is published either way; a real run would publish it" : "publishing anyway"} because ${mode === "dry" ? "this is a dry run" : "this artifact fails open"}`, red: true };
}

/* ------------------------------------------------------------------ replay */

/* lines: [{ sha, at, metrics }] oldest first. Ids may be left out of a line when they match the line before.
   Pairwise: every consecutive pair is run through compare with now = the candidate's commit time, the live file's commit time =
   the previous line's, and recent = the lines committed in the history window before it (what was published, since every line
   is a real commit). After a hold the next file is compared with the held one: see replayChained for what enforce would do.
   expectedFor(line): the app's resort ids at that time (test/ops/fixtures/expected.jsonl), or null. */
function withIds(lines) {
  let prevIds = null;
  return lines.map((line) => {
    const metrics = { ...line.metrics };
    if (metrics.ids === undefined && metrics.resorts !== null && prevIds) metrics.ids = prevIds;
    if (metrics.ids) prevIds = metrics.ids;
    return { ...line, metrics };
  });
}
const inWindow = (published, t, { windowH, maxVersions = HISTORY_DEFAULTS.maxVersions }) => sampleEven(published.filter((p) => Date.parse(p.at) <= t && t - Date.parse(p.at) <= windowH * 3.6e6).reverse(), maxVersions, (p) => (p.metrics.ids ? new Set(p.metrics.ids).size : p.metrics.resorts)).map((p) => p.metrics);
export function replay(cfg, lines, { expectedFor = null, allow = [], history = HISTORY_DEFAULTS } = {}) {
  const out = [], ls = withIds(lines);
  for (let i = 1; i < ls.length; i++) {
    const line = ls[i], prev = ls[i - 1], t = Date.parse(line.at);
    const r = compare(cfg, prev.metrics, line.metrics, { now: t, allow, expectedIds: expectedFor ? expectedFor(line) : null, liveCommittedAt: Date.parse(prev.at), recent: inWindow(ls.slice(0, i), t, history), historyWindowH: history.windowH });
    out.push({ sha: line.sha, at: line.at, decision: r.decision, staleOverride: r.staleOverride, liveAgeH: r.liveAgeH, reasons: r.reasons.filter((x) => x.verdict !== "ok" && x.verdict !== "skip") });
  }
  return out;
}
/* Chained: what ENFORCE would have done. Live stays the last file actually published while holds stack up (its age grows, so
   the staleness override gets its chance), and recent = only the versions that were published. Returns one row per candidate
   plus { held, lifted, longestHeldH, heldAtEnd }. */
export function replayChained(cfg, lines, { expectedFor = null, allow = [], history = HISTORY_DEFAULTS } = {}) {
  const ls = withIds(lines), rows = [], published = [ls[0]];
  let held = 0, lifted = 0, longest = 0, holdStart = null;
  for (const line of ls.slice(1)) {
    const live = published.at(-1), t = Date.parse(line.at);
    const r = compare(cfg, live.metrics, line.metrics, { now: t, allow, expectedIds: expectedFor ? expectedFor(line) : null, liveCommittedAt: Date.parse(live.at), recent: inWindow(published, t, history), historyWindowH: history.windowH });
    rows.push({ sha: line.sha, at: line.at, decision: r.decision, staleOverride: r.staleOverride, liveAgeH: r.liveAgeH, reasons: r.reasons.filter((x) => x.verdict === "hold") });
    if (r.decision === "hold") { held++; holdStart ??= t; continue; }
    if (r.staleOverride) lifted++;
    if (holdStart !== null) { longest = Math.max(longest, (t - holdStart) / 3.6e6); holdStart = null; }
    published.push(line);
  }
  return { rows, held, lifted, longestHeldH: +longest.toFixed(1), heldAtEnd: holdStart !== null };
}

/* expected.jsonl lines [{ at, ids }] oldest first -> (line) => the ids in force at line.at (the newest entry not after it). */
export function expectedAt(entries) {
  const sorted = [...entries].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return (line) => { let ids = null; for (const e of sorted) { if (Date.parse(e.at) <= Date.parse(line.at)) ids = e.ids; else break; } return ids; };
}

/* ------------------------------------------------------------------ CLI */

const HERE = dirname(fileURLToPath(import.meta.url));
export function loadConfig(path = join(HERE, "publish-gate.json")) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!isObj(raw) || !isObj(raw.artifacts)) throw new Error("publish-gate config has no artifacts block");
  return raw;
}
export function artifactConfig(all, name) {
  const a = all.artifacts?.[name];
  if (!a) throw new Error(`no such artifact '${name}' in publish-gate.json`);
  return { ...a, artifact: name };
}
/* The app's resorts: src/data/resorts.json without archiveOnly (the archive's business, not the app's). */
export function appResortIds(path = join(HERE, "..", "..", "src", "data", "resorts.json")) {
  return JSON.parse(readFileSync(path, "utf8")).resorts.filter((r) => !r.archiveOnly).map((r) => r.id);
}
/* The global switch, read exactly as the app reads it (src/lib/flags.js parseFlags: true -> "on", unknown -> "off"). */
export async function readSwitch(flagsPath) {
  let raw = null;
  try { raw = JSON.parse(readFileSync(flagsPath, "utf8")); } catch { return "off"; } // missing or broken file: off
  const { parseFlags } = await import("../../src/lib/flags.js");
  return parseFlags(raw)["ops.publishGate"];
}

function readSpec(spec) {
  if (spec === "none") return null;
  if (spec.startsWith("git:")) {
    const [, ref, ...rest] = spec.split(":");
    try { return execFileSync("git", ["show", `${ref}:${rest.join(":")}`], { encoding: "utf8", maxBuffer: 200e6, stdio: ["ignore", "pipe", "ignore"] }); }
    catch { return null; } // not on that ref (yet): no baseline
  }
  return readFileSync(spec, "utf8");
}

/* Every git call has a time limit: 120 s for a network fetch, 60 s for anything local. A hung call is a failure, never a hang. */
const gitRun = (args, input = null, raw = false) => {
  const timeout = args[0] === "fetch" ? 120_000 : 60_000;
  try { return { status: 0, stdout: execFileSync("git", args, { ...(raw ? {} : { encoding: "utf8" }), maxBuffer: 500e6, timeout, input: input ?? undefined, stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] }) }; }
  catch (e) { return { status: e.status ?? 1, stdout: e.stdout?.toString() ?? "", stderr: e.stderr?.toString() ?? "" }; }
};

/* The file's history on `ref` (verifier D3). lastCommitAt: when `path` was last committed, from git. In a SHALLOW checkout
   (actions/checkout's default depth 1) `git log -1 -- path` returns the shallow boundary, which looks like "committed just now":
   a held file would never reach its staleness limit. So when the answer touches a boundary inside the window, the history is
   deepened for the window only (git fetch --shallow-since, then --deepen as a fallback): a few hundred commits, never the
   ~565 MB packed full history. A boundary OLDER than the window is a safe upper bound (the file is at least that old): exact=false.
   If it still cannot be told, problem says so (the run goes red) and the live age falls back to the file's own stamp.
   versions: the texts of EVERY version committed inside the window, newest first, read in one `git cat-file --batch`. Above
   maxVersions only the newest maxVersions are read and `problem` says so (the run goes red). This is the coverage baseline (D1). */
export function gitHistory({ ref, path, now = Date.now(), windowH = HISTORY_DEFAULTS.windowH, maxVersions = HISTORY_DEFAULTS.maxVersions, remote = null, branch = null, git = gitRun }) {
  const cutoff = now - windowH * 3.6e6;
  const shallow = () => git(["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true";
  const boundaries = () => {
    const f = git(["rev-parse", "--git-path", "shallow"]).stdout.trim();
    try { return new Set(readFileSync(f, "utf8").split("\n").filter(Boolean)); } catch { return new Set(); }
  };
  const parse = (r) => (r.status === 0 ? r.stdout.split("\n").filter(Boolean).map((l) => { const [sha, at] = l.split(" "); return { sha, at, t: ms(at) }; }) : []);
  const look = () => {
    const last = parse(git(["log", "-1", "--format=%H %cI", ref, "--", path]));
    const win = parse(git(["log", `--since=${iso(cutoff)}`, "--format=%H %cI", ref, "--", path])).filter((e) => e.t >= cutoff);
    const entries = win.length ? win : last;
    const b = boundaries();
    return { entries, last, blind: [...entries, ...last].some((e) => b.has(e.sha) && e.t >= cutoff), isBoundary: (e) => b.has(e.sha) };
  };
  let h = look();
  const deepened = [];
  if (h.blind && shallow()) {
    const tries = [["--shallow-since=" + iso(cutoff - 6 * 3.6e6)], ["--deepen=200"], ["--deepen=800"]];
    for (const t of tries) {
      if (!remote || !branch) break;
      const r = git(["fetch", "--quiet", ...t, remote, branch]);
      deepened.push(`${t[0]}${r.status === 0 ? "" : " (failed)"}`);
      h = look();
      if (!h.blind) break;
    }
  }
  const out = { shallow: shallow(), deepened, lastCommitAt: null, exact: false, versions: [], inWindow: 0, sampled: false, problem: null };
  if (!h.last.length) return out; // not on this ref: no live file, nothing to date
  const first = h.last[0];
  if (h.isBoundary(first) && first.t >= cutoff) out.problem = `shallow checkout: could not find when ${path} was last committed (history ends at ${first.at}${deepened.length ? ` after ${deepened.join(", ")}` : remote ? "" : ", no remote to deepen from"}); the live age falls back to the file's own stamp. Check out with more history (fetch-depth: 0) or let the gate fetch.`;
  else { out.lastCommitAt = first.at; out.exact = !h.isBoundary(first); }
  const inWin = h.entries.filter((x) => x.t >= cutoff);
  out.inWindow = inWin.length; out.sampled = inWin.length > maxVersions;
  if (out.sampled) out.problem = `${inWin.length} versions of ${path} in the last ${windowH} h, more than the gate's limit of ${maxVersions}: only the newest ${maxVersions} were read, so the coverage baseline may be too low. Raise history.maxVersions or find out why this file is committed so often.`;
  const want = inWin.slice(0, maxVersions);
  if (want.length) {
    const r = git(["cat-file", "--batch"], want.map((e) => `${e.sha}:${path}`).join("\n") + "\n", true);
    if (r.status === 0) {
      const o = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout));
      let i = 0, k = 0;
      while (i < o.length && k < want.length) {
        const nl = o.indexOf(10, i);
        if (nl < 0) break;
        const head = o.subarray(i, nl).toString("utf8").split(" ");
        if (head[1] !== "blob") { i = nl + 1; k++; continue; } // "<name> missing"
        const size = Number(head[2]);
        out.versions.push({ sha: want[k].sha, at: want[k].at, text: o.subarray(nl + 1, nl + 1 + size).toString("utf8") });
        i = nl + 1 + size + 1; k++;
      }
    }
  }
  return out;
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    const k = argv[i].slice(2), v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`--${k} needs a value`);
    o[k] = v; i++;
  }
  return o;
}

function extractFor(cfg, text, opts) {
  let doc = null, parsed = true;
  try { doc = JSON.parse(text); } catch { parsed = false; }
  const metrics = extract(cfg.kind, doc, { inner: cfg.inner, dataOnly: cfg.dataOnly === true, ...opts });
  return { parsed, metrics: parsed ? metrics : { ...metrics, unparsed: true } };
}

/* The candidate, or null when it is missing or cannot be read (a hold, never a gate failure). */
function readCandidate(path) {
  try { const st = statSync(path); if (!st.isFile()) return null; return { text: readFileSync(path, "utf8"), bytes: st.size }; }
  catch { return null; }
}

export async function runCompare(args, env = process.env) {
  const all = loadConfig(args.config), cfg = artifactConfig(all, args.artifact);
  if (cfg.disabled) throw new Error(`artifact '${args.artifact}' is disabled in publish-gate.json: ${cfg.disabled}`);
  const now = args.now ? Date.parse(args.now) : Date.now();
  const mode = args.mode ?? (args.flags ? effectiveMode(await readSwitch(args.flags), cfg.mode) : cfg.mode);
  const base = { artifact: args.artifact, gateVersion: GATE_VERSION, mode, event: args.event ?? env.GITHUB_EVENT_NAME ?? null, sha: args.sha ?? env.GITHUB_SHA ?? null };
  if (mode === "off") return { ...base, decision: "publish", computed: "publish", wouldHold: false, reasons: [], metrics: null, liveAgeH: null, staleOverride: false, allowApplied: [] };

  const c = readCandidate(args.candidate);
  const liveText = readSpec(args.live ?? "none");
  const cand = c === null ? { metrics: { kind: cfg.kind, missing: true, topKeys: [], stamps: {} } } : extractFor(cfg, c.text, { bytes: c.bytes, now });
  const live = liveText === null ? { parsed: false, metrics: null } : extractFor(cfg, liveText, { bytes: Buffer.byteLength(liveText), now });
  const expectedIds = cfg.expected === "appResorts" ? appResortIds(args.resorts) : null;
  const allow = args.allow ? JSON.parse(readFileSync(args.allow, "utf8")).entries : (() => { try { return JSON.parse(readFileSync(join(HERE, "publish-gate-allow.json"), "utf8")).entries; } catch { return []; } })();
  const beside = args.beside ? JSON.parse(args.beside) : null;
  const provenance = args.provenance ? JSON.parse(readFileSync(args.provenance, "utf8")) : null;
  let liveCommittedAt = args["live-committed-at"] && ms(args["live-committed-at"]) !== null ? ms(args["live-committed-at"]) : null;
  /* --history-ref <ref> --history-path <path>: read the live file's commit time and its recent versions from git (gated-commit.sh
     always passes them). --fetch-remote/--fetch-branch: where to deepen a shallow checkout from. */
  const histCfg = { ...HISTORY_DEFAULTS, ...(isObj(all.history) ? all.history : {}) };
  let history = null, recent = [];
  if (args["history-ref"]) {
    history = gitHistory({ ref: args["history-ref"], path: args["history-path"] ?? cfg.file, now, windowH: histCfg.windowH, maxVersions: histCfg.maxVersions, remote: args["fetch-remote"] ?? null, branch: args["fetch-branch"] ?? null });
    if (liveCommittedAt === null && history.lastCommitAt) liveCommittedAt = ms(history.lastCommitAt);
    recent = history.versions.map((v) => extractFor(cfg, v.text, { bytes: Buffer.byteLength(v.text), now })).filter((x) => x.parsed).map((x) => x.metrics);
  }
  const result = compare(cfg, live.parsed ? live.metrics : null, cand.metrics, { allow, expectedIds, now, beside, provenance, liveCommittedAt, recent, historyWindowH: histCfg.windowH });
  if (history?.problem) { result.reasons.push({ check: "live commit time", verdict: "warn", live: null, candidate: null, threshold: null, detail: history.problem, class: "config" }); result.historyProblem = history.problem; }
  if (liveText !== null && !live.parsed) result.reasons.push({ check: "live file", verdict: "warn", live: null, candidate: null, threshold: null, detail: "the live file is not valid JSON; compared on schema only", class: "info" });
  if (result.decision === "publish" && result.reasons.some((r) => r.verdict === "warn")) result.decision = "warn";
  const applied = applyMode(result, mode);
  const noIds = (m) => (m ? { ...m, ids: undefined, idsCount: m.ids ? m.ids.length : null } : m); // the report is counts and times only
  /* alert: what deserves a tracked issue (see gate-issue.mjs). A dry run only warns in the log. */
  const alert = applied.decision === "hold" ? "hold" : applied.staleOverride && mode === "enforce" ? "stale" : applied.decision === "warn" && cfg.issueOnWarn && mode === "enforce" ? "warn" : null;
  const hist = history ? { shallow: history.shallow, deepened: history.deepened, exact: history.exact, versions: history.versions.length, inWindow: history.inWindow, sampled: history.sampled, problem: history.problem } : null;
  return { ...base, ...applied, alert, liveCommittedAt: liveCommittedAt === null ? null : iso(liveCommittedAt), history: hist, metrics: { live: noIds(live.parsed ? live.metrics : null), candidate: noIds(cand.metrics) } };
}

/* Which of two copies of a file is newer, by the artifact's own freshness stamp. A stamp more than 1 h in the future is not a
   time (unknown). Used by gated-commit.sh before every push. */
export function newerOf(cfg, oursText, theirsText, now = Date.now()) {
  const stamp = (text) => {
    try {
      const s = extract(cfg.kind, JSON.parse(text), { now }).stamps?.[cfg.freshField] ?? null;
      return s !== null && ms(s) > now + FUTURE_SLACK_H * 3.6e6 ? null : s;
    } catch { return null; }
  };
  if (!cfg.freshField) return "unknown";
  const a = stamp(oursText), b = stamp(theirsText);
  if (a === null || b === null) return "unknown";
  return ms(a) > ms(b) ? "ours-newer" : ms(a) < ms(b) ? "theirs-newer" : "equal";
}

/* The order gated-commit.sh gates in: files others describe (forecast, blend) before the files that describe them (editorial). */
export function gateOrder(all, names) {
  const rank = (n) => (all.artifacts?.[n]?.beside ?? []).some((k) => names.includes(BESIDE_SOURCE[k])) ? 1 : 0;
  return names.map((n, i) => ({ n, i })).sort((a, b) => rank(a.n) - rank(b.n) || a.i - b.i).map((x) => x.n);
}
/* The artifacts each artifact describes (its dependencies), among those named. */
export const dependsOn = (all, name) => (all.artifacts?.[name]?.beside ?? []).map((k) => BESIDE_SOURCE[k]).filter(Boolean);

/* plan: one line per named item, in gate order: name<TAB>path<TAB>mode<TAB>failMode<TAB>status<TAB>deps<TAB>beside.
   beside: "beside" when the artifact describes another file (editorial), whether or not that file is named in this call (D4).
   status ok | unknown | disabled. An unknown name takes the failMode of the artifact whose file it names, if any ("?" if none);
   gated-commit.sh then applies its safest default (see there). */
export async function planLines({ config, flags, items }) {
  const all = loadConfig(config);
  const flag = await readSwitch(flags);
  const parsed = items.map((s) => { const i = s.indexOf("="); return { name: s.slice(0, i), path: s.slice(i + 1) }; });
  const ok = parsed.filter((p) => all.artifacts[p.name] && (!all.artifacts[p.name].file || all.artifacts[p.name].file === p.path)).map((p) => p.name);
  const mismatched = parsed.filter((p) => all.artifacts[p.name] && !ok.includes(p.name)).map((p) => p.name);
  const order = gateOrder(all, [...ok, ...mismatched]);
  const rows = [];
  for (const n of order) {
    const p = parsed.find((x) => x.name === n), a = all.artifacts[n];
    /* A name whose settings are for ANOTHER file (weather=public/temps.json) would be judged by the wrong rules: refused, and
       handled like an unknown name (the safest default for the file it names), loudly. */
    if (a.file && p.path !== a.file) {
      /* gate-5: a path that IS another artifact's file is gated with THAT artifact's rules ("renamed=<given name>"; loud in
         gated-commit.sh). A path no artifact owns is a "mismatch": the safest default for that file. */
      const real = Object.entries(all.artifacts).find(([, x]) => x.file === p.path);
      if (real && !parsed.some((x) => x.name === real[0])) {
        const [rn, ra] = real;
        rows.push([rn, p.path, effectiveMode(flag, ra.disabled ? "enforce" : ra.mode), ra.failMode, ra.disabled ? "disabled" : `renamed=${n}`, "-", (ra.beside ?? []).length ? "beside" : "-"]);
      } else rows.push([n, p.path, effectiveMode(flag, "enforce"), real ? real[1].failMode : "?", "mismatch", "-", "-"]);
      continue;
    }
    /* A disabled artifact is judged like an unknown one: under "on" it is assumed to enforce, so a fail-closed one is held. */
    rows.push([n, p.path, effectiveMode(flag, a.disabled ? "enforce" : a.mode), a.failMode, a.disabled ? "disabled" : "ok", dependsOn(all, n).filter((d) => ok.includes(d)).join(",") || "-", (a.beside ?? []).length ? "beside" : "-"]);
  }
  for (const p of parsed.filter((x) => !all.artifacts[x.name])) {
    const byPath = Object.values(all.artifacts).find((a) => a.file === p.path);
    rows.push([p.name, p.path, effectiveMode(flag, "enforce"), byPath ? byPath.failMode : "?", "unknown", "-", "-"]);
  }
  return rows.map((r) => r.join("\t"));
}

/* The beside-stamps an editorial must match: each source's freshness stamp EXACTLY as written in the copy that will be live
   (the item's working file when it is part of this commit, else the ref's copy). Blend falls back to fetchedAt like the app. */
export function besideFor({ all, ref, items }) {
  const out = {};
  const parsed = items.map((s) => { const i = s.indexOf("="); return { name: s.slice(0, i), path: s.slice(i + 1) }; });
  for (const [key, art] of Object.entries(BESIDE_SOURCE)) {
    const a = all.artifacts?.[art];
    if (!a) continue;
    const item = parsed.find((p) => p.name === art);
    let text = null;
    try { text = item ? (readCandidate(item.path)?.text ?? null) : readSpec(`git:${ref}:${a.file}`); } catch { text = null; }
    if (text === null) continue;
    try { const d = JSON.parse(text); const v = d.generatedAt ?? (art === "blend-forecast" ? d.fetchedAt : undefined); if (typeof v === "string") out[key] = v; } catch { /* unreadable: leave out */ }
  }
  return out;
}

export function summaryMarkdown(reports) {
  const rows = ["| artifact | mode | decision | what the gate saw |", "|---|---|---|---|"];
  for (const r of reports) {
    const seen = (r.reasons ?? []).filter((x) => x.verdict === "hold" || x.verdict === "warn").map((x) => `${x.verdict}: ${x.check} (${x.detail})`).join("; ") || "all checks ok";
    const ev = (r.events ?? []).map((e) => `${e.kind}: ${e.detail}`).join("; ");
    rows.push(`| ${r.artifact} | ${r.mode ?? "?"} | ${r.decision ?? "?"}${r.wouldHold ? " (would hold)" : ""}${r.staleOverride ? " (stale override)" : ""}${r.gateFailed ? " (GATE FAILED)" : ""} | ${`${seen}${ev ? `; push: ${ev}` : ""}`.replace(/\|/g, "/")} |`);
    const hint = releaseHint(r);
    if (hint) rows.push(`| ${r.artifact} | | **how to release** | ${hint.replace(/\|/g, "/")} |`);
  }
  return rows.join("\n");
}

/* Holds no staleness override lifts (fatal, dependency, config; and a future stamp on a candidate that cannot otherwise be fresh)
   are deliberate: an unusable file must not replace a usable one automatically. A person releases them. */
export function releaseHint(report) {
  const holds = (report.reasons ?? []).filter((r) => r.verdict === "hold");
  const stuck = holds.some((r) => NEVER_LIFTED.has(r.class) || r.check === "times not in the future");
  if (report.decision !== "hold" || !stuck) return null;
  return `This hold does not lift by itself (deliberate: ${holds.map((r) => r.check).join("; ")}). To release it after checking the file: set "mode": "dry" for "${report.artifact}" in scripts/ops/publish-gate.json (or ops.publishGate to "preview" in public/flags.json) and re-run the workflow; for a resort that is gone on purpose, add an allow-list entry with an expiry in scripts/ops/publish-gate-allow.json. Put it back afterwards.`;
}
export function printSummary(report, log = console.log) {
  log(`publish gate [${report.artifact}] mode=${report.mode} decision=${report.decision}${report.wouldHold ? " (would hold)" : ""}${report.staleOverride ? " (stale override)" : ""}`);
  for (const r of report.reasons) log(`  ${r.verdict.toUpperCase().padEnd(4)} ${r.check}: ${r.detail ?? ""}`);
  if (report.staleOverride) log(`::${report.mode === "dry" ? "warning" : "error"}::publish gate [${report.artifact}]: the live file is ${report.liveAgeH} h old, so the candidate is published although it failed a check. Look at the report.`);
  else if (report.decision === "hold") { log(`::error::publish gate [${report.artifact}] is HOLDING the candidate: ${report.reasons.filter((r) => r.verdict === "hold").map((r) => r.check).join("; ")}`); const h = releaseHint(report); if (h) log(`::error::publish gate [${report.artifact}]: ${h}`); }
  else if (report.wouldHold) log(`::warning::publish gate [${report.artifact}] dry run: would have held (${report.reasons.filter((r) => r.verdict === "hold").map((r) => r.check).join("; ")})`);
  else if (report.decision === "warn") log(`::warning::publish gate [${report.artifact}]: ${report.reasons.filter((r) => r.verdict === "warn").map((r) => r.check).join("; ")}`);
}

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

export async function main(argv = process.argv.slice(2), env = process.env) {
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  if (cmd === "compare") {
    let report;
    try { report = await runCompare(args, env); }
    catch (e) { console.error(`::error::publish gate failed to run: ${e.message}`); return 3; }
    if (args.report) writeFileSync(args.report, JSON.stringify(report, null, 2));
    printSummary(report);
    return report.decision === "hold" ? 10 : 0;
  }
  if (cmd === "replay") {
    const cfg = artifactConfig(loadConfig(args.config), args.artifact);
    const lines = readFileSync(args.history, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const exp = args.expected ? expectedAt(readFileSync(args.expected, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) : null;
    const all = loadConfig(args.config), history = { ...HISTORY_DEFAULTS, ...(isObj(all.history) ? all.history : {}) };
    if (args.chained === "true") {
      const c = replayChained(cfg, lines, { expectedFor: exp, history });
      console.log(`${args.artifact}: ${c.rows.length} candidates, ${c.held} held, ${c.lifted} stale-lifted, longest held stretch ${c.longestHeldH} h${c.heldAtEnd ? " (STILL HELD at the end)" : ""}`);
      for (const r of c.rows.filter((x) => x.decision === "hold" || x.staleOverride)) console.log(`  ${r.decision === "hold" ? "HOLD" : "LIFT"} ${r.at} liveAge=${r.liveAgeH}h ${r.reasons.map((x) => `${x.check}[${x.class}] ${x.detail}`).join(" | ").slice(0, 200)}`);
      return 0;
    }
    const res = replay(cfg, lines, { expectedFor: exp, history });
    const bad = res.filter((r) => r.decision !== "publish");
    console.log(`${args.artifact}: ${res.length} transitions, ${bad.length} not plain publish`);
    for (const r of bad) console.log(`  ${r.at} ${r.sha.slice(0, 8)} ${r.decision}: ${r.reasons.map((x) => `${x.check} (${x.detail})`).join("; ")}`);
    return 0;
  }
  if (cmd === "verdict") { // prints "<publish|hold> <red|ok>"; with no readable report, writes a minimal one saying the gate failed
    const report = readJson(args.report);
    const v = verdict({ report, exitCode: Number(args.exit), failMode: args["fail-mode"], mode: args.mode, gateOnly: args["gate-only"] === "true" });
    if (v.loud) console.error(v.loud);
    if ((!isObj(report) || Number(args.exit) === 3) && args.mode !== "off" && args.artifact) {
      writeFileSync(args.report, JSON.stringify({ artifact: args.artifact, gateVersion: GATE_VERSION, mode: args.mode, decision: v.action, gateFailed: true, alert: "broken",
        reasons: [{ check: "gate ran", verdict: v.action === "hold" ? "hold" : "warn", detail: v.loud ?? "the gate failed", class: "config" }] }, null, 2));
    }
    console.log(`${v.action} ${v.red ? "red" : "ok"}${isObj(report) && report.wouldHold === true && v.action !== "hold" ? " would-hold" : ""}`);
    return 0;
  }
  if (cmd === "plan") { // see planLines; exit 4 (and nothing on stdout) when the settings cannot be read
    try { for (const l of await planLines({ config: args.config, flags: args.flags, items: (args.items ?? "").split(",").filter(Boolean) })) console.log(l); }
    catch (e) { console.error(`::error::publish gate settings could not be read: ${e.message}`); return 4; }
    return 0;
  }
  if (cmd === "flag") { console.log(await readSwitch(args.flags)); return 0; } // the switch alone (needs no gate settings)
  if (cmd === "fresh") { // ours-newer | theirs-newer | equal | unknown. --path: find the settings by file when the name is unknown
    let cfg = null;
    try {
      const all = loadConfig(args.config);
      cfg = all.artifacts[args.artifact] ? artifactConfig(all, args.artifact) : Object.values(all.artifacts).find((a) => args.path && a.file === args.path) ?? null;
    } catch { cfg = null; }
    const theirs = cfg ? readSpec(args.theirs) : null;
    console.log(cfg === null || theirs === null ? "unknown" : newerOf(cfg, readFileSync(args.ours, "utf8"), theirs));
    return 0;
  }
  if (cmd === "beside") { // --artifact: only the keys that artifact's "beside" setting names
    const all = loadConfig(args.config), b = besideFor({ all, ref: args.ref, items: (args.items ?? "").split(",").filter(Boolean) });
    const keys = args.artifact ? (all.artifacts?.[args.artifact]?.beside ?? []) : Object.keys(b);
    console.log(JSON.stringify(Object.fromEntries(Object.entries(b).filter(([k]) => keys.includes(k)))));
    return 0;
  }
  if (cmd === "annotate") { // add one push-time event to a report; --replace-with: a re-gate report that becomes the report (events kept)
    const old = readJson(args.report) ?? { artifact: args.artifact ?? null };
    const next = args["replace-with"] ? (readJson(args["replace-with"]) ?? old) : old;
    const events = [...(old.events ?? []), { at: new Date().toISOString(), kind: args.kind, detail: args.detail }];
    writeFileSync(args.report, JSON.stringify({ ...next, firstDecision: old.firstDecision ?? old.decision ?? null, events }, null, 2));
    return 0;
  }
  if (cmd === "summary") { // --files a,b (this call's reports only) or --reports <dir>
    const files = args.files ? args.files.split(",").filter(Boolean) : readdirSync(args.reports).filter((f) => f.endsWith(".json")).sort().map((f) => join(args.reports, f));
    const reports = files.map(readJson).filter((r) => isObj(r) && r.artifact);
    console.log(summaryMarkdown(reports));
    return 0;
  }
  console.error("usage: publish-gate.mjs compare|replay|verdict|plan|flag|fresh|beside|annotate|summary ...");
  return 3;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(await main());
