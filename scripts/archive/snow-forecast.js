/* ------------------------------------------------------------------ *
 * Snow-Forecast, every row of the 6-day table, at all three tiers.
 *
 * The app's own scraper (scripts/scrape.js) reads the mid tier and keeps
 * only what the screens need. The archive keeps everything the table
 * prints, per period, per tier, plus the raw page.
 *
 * Period times: Snow-Forecast labels periods AM / PM / night in the
 * resort's local time without stating the hours. Rows carry the label
 * verbatim and an ASSUMED window (AM 06–12, PM 12–18, night 18–06), so the
 * windows can be recomputed if the assumption proves wrong.
 * ------------------------------------------------------------------ */

import * as cheerio from "cheerio";
import { daySpans, parseNumber, parseSnow, parseWind, resolveDates } from "../parse.js";
import { fetchText, saveRaw, sleep, zonedToUtc, zonedWallEnd } from "./common.js";

export const PARSER_VERSION = "sf-archive-3"; // 3: night ends 06:00 wall clock across DST
const BASE = "https://www.snow-forecast.com/resorts";
const TIERS = ["top", "mid", "bot"];
const N_PERIODS = 18;
const DELAY_MS = 2000;
const MIN_OK_RATIO = 0.8;

const WINDOW = { am: [6, 6], pm: [12, 6], night: [18, 12] }; // [start hour, length]

/** data-row → how to read it. `unit` is what we store; `expect` must appear
 *  in the row's own label cell, so a switch to imperial fails loudly. */
const ROWS = {
  "snow": { variable: "snow", unit: "cm", expect: /cm/, read: parseSnow },
  "rain": { variable: "rain", unit: "mm", expect: /mm/, read: parseSnow },
  "temperature-max": { variable: "temp_max", unit: "C", expect: /°C/, read: parseNumber },
  "temperature-min": { variable: "temp_min", unit: "C", expect: /°C/, read: parseNumber },
  "temperature-chill": { variable: "wind_chill", unit: "C", expect: /°C/, read: parseNumber },
  "humidity": { variable: "humidity", unit: "%", expect: /%/, read: parseNumber },
  "freezing-level": { variable: "freezing_level", unit: "m", expect: /\bm\b/, read: parseNumber },
  "wind": { variable: "wind_speed", unit: "km/h", expect: /km\/h/, read: (t) => parseWind(t).speed },
};
const IMPERIAL = /°F|mph|\bin\b|\bft\b/;

const clean = (s) => s.replace(/\s+/g, " ").trim();

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The page's own issue time, "Issued: 11am 29 Oct 2026 (local time)" —
 *  the resort's local time — as UTC. Null when the page does not say, rather
 *  than a guess: lead time then falls back to fetched_at. (sf-archive-2) */
export function issuedAt(text, tz) {
  const m = String(text).replace(/\s+/g, " ").match(/Issued:?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s+(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})/i);
  if (!m || !tz) return null;
  const mon = MONTHS.indexOf(m[5].toLowerCase());
  if (mon < 0) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toLowerCase() === "pm") h += 12;
  const date = `${m[6]}-${String(mon + 1).padStart(2, "0")}-${String(m[4]).padStart(2, "0")}`;
  const t = Date.parse(zonedToUtc(date, h, tz)) + Number(m[2] ?? 0) * 60e3;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const slugKey = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/** Parse one page into archive rows. Pure: no network, so it can be run
 *  again over saved raw pages with a newer PARSER_VERSION. */
export function pageToRows(html, { resort, slug, tier, fetchedAt, runId }) {
  const $ = cheerio.load(html);
  const table = $("table.forecast-table__table").first();
  if (!table.length) throw new Error("forecast table not found (.forecast-table__table)");
  const row = (name) => {
    const r = table.find(`[data-row="${name}"]`).first();
    return r.length ? r : null;
  };

  const daysRow = row("days");
  const timeRow = row("time");
  if (!daysRow || !timeRow) throw new Error("missing days or time row");

  const dayCells = daysRow.find("td, th").toArray();
  const elevs = (clean($(dayCells[0]).text()).match(/(\d+)\s*m/g) || []).map(parseNumber);
  const elevation = { top: elevs[0], mid: elevs[1], bot: elevs[2] }[tier] ?? null;
  const headerCells = dayCells.slice(1, 7);
  const dates = resolveDates(headerCells.map((c) => clean($(c).text())), new Date(fetchedAt));

  const tdText = (r) => r.find("td").toArray().slice(-N_PERIODS).map((c) => clean($(c).text()));
  const times = tdText(timeRow).map((t) => t.toLowerCase());
  const spans = daySpans(headerCells, times.length);

  // One entry per period: its local date, label and UTC window.
  const periods = [];
  spans.forEach((n, d) => {
    for (let i = 0; i < n; i++) periods.push({ date: dates[d], label: times[periods.length] });
  });
  for (const p of periods) {
    const w = WINDOW[p.label];
    if (!p.date || !w) { p.start = p.end = null; continue; }
    p.start = zonedToUtc(p.date, w[0], resort.tz);
    p.end = zonedWallEnd(p.date, w[0], w[1], resort.tz);
  }

  const base = {
    source: "snow-forecast", kind: "forecast", resort_id: resort.id, tier,
    elevation_m: elevation, station_id: slug, issued_at: issuedAt($.root().text(), resort.tz),
    fetched_at: fetchedAt, run_id: runId,
    parser_version: PARSER_VERSION,
  };
  const rows = [];
  const at = (p) => ({ valid_start: p.start, valid_end: p.end, period_label: p.label });

  for (const [name, spec] of Object.entries(ROWS)) {
    const r = row(name);
    if (!r) continue;
    const label = clean(r.find("th").first().text());
    if (IMPERIAL.test(label)) throw new Error(`row ${name} is in imperial units ("${label}")`);
    if (label && !spec.expect.test(label)) throw new Error(`row ${name} has unexpected unit label "${label}"`);
    tdText(r).forEach((t, i) => {
      const p = periods[i];
      if (!p?.start) return;
      rows.push({ ...base, ...at(p), variable: spec.variable, value: spec.read(t), unit: spec.unit });
    });
  }

  const wind = row("wind");
  if (wind) tdText(wind).forEach((t, i) => {
    const p = periods[i];
    const dir = parseWind(t).dir;
    if (p?.start && dir) rows.push({ ...base, ...at(p), variable: "wind_dir", value_text: dir });
  });

  const phrases = row("phrases");
  if (phrases) tdText(phrases).forEach((t, i) => {
    const p = periods[i];
    if (p?.start && t) rows.push({ ...base, ...at(p), variable: "phrase", value_text: t });
  });

  // The prose forecast covers the whole table.
  const first = periods.find((p) => p.start), last = [...periods].reverse().find((p) => p.end);
  const summary = row("summary");
  if (summary && first && last) {
    const cells = summary.find("td, th").toArray().map((c) => clean($(c).text())).filter(Boolean);
    [["summary_next3", cells[0]], ["summary_days4_6", cells[1]]].forEach(([variable, t]) => {
      if (t) rows.push({ ...base, valid_start: first.start, valid_end: last.end, variable, value_text: t });
    });
  }

  // Resort-reported depths and powder-day counts are per resort, not per
  // tier, so they are read once, from the mid page. Kept verbatim as text.
  if (tier === "mid") {
    const side = (selector, prefix) => $(`${selector} tr`).each((_, tr) => {
      let [label, value] = $(tr).find("td, th").toArray().map((x) => clean($(x).text()));
      // The powder-days table puts the count first; the depths table, the label.
      if (/^[\d.]+$/.test(label ?? "") && !/^[\d.]+$/.test(value ?? "")) [label, value] = [value, label];
      if (!label || value == null || /snow alerts/i.test(label)) return;
      // As of the fetch: the page states these as current, with no time of its own.
      const asOf = { kind: "observation", tier: null, elevation_m: null, valid_start: fetchedAt, valid_end: fetchedAt };
      rows.push({ ...base, ...asOf, variable: `${prefix}${slugKey(label)}`, value_text: value });
      /* The depths as numbers too, for comparing against OnTheSnow and
         SNOTEL. Only a figure with its unit counts: "—" stays text-only,
         because "nothing reported" is not the same as "0 cm fell". */
      const key = { top_snow_depth: "reported_top_depth", bottom_snow_depth: "reported_bottom_depth",
        fresh_snowfall_depth: "reported_new_snow" }[slugKey(label)];
      const num = value.match(/^(\d+(?:\.\d+)?)\s*cm$/);
      if (prefix === "reported_" && key && num) {
        rows.push({ ...base, ...asOf, variable: key, value: parseFloat(num[1]), unit: "cm" });
      }
    });
    side("table.snow-depths-table__table", "reported_");
    side("table.snow-history-table__table", "history_");
  }

  return { rows, elevation };
}

/* Consecutive access-denied (401/403) answers after which this source stops for the run. A 403 is the site
   refusing this runner's address: the other pages get the same answer, so asking for ~350 more only hammers the
   host and holds the run for 12+ minutes. The run says so (status "refused" in the manifest, a red annotation)
   and the other sources are still collected and uploaded. The workflow then tries again on a fresh runner. */
export const BLOCK_ABORT_AFTER = 5;
const DENIED = new Set([401, 403]);

export async function collect({ resorts, sink, rawDir, fetchedAt, runId, log, io = {}, signal }) {
  const get = io.fetchText || fetchText;
  const nap = io.sleep || sleep;
  let ok = 0, tried = 0, consecutiveDenied = 0, total = 0;
  const failures = [];
  const httpStatuses = {};
  const elevations = {}; // resort id → mid elevation, for the ensembles
  let refusedMsg = null, stoppedMsg = null;
  for (const resort of resorts) total += resort.slugs.length * TIERS.length;

  outer: for (const resort of resorts) {
    for (const slug of resort.slugs) {
      for (const tier of TIERS) {
        /* The collect deadline (deadline.js) was reached: stop here, say so, and keep every page already read. Not counted
           as tried; the run's manifest says how many pages were never attempted. */
        if (signal?.aborted) {
          stoppedMsg = `stopped at the collect deadline after ${tried} of ${total} pages; ${total - tried} not attempted`;
          log(`  ✗ snow-forecast — ${stoppedMsg}`);
          break outer;
        }
        tried++;
        const url = `${BASE}/${slug}/6day/${tier}`;
        try {
          let res;
          try { res = await get(url, { delayMs: DELAY_MS }); }
          catch (e) { httpStatuses.network = (httpStatuses.network ?? 0) + 1; consecutiveDenied = 0; throw e; }
          const { status, text } = res;
          httpStatuses[status] = (httpStatuses[status] ?? 0) + 1;
          consecutiveDenied = DENIED.has(status) ? consecutiveDenied + 1 : 0;
          if (status === 404) throw new Error(`404 — slug "${slug}" is wrong or was renamed`);
          if (status !== 200) throw new Error(`HTTP ${status}`);
          await saveRaw(`${rawDir}/${slug}-${tier}.html.gz`, text);
          const { rows, elevation } = pageToRows(text, { resort, slug, tier, fetchedAt, runId });
          if (!rows.length) throw new Error("page parsed to zero rows");
          rows.forEach((r) => sink.write(r));
          if (tier === "mid" && elevation && !elevations[resort.id]) elevations[resort.id] = elevation;
          ok++;
        } catch (e) {
          failures.push(`${slug}/${tier}: ${e.message}`);
          log(`  ✗ snow-forecast ${slug}/${tier} — ${e.message}`);
        }
        if (consecutiveDenied >= BLOCK_ABORT_AFTER) {
          refusedMsg = `${consecutiveDenied} consecutive access-denied (HTTP 401/403) answers: this runner's address is being refused. Stopped after ${tried} of ${total} pages.`;
          log(`  ✗ snow-forecast — ${refusedMsg}`);
          break outer;
        }
        await nap(DELAY_MS);
      }
    }
  }
  log(`snow-forecast: ${ok}/${tried} pages${tried < total ? ` (${total - tried} not attempted)` : ""}`);
  const status = refusedMsg ? "refused" : (failures.length || stoppedMsg) ? (ok ? "partial" : "failed") : "ok";
  /* A first-class record of the attempt, so a missing snapshot is a stated gap in runs/<id>.json and never a silent
     one. Rows are not written for it: the archive schema and every reader of it stay as they were. */
  const attempt = { status, httpStatuses, pagesOk: ok, pagesTried: tried, pagesTotal: total, ...(refusedMsg ? { refused: refusedMsg } : {}), ...(stoppedMsg ? { stopped: stoppedMsg } : {}) };
  return {
    ok: !refusedMsg && !stoppedMsg && tried > 0 && ok / tried >= MIN_OK_RATIO,
    pages: ok, tried, total, attempt,
    failureCount: failures.length, failures: failures.slice(0, 30), elevations,
  };
}
