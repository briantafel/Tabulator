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
 *   node publish-gate.mjs verdict --report r.json --exit <code> --fail-mode open|closed --mode enforce|dry|off
 * plus small helpers used by gated-commit.sh: plan (mode + failMode), fresh (which copy is newer), beside, summary.
 *
 * Rules that hold everywhere:
 *   - Missing data is never zero. A missing block is "unknown" (null): a candidate that lacks something the live file has is
 *     HELD as a schema problem; a live file that lacks something is simply not compared on it.
 *   - Fail open for freshness-critical files: if the gate itself breaks (exit 3, no report, timeout) a fail-open artifact
 *     publishes, loudly. Only an explicit "hold" in a readable report holds. A fail-closed artifact (model parameters,
 *     verify/latest) holds on a gate failure.
 *   - A hold can never outlast the stale threshold for a fail-open artifact (staleness override, below).
 *   - Every report is public-safe: counts, ratios and timestamps. No paid values (paid sources are only ever summed). */
import { readFileSync, writeFileSync, statSync, readdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const GATE_VERSION = "gate-1";
export const KINDS = Object.freeze(["resortsArray", "resortsMap", "blend", "editorial", "params", "verifyStats", "terrainIndex"]);
/* Top-level timestamps worth keeping. Anything else in a file is content and is not looked at. */
const STAMP_KEYS = ["generatedAt", "updatedAt", "init", "sfGeneratedAt", "forecastGeneratedAt", "blendGeneratedAt", "writtenAt"];

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const ms = (s) => { if (typeof s !== "string") return null; const t = Date.parse(s); return Number.isFinite(t) ? t : null; };
const iso = (t) => new Date(t).toISOString();
export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* ------------------------------------------------------------------ extract */

function stampsOf(doc) {
  const stamps = {}, bad = [], unknown = [];
  const take = (name, v) => {
    if (v === undefined) return;
    if (v === null) { unknown.push(name); return; } // present but unknown: not a time, not an error, not zero
    const t = ms(v);
    if (t === null) bad.push(name); else stamps[name] = iso(t);
  };
  for (const k of STAMP_KEYS) take(k, doc[k]);
  if (isObj(doc.modelRuns)) for (const [k, v] of Object.entries(doc.modelRuns)) take(`modelRuns.${k}`, v);
  return { stamps, bad, unknown };
}

function resortBlock(doc, kind, inner) {
  const list = doc.resorts;
  let ids = null, entries = null;
  if (kind === "resortsArray" && Array.isArray(list)) {
    entries = list.filter(isObj);
    ids = entries.map((r) => r.id).filter((x) => typeof x === "string");
  } else if (kind !== "resortsArray" && isObj(list)) {
    ids = Object.keys(list);
    entries = Object.values(list).filter(isObj);
  }
  if (ids === null) return { resorts: null, ids: null, carried: null, innerMedian: null };
  const out = { resorts: kind === "resortsArray" ? list.length : ids.length, ids: [...ids].sort(), carried: entries.filter((r) => r.carried === true).length, innerMedian: null };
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

  const { stamps, bad, unknown } = stampsOf(doc);
  const out = { ...m, stamps, badStamps: bad, unknownStamps: unknown };

  if (kind === "editorial") return out;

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

  const block = resortBlock(doc, kind, opts.inner);
  Object.assign(out, block);
  if (kind === "blend") {
    const n = isObj(doc.nbmSnowLine) ? doc.nbmSnowLine : null;
    out.nbmOn = n ? n.on === true : null;
    out.nbmCoverage = n && isNum(n.resorts) ? n.resorts : null;
  }
  return out;
}

/* ------------------------------------------------------------------ compare */

/* Active allow-list entries for one artifact, plus a warning for each expired or malformed one (never silently ignored). */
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

export function compare(cfg, live, cand, { allow = [], expectedIds = null, now = Date.now(), beside = null, provenance = null } = {}) {
  const reasons = [];
  const add = (check, verdict, l, c, threshold, detail, cls = "regression") => reasons.push({ check, live: l ?? null, candidate: c ?? null, threshold: threshold ?? null, verdict, detail, class: cls });
  const { active, warnings } = activeAllow(allow, cfg.artifact, now);
  for (const w of warnings) add("allow-list", "warn", null, null, null, w, "info");
  const allowApplied = [];
  const allowed = (entity, change) => {
    const e = active.find((a) => a.entity === entity && a.change === change);
    if (e) allowApplied.push({ entity, change, reason: e.reason, by: e.by, expires: e.expires });
    return !!e;
  };
  const haveLive = !!live;
  if (!haveLive) add("live baseline", "skip", null, null, null, "no live file to compare with; schema checks only", "info");

  /* 1. Schema: required keys and readable timestamps. A candidate without them is held, whatever the live file looks like. */
  if (cand.unparsed) add("valid JSON", "hold", null, null, null, "the candidate file is not valid JSON", "schema");
  const missingKeys = (cfg.required ?? []).filter((k) => !cand.topKeys.includes(k));
  if (missingKeys.length) add("required keys", "hold", null, cand.topKeys.length, null, `missing: ${missingKeys.join(", ")}`, "schema");
  else if ((cfg.required ?? []).length) add("required keys", "ok", null, null, null, "all present", "schema");
  if (cand.badStamps?.length) add("timestamps", "hold", null, null, null, `not a readable time: ${cand.badStamps.join(", ")}`, "schema");

  /* 2. Not older than live, for each timestamp named in cfg.notOlder (model runs included). Equal is fine: a rebuild of the same
        run is not a regression (the design said "<=" for forecast.json; equal cannot overwrite anything newer). */
  for (const name of cfg.notOlder ?? []) {
    const l = live?.stamps?.[name] ?? null, c = cand.stamps?.[name] ?? null;
    if (l === null) continue;
    if (c === null && cand.unknownStamps?.includes(name)) add(`${name} not older`, "warn", l, null, null, "the candidate gives no time for it (null), so it cannot be shown to be newer", "info");
    else if (c === null) add(`${name} not older`, "hold", l, null, null, "the candidate has no such time but the live file does", "schema");
    else if (ms(c) < ms(l)) add(`${name} not older`, "hold", l, c, null, `candidate is ${((ms(l) - ms(c)) / 3.6e6).toFixed(1)} h older than live`, "order");
    else add(`${name} not older`, "ok", l, c, null, "same or newer");
  }

  /* 3. Beside-files (editorial must describe the forecast/blend published with it). The caller passes what is published. */
  for (const name of cfg.beside ?? []) {
    const want = beside?.[name], c = cand.stamps?.[name] ?? null;
    if (want === undefined || want === null) add(`${name} matches published`, "skip", null, c, null, "no published value supplied", "info");
    else if (c === null) add(`${name} matches published`, "hold", want, null, null, "candidate lacks it", "schema");
    else if (ms(c) !== ms(want)) add(`${name} matches published`, "hold", want, c, null, "the text describes a different file than the one being published", "schema");
    else add(`${name} matches published`, "ok", want, c);
  }

  /* 4. Coverage: resorts present, counted only among the resorts the app expects (a resort removed from resorts.json is an
        expected decrease). A live resort the candidate lacks may be allow-listed (change "missing") and then leaves the baseline. */
  let candCount = null, baseCount = null, expectedCount = null;
  if (cfg.holdBelowRatio !== undefined) {
    const inExp = (id) => !expectedIds || expectedIds.includes(id);
    const countOf = (m) => (m.ids ? m.ids.filter(inExp).length : m.resorts);
    candCount = cand.resorts === null ? null : countOf(cand);
    expectedCount = expectedIds ? expectedIds.length : null;
    if (candCount === null) add("resort coverage", "hold", live?.resorts ?? null, null, null, "the candidate has no resorts block", "schema");
    else if (haveLive && live.resorts !== null) {
      baseCount = countOf(live);
      if (live.ids && cand.ids) {
        const have = new Set(cand.ids);
        const gone = live.ids.filter((id) => inExp(id) && !have.has(id));
        const ok = gone.filter((id) => allowed(id, "missing"));
        baseCount -= ok.length;
      }
      const hold = cfg.holdBelowRatio * baseCount, warn = cfg.warnBelowRatio !== undefined ? cfg.warnBelowRatio * baseCount : null;
      const carried = cand.carried ? `; ${cand.carried} of them carried forward from an earlier run` : "";
      if (candCount < hold) add("resort coverage", "hold", baseCount, candCount, `${cfg.holdBelowRatio} x live`, `${candCount} of ${baseCount} resorts (below ${+hold.toFixed(2)})${carried}`);
      else if (warn !== null && candCount < warn) add("resort coverage", "warn", baseCount, candCount, `${cfg.warnBelowRatio} x live`, `${candCount} of ${baseCount} resorts (a partial file)${carried}`);
      else add("resort coverage", "ok", baseCount, candCount, `${cfg.holdBelowRatio} x live`, `${candCount} of ${baseCount} resorts${carried}`);
    }
  }

  /* 5. Size. */
  if (cfg.minBytesRatio !== undefined && haveLive && isNum(live.bytes) && isNum(cand.bytes)) {
    const floor = cfg.minBytesRatio * live.bytes;
    add("file size", cand.bytes < floor ? "hold" : "ok", live.bytes, cand.bytes, `${cfg.minBytesRatio} x live`, `${cand.bytes} bytes vs ${live.bytes}`);
  }

  /* 6. Inner depth (forecast: median days per resort). */
  if (cfg.inner && cand.resorts !== null) {
    if (cand.innerMedian === null) add("inner depth", "skip", null, null, null, "not measured", "info");
    else add(`median ${cfg.inner.key} per resort`, cand.innerMedian < cfg.inner.min ? "hold" : "ok", null, cand.innerMedian, `>= ${cfg.inner.min}`, `${cand.innerMedian} entries`);
  }

  /* 7. Blend: NBM snow-line coverage dropping to nothing while the line is switched on is a warning, never a hold. */
  if (cfg.kind === "blend" && haveLive && cand.nbmOn === true && live.nbmCoverage > 0 && !(cand.nbmCoverage > 0))
    add("nbm snow-line coverage", "warn", live.nbmCoverage, cand.nbmCoverage, null, "the snow line is on but covers no resorts (falls back to the 2 C rule)");

  /* 8. Model parameters (fail closed). */
  if (cfg.kind === "params") {
    if (cand.nonFinite > 0) add("finite numbers", "hold", null, cand.nonFinite, "0", `${cand.nonFinite} weight/factor/bias values are missing or not numbers`, "schema");
    if (cand.weightSumMaxDev !== null) add("weights sum to 1", cand.weightSumMaxDev > 0.01 ? "hold" : "ok", null, +cand.weightSumMaxDev.toFixed(4), "+/- 0.01", `largest miss ${cand.weightSumMaxDev.toFixed(4)}`, "schema");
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
      const good = provenance && ["schedule", "workflow_dispatch"].includes(provenance.event) && provenance.conclusion === "success";
      add("source run provenance", good ? "ok" : "hold", null, provenance ? `${provenance.event}/${provenance.conclusion}` : null, "scheduled or dispatched run that passed", good ? "verified" : "the verify run behind these numbers is not proven good", "schema");
    }
  }

  /* 9. verify/latest (fail closed): the scored sample must not shrink. */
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

  /* 10. Terrain/regional maps: the number of maps still inside the app's age limit must not fall by more than a couple. */
  if (cfg.kind === "terrainIndex" && haveLive) {
    const slack = cfg.freshSlack ?? 2;
    add("maps within age limit", cand.fresh < live.fresh - slack ? "hold" : "ok", live.fresh, cand.fresh, `>= live - ${slack}`, `${cand.fresh} fresh of ${cand.maps}`);
  }

  /* Decision. */
  let decision = reasons.some((r) => r.verdict === "hold") ? "hold" : reasons.some((r) => r.verdict === "warn") ? "warn" : "publish";
  const liveStamp = haveLive && cfg.freshField ? live.stamps?.[cfg.freshField] ?? null : null;
  const liveAgeH = liveStamp ? +((now - ms(liveStamp)) / 3.6e6).toFixed(2) : null;
  let staleOverride = false;

  /* Staleness override: a hold may never outlast one cycle past the stale threshold. Only for fail-open (freshness-critical)
     files; only when the only holds are coverage/size/depth ones (class "regression": no schema problem, and never "the file is
     OLDER than live", class "order": a stale live file does not make an older candidate better) and it meets the producer's own minimum. */
  if (decision === "hold" && cfg.failMode === "open" && cfg.staleAfterH && liveAgeH !== null && liveAgeH >= cfg.staleAfterH) {
    const holds = reasons.filter((r) => r.verdict === "hold");
    const floor = cfg.producerMinRatio !== undefined && (expectedCount ?? baseCount) ? cfg.producerMinRatio * (expectedCount ?? baseCount) : null;
    const producerOk = floor === null || (candCount !== null && candCount >= floor);
    if (holds.every((r) => r.class === "regression") && producerOk) {
      staleOverride = true;
      decision = "warn";
      add("stale override", "warn", liveAgeH, null, `live >= ${cfg.staleAfterH} h old`, `live file is ${liveAgeH} h old, so this file is published despite: ${holds.map((r) => r.check).join("; ")}`, "info");
    }
  }
  return { decision, reasons, liveAgeH, staleOverride, allowApplied };
}

/* Mode: the global switch ops.publishGate (off | preview | on) over the artifact's own mode. */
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
   Anything else (crash, timeout, no report) follows the artifact's failMode, and a dry/off run never holds. */
export function verdict({ report, exitCode, failMode, mode }) {
  const ok = isObj(report) && typeof report.decision === "string" && ["publish", "warn", "hold"].includes(report.decision);
  if (mode === "off") return { action: "publish", loud: null };
  if (ok && exitCode !== 3) {
    if (report.decision === "hold" && mode === "enforce") return { action: "hold", loud: null };
    return { action: "publish", loud: null };
  }
  const why = !isObj(report) ? "no report" : !ok ? "unreadable report" : "gate exit code 3";
  if (failMode === "closed" && mode === "enforce") return { action: "hold", loud: `::error::publish gate failed (${why}); this artifact fails closed, so it is held` };
  return { action: "publish", loud: `::error::publish gate failed (${why}); publishing anyway because ${mode === "dry" ? "this is a dry run" : "this artifact fails open"}` };
}

/* ------------------------------------------------------------------ replay */

/* lines: [{ sha, at, metrics }] oldest first. Ids may be left out of a line when they match the line before. Every consecutive
   pair is run through compare with now = the candidate's commit time. Returns the transitions. */
export function replay(cfg, lines, { expectedFor = null, allow = [] } = {}) {
  const out = [];
  let prevIds = null, prev = null;
  for (const line of lines) {
    const metrics = { ...line.metrics };
    if (metrics.ids === undefined && metrics.resorts !== null && prevIds) metrics.ids = prevIds;
    if (metrics.ids) prevIds = metrics.ids;
    if (prev) {
      const expectedIds = expectedFor ? expectedFor(line) : null;
      const r = compare(cfg, prev, metrics, { now: Date.parse(line.at), allow, expectedIds });
      out.push({ sha: line.sha, at: line.at, decision: r.decision, staleOverride: r.staleOverride, reasons: r.reasons.filter((x) => x.verdict !== "ok" && x.verdict !== "skip") });
    }
    prev = metrics;
  }
  return out;
}

/* ------------------------------------------------------------------ CLI */

const HERE = dirname(fileURLToPath(import.meta.url));
export function loadConfig(path = join(HERE, "publish-gate.json")) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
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

function readLive(spec) {
  if (spec === "none") return null;
  if (spec.startsWith("git:")) {
    const [, ref, ...rest] = spec.split(":");
    try { return execFileSync("git", ["show", `${ref}:${rest.join(":")}`], { encoding: "utf8", maxBuffer: 200e6, stdio: ["ignore", "pipe", "ignore"] }); }
    catch { return null; } // not on that ref (yet): no baseline
  }
  return readFileSync(spec, "utf8");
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
  const metrics = extract(cfg.kind, doc, { inner: cfg.inner, ...opts });
  return { parsed, metrics: parsed ? metrics : { ...metrics, unparsed: true } };
}

export function runCompare(args, env = process.env) {
  const all = loadConfig(args.config), cfg = artifactConfig(all, args.artifact);
  const now = args.now ? Date.parse(args.now) : Date.now();
  const flagFile = args.flags ? JSON.parse(readFileSync(args.flags, "utf8")) : null;
  const mode = args.mode ?? (flagFile ? effectiveMode(flagFile["ops.publishGate"], cfg.mode) : cfg.mode);
  const base = { artifact: args.artifact, gateVersion: GATE_VERSION, mode, event: args.event ?? env.GITHUB_EVENT_NAME ?? null, sha: args.sha ?? env.GITHUB_SHA ?? null };
  if (mode === "off") return { ...base, decision: "publish", computed: "publish", wouldHold: false, reasons: [], metrics: null, liveAgeH: null, staleOverride: false, allowApplied: [] };

  const candText = readFileSync(args.candidate, "utf8");
  const liveText = readLive(args.live ?? "none");
  const cand = extractFor(cfg, candText, { bytes: statSync(args.candidate).size, now });
  const live = liveText === null ? { parsed: false, metrics: null } : extractFor(cfg, liveText, { bytes: Buffer.byteLength(liveText), now });
  const expectedIds = cfg.expected === "appResorts" ? appResortIds(args.resorts) : null;
  const allow = args.allow ? JSON.parse(readFileSync(args.allow, "utf8")).entries : (() => { try { return JSON.parse(readFileSync(join(HERE, "publish-gate-allow.json"), "utf8")).entries; } catch { return []; } })();
  const beside = args.beside ? JSON.parse(args.beside) : null;
  const provenance = args.provenance ? JSON.parse(readFileSync(args.provenance, "utf8")) : null;
  const result = compare(cfg, live.parsed ? live.metrics : null, cand.metrics, { allow, expectedIds, now, beside, provenance });
  if (liveText !== null && !live.parsed) result.reasons.push({ check: "live file", verdict: "warn", live: null, candidate: null, threshold: null, detail: "the live file is not valid JSON; compared on schema only", class: "info" });
  if (result.decision === "publish" && result.reasons.some((r) => r.verdict === "warn")) result.decision = "warn";
  const applied = applyMode(result, mode);
  const noIds = (m) => (m ? { ...m, ids: undefined, idsCount: m.ids ? m.ids.length : null } : m); // the report is counts and times only
  /* alert: what deserves a tracked issue (see gate-issue.mjs). A dry run only warns in the log. */
  const alert = applied.decision === "hold" ? "hold" : applied.staleOverride && mode === "enforce" ? "stale" : applied.decision === "warn" && cfg.issueOnWarn && mode === "enforce" ? "warn" : null;
  return { ...base, ...applied, alert, metrics: { live: noIds(live.parsed ? live.metrics : null), candidate: noIds(cand.metrics) } };
}

/* Which of two copies of a file is newer, by the artifact's own freshness stamp. Used by gated-commit.sh after a rebase. */
export function newerOf(cfg, oursText, theirsText, now = Date.now()) {
  const stamp = (text) => {
    try { return extract(cfg.kind, JSON.parse(text), { now }).stamps?.[cfg.freshField] ?? null; } catch { return null; }
  };
  if (!cfg.freshField) return "unknown";
  const a = stamp(oursText), b = stamp(theirsText);
  if (a === null || b === null) return "unknown";
  return ms(a) > ms(b) ? "ours-newer" : ms(a) < ms(b) ? "theirs-newer" : "equal";
}

export function summaryMarkdown(reports) {
  const rows = ["| artifact | mode | decision | what the gate saw |", "|---|---|---|---|"];
  for (const r of reports) {
    const seen = r.reasons.filter((x) => x.verdict === "hold" || x.verdict === "warn").map((x) => `${x.verdict}: ${x.check} (${x.detail})`).join("; ") || "all checks ok";
    rows.push(`| ${r.artifact} | ${r.mode} | ${r.decision}${r.wouldHold ? " (would hold)" : ""}${r.staleOverride ? " (stale override)" : ""} | ${seen.replace(/\|/g, "/")} |`);
  }
  return rows.join("\n");
}

export function printSummary(report, log = console.log) {
  log(`publish gate [${report.artifact}] mode=${report.mode} decision=${report.decision}${report.wouldHold ? " (would hold)" : ""}${report.staleOverride ? " (stale override)" : ""}`);
  for (const r of report.reasons) log(`  ${r.verdict.toUpperCase().padEnd(4)} ${r.check}: ${r.detail ?? ""}`);
  if (report.staleOverride) log(`::error::publish gate [${report.artifact}]: the live file is ${report.liveAgeH} h old, so the candidate is published although it failed a check. Look at the report.`);
  else if (report.decision === "hold") log(`::error::publish gate [${report.artifact}] is HOLDING the candidate: ${report.reasons.filter((r) => r.verdict === "hold").map((r) => r.check).join("; ")}`);
  else if (report.wouldHold) log(`::warning::publish gate [${report.artifact}] dry run: would have held (${report.reasons.filter((r) => r.verdict === "hold").map((r) => r.check).join("; ")})`);
  else if (report.decision === "warn") log(`::warning::publish gate [${report.artifact}]: ${report.reasons.filter((r) => r.verdict === "warn").map((r) => r.check).join("; ")}`);
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  if (cmd === "compare") {
    let report;
    try { report = runCompare(args, env); }
    catch (e) { console.error(`::error::publish gate failed to run: ${e.message}`); return 3; }
    if (args.report) writeFileSync(args.report, JSON.stringify(report, null, 2));
    printSummary(report);
    return report.decision === "hold" ? 10 : 0;
  }
  if (cmd === "replay") {
    const cfg = artifactConfig(loadConfig(args.config), args.artifact);
    const lines = readFileSync(args.history, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const res = replay(cfg, lines);
    const bad = res.filter((r) => r.decision !== "publish");
    console.log(`${args.artifact}: ${res.length} transitions, ${bad.length} not plain publish`);
    for (const r of bad) console.log(`  ${r.at} ${r.sha.slice(0, 8)} ${r.decision}: ${r.reasons.map((x) => `${x.check} (${x.detail})`).join("; ")}`);
    return 0;
  }
  if (cmd === "verdict") {
    let report = null;
    try { report = JSON.parse(readFileSync(args.report, "utf8")); } catch { /* no readable report */ }
    const v = verdict({ report, exitCode: Number(args.exit), failMode: args["fail-mode"], mode: args.mode });
    if (v.loud) console.error(v.loud);
    console.log(v.action);
    return 0;
  }
  if (cmd === "plan") { // "<mode> <failMode>" for one artifact under the global switch; a broken flags file means off
    const cfg = artifactConfig(loadConfig(args.config), args.artifact);
    let flag = "off";
    try { flag = JSON.parse(readFileSync(args.flags, "utf8"))["ops.publishGate"]; } catch { /* missing or broken file: off */ }
    console.log(`${effectiveMode(flag, cfg.mode)} ${cfg.failMode}`);
    return 0;
  }
  if (cmd === "fresh") {
    const cfg = artifactConfig(loadConfig(args.config), args.artifact);
    const theirs = readLive(args.theirs);
    console.log(theirs === null ? "unknown" : newerOf(cfg, readFileSync(args.ours, "utf8"), theirs));
    return 0;
  }
  if (cmd === "beside") { // the generatedAt of the forecast / blend files as they will be published, for the editorial checks
    const out = {};
    for (const [opt, key] of [["forecast", "forecastGeneratedAt"], ["blend", "blendGeneratedAt"]]) {
      if (!args[opt] || !existsSync(args[opt])) continue;
      try { const t = ms(JSON.parse(readFileSync(args[opt], "utf8")).generatedAt); if (t !== null) out[key] = iso(t); } catch { /* unreadable: leave out */ }
    }
    console.log(JSON.stringify(out));
    return 0;
  }
  if (cmd === "summary") {
    const reports = readdirSync(args.reports).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(args.reports, f), "utf8"))).filter((r) => r.artifact && r.decision);
    console.log(summaryMarkdown(reports));
    return 0;
  }
  console.error("usage: publish-gate.mjs compare|replay|verdict|plan|fresh|beside|summary ...");
  return 3;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
