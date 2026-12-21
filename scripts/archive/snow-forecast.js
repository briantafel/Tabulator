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
import { RELAY_CONFIG_ERRORS } from "./sf-route.js";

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
const MAX_REFUSALS_LISTED = 30;
/* collectRouted: relay errors (the relay itself failing, not Snow-Forecast) in a row after which the relay is set aside. */
export const RELAY_BROKEN_AFTER = 3;

/* route (2026-12-21, relay trial; sf-route.js): { mode: "direct" | "relay" | "trial", order }. Missing or "direct" runs the
   loop below, request for request as before (test/sf-route-collect.test.js proves it); the others run collectRouted. */
export async function collect({ resorts, sink, rawDir, fetchedAt, runId, log, io = {}, signal, route }) {
  if (route && route.mode !== "direct") return collectRouted({ resorts, sink, rawDir, fetchedAt, runId, log, io, signal, route });
  const get = io.fetchText || fetchText;
  const nap = io.sleep || sleep;
  let ok = 0, tried = 0, consecutiveDenied = 0, total = 0;
  const failures = [];
  const httpStatuses = {};
  const elevations = {}; // resort id → mid elevation, for the ensembles
  let refusedMsg = null, stoppedMsg = null;
  let firstPageStatus = null;   // the route record (2026-12-21): read from the answers, no request added or changed
  const refusals = [];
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
          catch (e) { httpStatuses.network = (httpStatuses.network ?? 0) + 1; consecutiveDenied = 0; if (tried === 1) firstPageStatus = "network"; throw e; }
          const { status, text } = res;
          httpStatuses[status] = (httpStatuses[status] ?? 0) + 1;
          if (tried === 1) firstPageStatus = status;
          if (DENIED.has(status) && refusals.length < MAX_REFUSALS_LISTED) refusals.push({ route: "direct", status, page: tried });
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
  const attempt = { status, httpStatuses, pagesOk: ok, pagesTried: tried, pagesTotal: total, ...(refusedMsg ? { refused: refusedMsg } : {}), ...(stoppedMsg ? { stopped: stoppedMsg } : {}),
    route: { mode: "direct", order: ["direct"], used: ok ? ["direct"] : [], firstPage: { direct: firstPageStatus }, refusals } };
  return {
    ok: !refusedMsg && !stoppedMsg && tried > 0 && ok / tried >= MIN_OK_RATIO,
    pages: ok, tried, total, attempt,
    failureCount: failures.length, failures: failures.slice(0, 30), elevations,
  };
}

/* ------------------------------------------------------------------ *
 * The relay trial (2026-12-21; sf-route.js, workers/sf-relay). Two routes, "relay" and "direct", one attempt.
 *
 * Refusals are all or nothing (claude/plan-snowforecast-relay-trial-2026-12-21.md: in 30 refused runs, page 1 and every
 * page after it were 403), so:
 *   - a route that is denied before it has served a single page, while the other route is still usable, is set aside
 *     at once (1 denial, not 5), and that page is asked again on the other route;
 *   - a route that had been working is set aside after BLOCK_ABORT_AFTER consecutive denials (a mid-run block), and
 *     the denied pages of that streak are asked again on the other route;
 *   - the last usable route keeps today's rule: BLOCK_ABORT_AFTER consecutive denials stop the source, status
 *     "refused", and the workflow's retry runs later as today.
 *   - the relay failing (bad token, unreachable, a Cloudflare error) is NOT a refusal: it is counted as "relay-error"
 *     and that page is asked direct at once (paced), so no page is lost to a relay fault. A config error (401 from
 *     the relay, not configured) sets the relay aside at once, RELAY_BROKEN_AFTER transient ones in a row do too:
 *     that is attempt.route.relayProblem, and collect.js prints ::error and ends the run red (the paid snapshot,
 *     taken direct, is kept; the workflow retry does not run because the paid source itself is ok).
 * "trial" also asks the first page on BOTH routes (order from route.order), one DELAY_MS apart, and records both
 * statuses: the paired measurement. The body kept is the relay's when it answered 200, else the direct one.
 * Pacing is unchanged: one request, then DELAY_MS, then the next, whichever route.
 * ------------------------------------------------------------------ */
const ROUTES = ["relay", "direct"];

async function collectRouted({ resorts, sink, rawDir, fetchedAt, runId, log, io, signal, route }) {
  const getters = { direct: io.fetchText || fetchText, relay: io.relayFetch };
  const nap = io.sleep || sleep;
  if (typeof getters.relay !== "function") throw new Error("relay route chosen but no relay fetcher was given (collect.js wiring)");
  const pages = [];
  for (const resort of resorts) for (const slug of resort.slugs) for (const tier of TIERS) pages.push({ resort, slug, tier, url: `${BASE}/${slug}/6day/${tier}`, n: pages.length + 1 });
  const total = pages.length;
  const R = Object.fromEntries(ROUTES.map((r) => [r, { requests: 0, ok: 0, httpStatuses: {}, consecutiveDenied: 0, relayErrorsInRow: 0, streak: [], setAside: null, colos: [], upstreamServers: [] }]));
  const firstPage = {};
  const refusals = [];
  const failures = new Map();   // page n → message (a page asked again on the other route loses its old failure)
  const tried = new Set();
  const elevations = {};
  let ok = 0, refusedMsg = null, stoppedMsg = null, firstDone = false, requests = 0, relayProblem = null;
  const usable = (r) => !R[r].setAside;
  let active = usable("relay") ? "relay" : "direct";
  const queue = [...pages];

  const bump = (r, key) => { R[r].httpStatuses[key] = (R[r].httpStatuses[key] ?? 0) + 1; };
  const note = (r, relay) => {
    if (!relay) return;
    if (relay.colo && !R[r].colos.includes(relay.colo) && R[r].colos.length < 5) R[r].colos.push(relay.colo);
    if (relay.upstreamServer && !R[r].upstreamServers.includes(relay.upstreamServer) && R[r].upstreamServers.length < 3) R[r].upstreamServers.push(relay.upstreamServer);
  };

  /* One request on one route → { kind: ok | denied | relay-error | failed, status, text, message } */
  async function ask(r, page) {
    R[r].requests++; requests++;
    let res;
    try { res = await getters[r](page.url, { delayMs: DELAY_MS }); }
    catch (e) {
      note(r, e.relay);
      if (e.upstreamStatus) { bump(r, e.upstreamStatus); return { kind: "failed", status: e.upstreamStatus, message: `HTTP ${e.upstreamStatus}` }; }
      if (r === "relay" && e.relayError) { bump(r, "relay-error"); return { kind: "relay-error", status: `relay-error:${e.relayError}`, code: e.relayError, message: `relay error (${e.relayError})` }; }
      bump(r, "network"); return { kind: "failed", status: "network", message: e.message };
    }
    note(r, res.relay);
    bump(r, res.status);
    if (DENIED.has(res.status)) {
      if (refusals.length < MAX_REFUSALS_LISTED) refusals.push({ route: r, status: res.status, page: page.n, ...(res.relay?.upstreamServer ? { server: res.relay.upstreamServer } : {}) });
      return { kind: "denied", status: res.status, message: `HTTP ${res.status}` };
    }
    if (res.status === 404) return { kind: "failed", status: 404, message: `404 — slug "${page.slug}" is wrong or was renamed` };
    if (res.status !== 200) return { kind: "failed", status: res.status, message: `HTTP ${res.status}` };
    return { kind: "ok", status: 200, text: res.text };
  }

  function setAside(r, why) {
    R[r].setAside = why;
    // The pages this route was just denied (or failed on) are asked again on the other route, in their order.
    const again = R[r].streak.filter((p) => !queue.includes(p));
    for (const p of again) failures.delete(p.n);
    queue.unshift(...again);
    R[r].streak = [];
    log(`  ✗ snow-forecast route ${r} set aside — ${why}${again.length ? `; ${again.length} page(s) asked again on the other route` : ""}`);
  }

  /* After one answer on route r for page: update the counters and decide whether r is set aside. */
  function judge(r, page, a) {
    const other = ROUTES.find((x) => x !== r);
    if (a.kind === "denied") {
      R[r].consecutiveDenied++; R[r].relayErrorsInRow = 0; R[r].streak.push(page);
      const neverServed = R[r].ok === 0;
      if (usable(other) && (neverServed || R[r].consecutiveDenied >= BLOCK_ABORT_AFTER)) setAside(r, neverServed ? `refused (HTTP ${a.status}) before serving any page` : `${R[r].consecutiveDenied} consecutive access-denied answers`);
      else if (R[r].consecutiveDenied >= BLOCK_ABORT_AFTER) R[r].setAside = `${R[r].consecutiveDenied} consecutive access-denied answers`;
    } else if (a.kind === "relay-error") {
      /* The relay failing is not the site answering: the page is asked direct at once by the caller (never left in a
         streak), and a relay set aside for its OWN failure is a relay problem: loud, run ends red (collect.js). */
      R[r].relayErrorsInRow++; R[r].consecutiveDenied = 0; R[r].streak = [];
      if (RELAY_CONFIG_ERRORS.has(a.code) || R[r].relayErrorsInRow >= RELAY_BROKEN_AFTER) {
        const why = RELAY_CONFIG_ERRORS.has(a.code) ? `relay misconfigured (${a.code})` : `${R[r].relayErrorsInRow} relay errors in a row (last: ${a.code})`;
        relayProblem = why;
        if (usable(other)) setAside(r, why); else R[r].setAside = why;
      }
    } else {
      R[r].consecutiveDenied = 0; R[r].relayErrorsInRow = 0; R[r].streak = [];
    }
  }

  async function keep(page, text) {
    await saveRaw(`${rawDir}/${page.slug}-${page.tier}.html.gz`, text);
    const { rows, elevation } = pageToRows(text, { resort: page.resort, slug: page.slug, tier: page.tier, fetchedAt, runId });
    if (!rows.length) throw new Error("page parsed to zero rows");
    rows.forEach((row) => sink.write(row));
    if (page.tier === "mid" && elevation && !elevations[page.resort.id]) elevations[page.resort.id] = elevation;
  }

  while (queue.length) {
    if (signal?.aborted) {
      stoppedMsg = `stopped at the collect deadline after ${tried.size} of ${total} pages; ${total - tried.size} not attempted`;
      log(`  ✗ snow-forecast — ${stoppedMsg}`);
      break;
    }
    const page = queue.shift();
    tried.add(page.n);
    let a, via;
    if (route.mode === "trial" && !firstDone) {
      const got = {};
      for (const [k, r] of route.order.entries()) {
        if (k) await nap(DELAY_MS);
        got[r] = await ask(r, page);
        firstPage[r] = got[r].status;
      }
      /* Both answers are in: judge the relay first, so when BOTH are denied it is the relay that is set aside and
         direct (today's route) keeps today's 5-denial rule for the rest of the attempt, whatever the asking order. */
      for (const r of ROUTES) judge(r, page, got[r]);
      via = got.relay.kind === "ok" ? "relay" : got.direct.kind === "ok" ? "direct" : null;
      a = via ? got[via] : got.direct;
      if (via) { R[via].ok++; failures.delete(page.n); }
      // The page itself is done if either route served it; drop it from any streak that would ask it again.
      if (via) for (const r of ROUTES) R[r].streak = R[r].streak.filter((p) => p !== page);
      /* BOTH routes have answered this page, so it is never asked a third time (a set-aside may have queued it again):
         when both were refused, direct goes on to page 2 and keeps today's 5 distinct pages before it stops. */
      const qi = queue.indexOf(page); if (qi >= 0) queue.splice(qi, 1);
      active = usable("relay") ? "relay" : usable("direct") ? "direct" : null;
      firstDone = true;
    } else {
      if (!active || !usable(active)) active = ROUTES.find(usable) ?? null;
      if (!active) break;
      via = active;
      a = await ask(via, page);
      // Each route's FIRST answer in this attempt (a route that takes over starts on the page the other was refused on).
      if (!(via in firstPage)) firstPage[via] = a.status;
      firstDone = true;
      judge(via, page, a);
      if (a.kind === "ok") R[via].ok++;
      // The relay itself failed on this page (bad token, unreachable, a Cloudflare error): ask the page direct now, paced.
      if (a.kind === "relay-error" && usable("direct")) {
        await nap(DELAY_MS);
        via = "direct";
        a = await ask("direct", page);
        if (!("direct" in firstPage)) firstPage.direct = a.status;
        judge("direct", page, a);
        if (a.kind === "ok") R.direct.ok++;
      }
      if (!usable(via)) active = ROUTES.find(usable) ?? null;
    }
    if (a.kind === "ok") {
      try { await keep(page, a.text); ok++; failures.delete(page.n); }
      catch (e) { failures.set(page.n, `${page.slug}/${page.tier}: ${e.message}`); log(`  ✗ snow-forecast ${page.slug}/${page.tier} — ${e.message}`); }
    } else if (!queue.includes(page)) {
      failures.set(page.n, `${page.slug}/${page.tier}: ${a.message}`);
      log(`  ✗ snow-forecast ${page.slug}/${page.tier} — ${a.message}`);
    }
    if (!ROUTES.some(usable)) {
      refusedMsg = `every route refused or failed (${ROUTES.map((r) => `${r}: ${R[r].setAside}`).join("; ")}). Stopped after ${tried.size} of ${total} pages.`;
      log(`  ✗ snow-forecast — ${refusedMsg}`);
      break;
    }
    if (queue.length) await nap(DELAY_MS);
  }

  log(`snow-forecast: ${ok}/${tried.size} pages${tried.size < total ? ` (${total - tried.size} not attempted)` : ""} [route ${route.mode}: ${ROUTES.map((r) => `${r} ${R[r].ok}/${R[r].requests}${R[r].setAside ? " set aside" : ""}`).join(", ")}]`);
  const failureList = [...failures.values()];
  /* Every route set aside is "refused": direct is only ever set aside for access-denied answers, so the site itself
     refused this attempt (the relay may have been refused too, or broken). The workflow's retry then runs as today. */
  const status = refusedMsg ? "refused" : (failureList.length || stoppedMsg) ? (ok ? "partial" : "failed") : "ok";
  const httpStatuses = {};
  for (const r of ROUTES) for (const [k, v] of Object.entries(R[r].httpStatuses)) httpStatuses[k] = (httpStatuses[k] ?? 0) + v;
  const perRoute = Object.fromEntries(ROUTES.map((r) => [r, { requests: R[r].requests, pagesOk: R[r].ok, httpStatuses: R[r].httpStatuses, ...(R[r].setAside ? { setAside: R[r].setAside } : {}), ...(R[r].colos.length ? { colos: R[r].colos } : {}), ...(R[r].upstreamServers.length ? { upstreamServers: R[r].upstreamServers } : {}) }]));
  const attempt = {
    status, httpStatuses, pagesOk: ok, pagesTried: tried.size, pagesTotal: total, requests,
    ...(refusedMsg ? { refused: refusedMsg } : {}), ...(stoppedMsg ? { stopped: stoppedMsg } : {}),
    route: { mode: route.mode, order: route.order, used: ROUTES.filter((r) => R[r].ok > 0), firstPage, refusals, perRoute, ...(relayProblem ? { relayProblem } : {}) },
  };
  return {
    ok: !refusedMsg && !stoppedMsg && tried.size > 0 && ok / tried.size >= MIN_OK_RATIO,
    pages: ok, tried: tried.size, total, attempt,
    failureCount: failureList.length, failures: failureList.slice(0, 30), elevations,
  };
}
