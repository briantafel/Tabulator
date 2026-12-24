#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * Build public/season.json: season to date for every US resort with a
 * SNOTEL station nearby (claude/calendar-shaping-up-plan.md, step 1).
 *
 *   node scripts/season/build.js public
 *
 * Source: NRCS AWDB (public, no key). For each resort, the up-to-three
 * active SNOTEL stations within 30 km that the archive already maps
 * (scripts/archive/snotel.js pickStations), daily since Oct 1:
 * snow depth, SWE, accumulated precipitation, daily high and low, plus the
 * 1991–2020 MEDIAN depth and SWE for each date (AWDB centralTendencyType).
 *
 * Fails loudly (settled rule): a stations list that looks wrong, no medians
 * at all, or fewer than MIN_RESORTS resorts summarised all throw, so CI goes
 * red instead of shipping a plausible-looking empty file.
 * ------------------------------------------------------------------ */
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { carryForwardReports, describeCarry } from "./carry.js";
import { phase, deadline, writeDegraded, PHASE_BUDGETS_MS } from "./phase.js";
import { awdbFetch, awdbBudget, writeAwdbSummary } from "./awdb-fetch.js";
import { skireportToRows } from "../archive/onthesnow.js";
import { createOtsTimer } from "../archive/ots-timing.js";
import { coordsOf } from "../archive/common.js";
import { zoneFor, nearestZone, parseAvorgProduct, parseAvcanProduct, maxBand, withHistory, keptHistory, parseUacForecast, uacSlug } from "./avalanche.js";
import { pickStations, toMetric } from "../archive/snotel.js";
import { summarise, pickPrimary, againstHistory } from "./season.js";
import { collectBcDepth } from "./bc.js";

const API = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1";
const ELEMENTS = ["SNWD", "WTEQ", "PREC", "TMAX", "TMIN"];
const FIELD = { SNWD: "depthCm", WTEQ: "sweMm", PREC: "precipMm", TMAX: "tmaxC", TMIN: "tminC" };
const MEDIAN_FIELD = { SNWD: "depthMedCm", WTEQ: "sweMedMm" };
const CHUNK = 20;
const MIN_RESORTS = 20;

/* Secondary phases that ran out of time, or whose data was not read fresh (names; "onthesnow-carried" = some resort report was carried
   forward, dropped or missing, whatever the cause). Written to the step output after the file is saved; season.yml raises an issue. */
const degraded = [];
const degradedDetail = [];   // one sentence per entry above that has more to say, quoted by the issue
const dl = deadline();   // ONE shared deadline for the whole build (phase.js)

const outDir = process.argv[2] ?? "public";
const root = new URL("../../", import.meta.url).pathname;

/** The water year the date falls in starts Oct 1. */
export function waterYearStart(d = new Date()) {
  const y = d.getUTCMonth() >= 9 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${y}-10-01`;
}

/** AWDB JSON for one chunk → Map(stationTriplet → Map(date → day)). */
export function parseDaily(json, into = new Map(), stats = { medians: 0, sample: null }) {
  for (const st of json ?? []) {
    const days = into.get(st.stationTriplet) ?? new Map();
    into.set(st.stationTriplet, days);
    for (const el of st.data ?? []) {
      const code = el.stationElement?.elementCode;
      if (!FIELD[code]) continue;
      const unit = el.stationElement?.storedUnitCode ?? el.stationElement?.unitCode
        ?? (code === "TMAX" || code === "TMIN" ? "degF" : "in");
      const elementForUnits = code === "TMAX" || code === "TMIN" ? "TMAX" : code;
      for (const v of el.values ?? []) {
        const date = String(v.date ?? "").slice(0, 10);
        if (!date) continue;
        if (!stats.sample) stats.sample = { code, keys: Object.keys(v) };
        const day = days.get(date) ?? { date };
        const m = toMetric(elementForUnits, v.value, unit);
        if (m) day[FIELD[code]] = m.value;
        const medRaw = v.median ?? v.centralTendency?.median ?? null;
        if (MEDIAN_FIELD[code] && medRaw != null) {
          const mm = toMetric(elementForUnits, medRaw, unit);
          if (mm) { day[MEDIAN_FIELD[code]] = mm.value; stats.medians++; }
        }
        days.set(date, day);
      }
    }
  }
  return into;
}

/** The resort report, summarised: last 7 days of reported snow (null when
 *  under four of the seven days were reported), base and summit depth. */
export function reportedSummary(rows, asOf) {
  const daily = new Map();
  for (const r of rows) {
    if (r.variable !== "reported_daily_snow") continue;
    daily.set(dayOf(r), r.value);
  }
  const end = asOf ?? [...daily.keys()].sort().pop();
  const days = [...daily.entries()].filter(([d]) => !end || d <= end).sort(([a], [b]) => a.localeCompare(b)).slice(-7);
  const val = (v) => rows.find((r) => r.variable === v)?.value ?? null;
  return {
    issued: rows.find((r) => r.issued_at)?.issued_at ?? null,
    last7Cm: days.length >= 4 ? Math.round(days.reduce((s, [, v]) => s + v, 0)) : null,
    baseCm: val("reported_base_depth"),
    summitCm: val("reported_summit_depth"),
    days,
  };
}
/* The resort-local date a reported day belongs to. valid_start is that
   day's local midnight expressed in UTC, so noon after it is safely inside
   the same local day wherever the resort is. */
const dayOf = (r) => new Date(Date.parse(r.valid_start) + 12 * 3600e3).toISOString().slice(0, 10);

/** Ours against the resorts', over resorts where either saw real snow:
 *  median ratio and the share where we read high or low by more than half. */
export function compareNewSnow(pairs) {
  const real = pairs.filter((p) => p.ours >= 5 || p.theirs >= 5);
  if (!real.length) return { n: 0 };
  const ratios = real.filter((p) => p.theirs > 0).map((p) => p.ours / p.theirs).sort((a, b) => a - b);
  const med = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;
  return {
    n: real.length,
    medianRatio: med == null ? null : Number(med.toFixed(2)),
    highByHalf: real.filter((p) => p.ours > 1.5 * p.theirs).length,
    lowByHalf: real.filter((p) => p.ours < 0.5 * p.theirs).length,
    sumOurs: real.reduce((s, p) => s + p.ours, 0),
    sumTheirs: real.reduce((s, p) => s + p.theirs, 0),
  };
}

/** Avalanche danger for every US and Canadian resort with coordinates.
 *  Secondary like the resort reports: failures warn loudly, the file still
 *  ships, and a resort with no forecast simply has no entry. */
export async function collectAvalanche(resorts, today, opts = {}) {   // opts: tests only
  const problems = opts.degraded ?? degraded, details = opts.degradedDetail ?? degradedDetail;
  let prev = {}, prevKept = {};
  try { const old = JSON.parse(await readFile(`${opts.dir ?? outDir}/season.json`, "utf8")); prev = old.avalanche ?? {}; prevKept = old.avalancheHistoryKept ?? {}; } catch { /* first run */ }
  const out = {};
  const noZone = {};   // checked against the source and in no forecast area: the app says so
  const north = resorts.filter((r) => coordsOf(r) && !r.country);
  const bud = opts.bud ?? phase("avalanche", PHASE_BUDGETS_MS.avalanche, { deadline: dl });   // hard time budget; see phase.js
  const skippedIds = [];   // skipped for time
  const noEntryIds = [];   // no entry today for any reason that is not "no zone here" (time, or the whole map layer failed)

  // US: zones from the avalanche.org map layer, then each zone's product.
  let layer = null, layerError = null;
  try {
    const res = await bud.get(`https://api.avalanche.org/v2/public/products/map-layer`);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const parsed = JSON.parse(res.text);
    if (!parsed?.features?.length) throw new Error("no zones in the reply");   // an empty layer must not read as "every resort is outside"
    layer = parsed;
  } catch (e) { layerError = e.message; console.log(`::warning::avalanche.org map layer: ${e.message}`); }
  const expected = JSON.parse(await readFile(`${root}src/data/avalanche-no-zone.json`, "utf8")).ids;
  const us = north.filter((x) => x.region !== "Canada");
  /* A layer that lost a zone some resort was in before is not believed about ANY resort being outside. */
  const lost = layer ? us.filter((r) => (prev[r.id]?.source === "avalanche.org" || prevKept[r.id]) && !expected.includes(r.id) && !zoneFor(coordsOf(r), layer)).map((r) => r.id) : [];
  const products = new Map();
  let logged = false;
  for (const r of us) {
    if (bud.expired()) { skippedIds.push(r.id); noEntryIds.push(r.id); continue; }
    const z = layer ? zoneFor(coordsOf(r), layer) : null;
    if (!z) {
      if (!layer || lost.length) { noEntryIds.push(r.id); continue; }   // unknown, not "outside": history kept
      noZone[r.id] = { source: "avalanche.org" };
      const n = nearestZone(coordsOf(r), layer);
      console.log(`avalanche.org: ${r.id} (${coordsOf(r).join(", ")}) is in no forecast zone; nearest outline ${n ? `${n.km.toFixed(1)} km (${n.centerId} ${n.zone})` : "unknown"}`);
      continue;
    }
    const key = `${z.centerId}/${z.zoneId}`;
    if (!products.has(key)) {
      let parsed = null;
      try {
        const res = await bud.get(`https://api.avalanche.org/v2/public/product?type=forecast&center_id=${encodeURIComponent(z.centerId)}&zone_id=${encodeURIComponent(z.zoneId)}`);
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const json = JSON.parse(res.text);
        if (!logged) { console.log(`avalanche.org product keys: ${Object.keys(json ?? {}).join(",")}; danger[0]: ${JSON.stringify(json?.danger?.[0] ?? null)}`); logged = true; }
        parsed = parseAvorgProduct(json);
      } catch (e) { console.log(`::warning::avalanche.org ${key}: ${e.message}`); }
      products.set(key, parsed);
      await bud.sleep(500);
    }
    let p = products.get(key);
    /* Utah: avalanche.org carries no elevation bands for UAC; its own feed
       does (avalanche.js parseUacForecast). Once per zone; a failure warns
       and leaves the overall level, never a guess. */
    if (!p?.bands && /Utah Avalanche Center/i.test(z.center ?? "") && uacSlug(z.link)) {
      const ukey = `uac/${uacSlug(z.link)}`;
      if (!products.has(ukey)) {
        let u = null;
        try {
          const res = await bud.get(`https://utahavalanchecenter.org/forecast/${uacSlug(z.link)}/json`);
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          u = parseUacForecast(JSON.parse(res.text));
          if (!u) console.log(`::warning::UAC ${ukey}: no 24-value overall_danger_rose in the feed`);
        } catch (e) { console.log(`::warning::UAC ${ukey}: ${e.message}`); }
        products.set(ukey, u);
        await bud.sleep(500);
      }
      const u = products.get(ukey);
      if (u) p = { ...(p ?? {}), bands: u.bands, issued: p?.issued ?? u.issued };
    }
    const bands = p?.bands ?? null;
    const max = maxBand(bands) ?? z.mapLevel;
    out[r.id] = {
      source: "avalanche.org", center: z.center, zone: z.zone, link: z.link, offSeason: z.offSeason,
      issued: p?.issued ?? null, bands, max, problems: p?.problems ?? [], persistent: !!p?.persistent,
      history: withHistory(prev[r.id] ?? { history: prevKept[r.id] }, today, max),
    };
  }

  // Canada: the point endpoint.
  for (const r of north.filter((x) => x.region === "Canada")) {
    if (bud.expired()) { skippedIds.push(r.id); noEntryIds.push(r.id); continue; }
    const [lat, lon] = coordsOf(r);
    try {
      const res = await bud.get(`https://avcan-services-api.prod.avalanche.ca/forecasts/en/products/point?lat=${lat}&long=${lon}`);
      if (res.status === 404) { noZone[r.id] = { source: "avalanche.ca" }; continue; }   // outside every forecast area
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const p = parseAvcanProduct(JSON.parse(res.text));
      const max = maxBand(p.bands);
      out[r.id] = { source: "avalanche.ca", ...p, offSeason: max == null, max, history: withHistory(prev[r.id] ?? { history: prevKept[r.id] }, today, max) };
    } catch (e) { console.log(`::warning::avalanche.ca ${r.id}: ${e.message}`); noEntryIds.push(r.id); }
    await bud.sleep(500);
  }
  /* A resort skipped for time must not lose its 14-day danger history: it is kept under avalancheHistoryKept (no stub entry,
     so the app never shows a made-up "no rating"); the next run that reaches the resort picks it up again. */
  const kept = keptHistory({ prev, prevKept, out, skippedIds: noEntryIds });
  if (skippedIds.length || bud.timedOut) {
    problems.push("avalanche");
    console.log(`::error title=Season avalanche phase out of time::avalanche used its ${Math.round(bud.totalMs / 1000)} s budget; ${skippedIds.length} resort(s) have no avalanche entry today, history kept for ${Object.keys(kept).length} (the file still ships)`);
  }
  if (!layer || lost.length) {
    const text = !layer
      ? `The avalanche.org map layer could not be read (${layerError}), so no US resort has an avalanche rating in this file; 14-day history is kept.`
      : `The avalanche.org map layer looks partial: ${lost.join(", ")} had a zone before and is in none now. Resorts in no zone have no rating in this file and no "no zone" claim is made; history is kept. If a zone was really withdrawn, add the resort to src/data/avalanche-no-zone.json.`;
    if (!problems.includes("avalanche")) problems.push("avalanche");
    details.push(text);
    console.log(`::error title=Season avalanche map layer::${text}`);
  }
  /* A resort in no zone is only quiet if a person has put it on the expected list. */
  const unexpected = Object.keys(noZone).filter((id) => !expected.includes(id));
  if (unexpected.length) {
    problems.push("avalanche-no-zone");
    const text = `No avalanche forecast zone for ${unexpected.join(", ")}, not on the expected list (src/data/avalanche-no-zone.json); check the coordinates against the center's map.`;
    details.push(text);
    console.log(`::error title=Season avalanche zone missing::${text}`);
  }
  const rated = Object.values(out).filter((x) => x.max != null).length;
  console.log(`avalanche: ${Object.keys(out).length} resorts in a forecast zone, ${rated} with a current rating`);
  return { out, kept, noZone };
}

/** NOAA CPC 6–10 and 8–14 day outlooks at each US resort's point
 *  (mapservices.weather.noaa.gov, ArcGIS, public). Each layer answers with
 *  the polygon the point falls in: a category (Above / Below / Near normal,
 *  or EC = equal chances) and the probability of that category. The service
 *  has no week 3–4 layer. Secondary: failures warn, the file ships. */
const CPC = "https://mapservices.weather.noaa.gov/vector/rest/services/outlooks";
export function parseCpcAttrs(a) {
  if (!a) return null;
  const k = (re) => Object.keys(a).find((x) => re.test(x));
  const cat = a[k(/^cat/i)] ?? null;
  const prob = Number(a[k(/^prob/i)]);
  const norm = String(cat ?? "").toLowerCase();
  const category = /^a/.test(norm) ? "above" : /^b/.test(norm) ? "below" : /^n/.test(norm) ? "near" : /^ec|equal/.test(norm) ? "equal" : null;
  const day = (ms) => (Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString().slice(0, 10) : null);
  return category ? { category, prob: Number.isFinite(prob) ? prob : null, start: day(a.start_date), end: day(a.end_date) } : null;
}
async function collectOutlook(resorts) {
  const out = {};
  let logged = false, ok = 0, tried = 0, skipped = 0;
  const bud = phase("cpc", PHASE_BUDGETS_MS.cpc, { deadline: dl });   // hard time budget; see phase.js
  for (const r of resorts.filter((x) => coordsOf(x) && !x.country && x.region !== "Canada")) {
    const [lat, lon] = coordsOf(r);
    const one = {};
    for (const [key, svc] of [["d6_10", "cpc_6_10_day_outlk"], ["d8_14", "cpc_8_14_day_outlk"]]) {
      for (const [layer, what] of [[0, "temp"], [1, "precip"]]) {
        if (bud.expired()) { skipped++; continue; }
        tried++;
        try {
          const q = new URLSearchParams({ geometry: `${lon},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
            spatialRel: "esriSpatialRelIntersects", outFields: "*", returnGeometry: "false", f: "json" });
          const res = await bud.get(`${CPC}/${svc}/MapServer/${layer}/query?${q}`);
          if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
          const json = JSON.parse(res.text);
          const attrs = json?.features?.[0]?.attributes ?? null;
          if (!logged && attrs) { console.log(`CPC attributes: ${JSON.stringify(attrs)}`); logged = true; }
          (one[key] ??= {})[what] = parseCpcAttrs(attrs);
          ok++;
        } catch (e) { console.log(`::warning::CPC ${svc}/${layer} ${r.id}: ${e.message}`); }
      }
    }
    out[r.id] = one;
  }
  console.log(`CPC outlooks: ${ok}/${tried} point queries answered`);
  if (skipped || bud.timedOut) {
    degraded.push("cpc");
    console.log(`::error title=Season outlook phase out of time::CPC used its ${Math.round(bud.totalMs / 1000)} s budget; ${skipped} point queries were not made (the file still ships)`);
  }
  return out;
}

/** ENSO status from CPC's monthly discussion: the alert line and synopsis. */
export function parseEnso(html) {
  const ent = { nbsp: " ", ntilde: "ñ", Ntilde: "Ñ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", ndash: "–", mdash: "—" };
  const text = String(html ?? "").replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&([a-zA-Z]+);/g, (m, n) => ent[n] ?? m)
    .replace(/\s+/g, " ");
  const status = /ENSO Alert System Status:\s*([^.]+?)(?:\s{2,}|Synopsis|$)/i.exec(text)?.[1]?.trim() ?? null;
  const synopsis = /Synopsis:\s*([^.]+\.)/i.exec(text)?.[1]?.trim() ?? null;
  return status || synopsis ? { status, synopsis } : null;
}
async function collectEnso() {
  const bud = phase("enso", PHASE_BUDGETS_MS.enso, { deadline: dl });   // hard time budget; see phase.js
  try {
    const res = await bud.get("https://www.cpc.ncep.noaa.gov/products/analysis_monitoring/enso_advisory/ensodisc.shtml");
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const e = parseEnso(res.text);
    console.log(`ENSO: ${JSON.stringify(e)}`);
    if (!e) console.log("::warning::ENSO discussion: no status line found — the page shape may have moved");
    return e;
  } catch (e) {
    console.log(`::warning::ENSO: ${e.message}`);
    if (bud.timedOut) { degraded.push("enso"); console.log(`::error title=Season ENSO phase out of time::ENSO used its ${Math.round(bud.totalMs / 1000)} s budget (the file still ships without it)`); }
    return null;
  }
}

const awdbRun = { budget: null, written: false };   // the AWDB attempt summary is written once, on success or on failure
function writeAwdbOnce() { if (awdbRun.budget && !awdbRun.written) { awdbRun.written = true; try { writeAwdbSummary(awdbRun.budget); } catch (e) { console.log(`::warning::could not write the AWDB step summary (${e.message})`); } } }

async function main() {
  const { resorts } = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8"));
  const slr = JSON.parse(await readFile(`${root}public/slr.json`, "utf8"));
  const now = new Date();
  const today = now.toISOString().slice(0, 10);

  /* The previous file, read once up front: the source of carried-forward resort reports (carry.js). Missing/unreadable = first run. */
  let prevDoc = null;
  try { prevDoc = JSON.parse(await readFile(`${outDir}/season.json`, "utf8")); } catch { console.log("no previous season.json to carry resort reports forward from"); }

  const budget = awdbRun.budget = awdbBudget({ totalMs: dl.capFor(PHASE_BUDGETS_MS.awdb) });   // ONE budget for the stations call and every data chunk
  const st = await awdbFetch(`${API}/stations?stationTriplets=*:*:SNTL`, { budget, label: "stations" });
  if (st.status !== 200) throw new Error(`AWDB stations HTTP ${st.status}`);
  const stations = JSON.parse(st.text);
  if (!Array.isArray(stations) || stations.length < 100) throw new Error(`AWDB stations list has ${stations?.length ?? 0} entries — expected hundreds`);

  const picks = pickStations(stations, resorts, now);
  const byId = new Map(picks.map((p) => [p.station.stationTriplet, p.station]));
  const ids = [...byId.keys()];
  if (!ids.length) throw new Error("no SNOTEL stations near any resort");

  /* Station history (scripts/season/normals.js, monthly). Optional: without
     it depth vs normal and the rank are simply absent. */
  let normals = null;
  try {
    normals = JSON.parse(gunzipSync(await readFile(`${root}scripts/season/normals.json.gz`)).toString("utf8"));
    console.log(`normals: ${Object.keys(normals.stations ?? {}).length} stations, built ${normals.generatedAt}`);
  } catch { console.log("::warning::no scripts/season/normals.json.gz yet — depth vs normal and rank left out"); }

  const series = new Map();
  const stats = { medians: 0, sample: null };
  const failures = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    try { budget.check(); } catch (e) { throw new Error(`${e.message}${failures.length ? `; failed so far: ${failures.join("; ")}` : ""}`); }
    const q = new URLSearchParams({
      stationTriplets: ids.slice(i, i + CHUNK).join(","), duration: "DAILY",
      elements: ELEMENTS.join(","), beginDate: waterYearStart(now), endDate: today,
      centralTendencyType: "MEDIAN",
    });
    const res = await awdbFetch(`${API}/data?${q}`, { budget, label: `chunk ${i / CHUNK}` });
    budget.record(res.status === 200);
    if (res.status !== 200) { failures.push(`chunk ${i / CHUNK}: HTTP ${res.status}`); continue; }
    parseDaily(JSON.parse(res.text), series, stats);
  }
  writeAwdbOnce();
  console.log(`AWDB value shape: ${JSON.stringify(stats.sample)}; medians read: ${stats.medians}`);
  if (failures.length) throw new Error(`AWDB data requests failed: ${failures.join("; ")}`);
  if (stats.medians === 0) throw new Error("AWDB returned no medians — centralTendencyType may have changed; refusing to ship % of normal without them");

  const out = {};
  for (const r of resorts) {
    const mine = picks.filter((p) => p.resort === r.id);
    if (!mine.length) continue;
    const cands = mine.map((p) => {
      const days = [...(series.get(p.station.stationTriplet)?.values() ?? [])].sort((a, b) => a.date.localeCompare(b.date));
      return {
        id: p.station.stationTriplet, name: p.station.name ?? null, km: p.km,
        elevationM: Number.isFinite(p.station.elevation) ? Math.round(p.station.elevation * 0.3048) : null,
        summary: (() => {
          const sm = summarise(days, { slr, today });
          return sm ? { ...sm, ...againstHistory(normals?.stations?.[p.station.stationTriplet], { date: sm.asOf, depthCm: sm.depthCm, sweMm: sm.sweMm }) } : sm;
        })(),
      };
    });
    const primary = pickPrimary(cands);
    if (!primary) { console.log(`  · ${r.id}: no station with a current reading`); continue; }
    out[r.id] = {
      station: { id: primary.id, name: primary.name, elevationM: primary.elevationM, km: primary.km },
      ...primary.summary,
      // Every nearby station's % of median, so the app can show agreement.
      neighbours: cands.filter((c) => c.summary).map((c) => ({ id: c.id, elevationM: c.elevationM, swePctMedian: c.summary.swePctMedian })),
    };
  }

  const { out: avalanche, kept: avalancheHistoryKept, noZone: avalancheNoZone } = await collectAvalanche(resorts, today);
  const outlook = await collectOutlook(resorts);
  const enso = await collectEnso();
  /* Observed depth at BC snow pillows (bc.js). Secondary: a failure keeps the previous copy and raises the season-failure issue. */
  let bc = { bcDepth: prevDoc?.bcDepth ?? {}, bcDepthFetchedAt: prevDoc?.bcDepthFetchedAt ?? null };
  try { bc = await collectBcDepth(resorts, prevDoc, { now, timeoutMs: Math.min(40_000, dl.remainingMs()) }); }
  catch (e) {
    degraded.push("bc-depth");
    degradedDetail.push(`BC snow-pillow depth was not read: ${e.message}.`);
    console.log(`::error title=Season BC depth failed::${e.message}`);
  }
  /* Resort reports, run LAST of the later phases (phase.js LATE_ORDER, 2026-12-21): the slow phase, and the only one with a fallback,
     gets whatever the quick ones left. (OnTheSnow /skireport, public pages the archive already
     reads twice a day): the resort's own daily snowfall for the last eight
     days and its base/summit depth. Two jobs: a check on our SNOTEL-based
     new-snow estimate, and the public depth source that is meant to replace
     Snow-Forecast's paid depths once it is as close (Brian, 2026-11-17).
     Secondary: a failure here is logged loudly but does not stop the file. */
  const check = [];
  let otsOk = 0, otsTried = 0, otsSkipped = 0;
  const otsBud = phase("onthesnow", PHASE_BUDGETS_MS.onthesnow, { deadline: dl });   // hard time budget; see phase.js
  /* Request log (2026-12-21, diagnostic only, scripts/archive/ots-timing.js): one line per attempt, a summary line, a step-summary table.
     Watches the requests below; never changes one (every call here is wrapped, a fault in it changes nothing). */
  let otsTimer = null;
  try { otsTimer = createOtsTimer({ label: "season build", log: (s) => console.log(s) }); } catch { /* diagnostic only */ }
  const otsHook = (id) => { try { return otsTimer?.hook(id, "skireport"); } catch { return undefined; } };
  for (const r of resorts) {
    if (!out[r.id] || !r.otsPath) continue;
    if (otsBud.expired()) { otsSkipped++; try { otsTimer?.skipped(r.id, "skireport"); } catch { /* diagnostic only */ } continue; }
    otsTried++;
    try {
      const res = await otsBud.get(`https://www.onthesnow.com/${r.otsPath}/skireport`, { onAttempt: otsHook(r.id) });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      let rows;
      try { rows = skireportToRows(res.text, { resort: r, fetchedAt: now.toISOString(), runId: "season" }); }
      catch (pe) { try { otsTimer?.parseFailed(r.id, "skireport"); } catch { /* diagnostic only */ } throw pe; }
      out[r.id].reported = reportedSummary(rows, out[r.id].asOf);
      otsOk++;
      const ours = out[r.id].new7Cm, theirs = out[r.id].reported.last7Cm;
      if (ours != null && theirs != null) check.push({ id: r.id, ours, theirs });
    } catch (e) {
      console.log(`::warning::onthesnow ${r.id}: ${e.message}`);
    }
    await otsBud.sleep(1500);
  }
  console.log(`onthesnow: ${otsOk}/${otsTried} resort reports read`);
  try { otsTimer?.summaryLine(); otsTimer?.writeStepSummary(); } catch { /* diagnostic only */ }
  /* A resort whose report was not read today (timeout, every page refused, a parse error: any cause) keeps the previous run's report,
     marked stale with its real timestamp (carry.js); older than 72 h it is dropped. Never zero. Loud: counts and the oldest age are
     logged AND the degraded output is set, so the deduped season-failure issue fires for carried, dropped or missing reports alike. */
  const cf = carryForwardReports(out, resorts, prevDoc, { nowMs: now.getTime() });
  const cd = describeCarry(out, resorts, cf, { nowMs: now.getTime() });
  if (cd.names.length) {
    degraded.push(...cd.names); degradedDetail.push(cd.text);
    console.log(`::warning title=Season resort reports not read fresh::${cd.text}`);
  }
  if (otsSkipped || otsBud.timedOut) {
    degraded.push("onthesnow");
    console.log(`::error title=Season resort-report phase out of time::onthesnow used its ${Math.round(otsBud.totalMs / 1000)} s budget; ${otsSkipped} resort(s) have no resort report today (the file still ships)`);
  }
  if (otsTried && otsOk < otsTried / 2) console.log(`::error::onthesnow: only ${otsOk}/${otsTried} reports read — the page shape may have moved`);
  const cmp = compareNewSnow(check);
  console.log(`new-snow check (ours = SNOTEL SWE gain x SLR, theirs = resort-reported, 7 days):`);
  for (const c of check) console.log(`  ${c.id.padEnd(18)} ours ${String(c.ours).padStart(4)} cm   reported ${String(c.theirs).padStart(4)} cm`);
  console.log(`  summary: ${JSON.stringify(cmp)}`);
  /* What past ENSO winters did per region (scripts/season/enso-history.js,
     monthly). Optional: without it the backdrop row says only NOAA's status. */
  let ensoHistory = null;
  try { ensoHistory = JSON.parse(await readFile(`${root}scripts/season/enso-history.json`, "utf8")); }
  catch { console.log("::warning::no scripts/season/enso-history.json yet — the El Niño row will carry NOAA's status only"); }

  const n = Object.keys(out).length;
  console.log(`season: ${n} resorts from ${ids.length} stations`);
  if (n < MIN_RESORTS) throw new Error(`only ${n} resorts summarised — expected at least ${MIN_RESORTS}`);

  const doc = {
    generatedAt: now.toISOString(),
    waterYearStart: waterYearStart(now),
    source: "NRCS SNOTEL (AWDB), daily; medians are AWDB's 1991–2020 central tendency (served for SWE and precipitation, not for snow depth — depthMedianCm stays null until another source supplies it)",
    notes: [
      "newNCm is estimated fresh snow: SWE gain × our SLR at the day's mean station temperature (public/slr.json). Unknown days are skipped; a window with under half its days known is null.",
      "sinceDump counts days since the last ≥15 cm day: warm = high > +2 °C; freezeThaw = high > 0 and low < −2 °C; rainOnSnow = ≥2.5 mm water at mean > +1 °C onto snow.",
      "The station is the highest of up to three SNOTEL sites within 30 km with a current reading.",
    ],
    newSnowCheck: cmp,
    avalanche,
    ...(Object.keys(avalancheNoZone).length ? { avalancheNoZone } : {}),
    ...(Object.keys(avalancheHistoryKept).length ? { avalancheHistoryKept } : {}),
    outlook,
    enso,
    ensoHistory,
    resorts: out,
    ...bc,
  };
  await writeFile(`${outDir}/season.json`, JSON.stringify(doc));
  console.log(`wrote ${outDir}/season.json`);
  if (writeDegraded(degraded, undefined, undefined, degradedDetail.join(" "))) console.log(`::warning::season.json shipped, but these parts are degraded (out of time, or not read fresh): ${degraded.join(", ")}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { writeAwdbOnce(); console.error(e); process.exit(1); });
}
