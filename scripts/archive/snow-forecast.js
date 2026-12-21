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
/* collectRouted (relay trial, rounds 2-3). When the relay is set aside (while direct is usable):
   RELAY_BROKEN_AFTER relay faults in a row; RELAY_FAULT_MAX relay faults and refusals together in the attempt; RELAY_DENIED_MAX
   refusals (401/403) after it has served (round 3, D1: a relay refused on only SOME pages); a slow relay (median of the last
   RELAY_LATENCY_WINDOW requests over RELAY_SLOW_MEDIAN_MS, or a projected run past the source time cap; D5).
   Budget (every request in a routed attempt, relay or direct, may reach the paid site): pages + ROUTE_SLACK (route extras:
   the trial's second leg, fallbacks to direct, re-asks) + DIRECT_RETRY_MAX (round 3, D4: direct transient failures asked
   again at the end, at most DIRECT_RETRIES_PER_PAGE each, as today's fetchText does with its 2 retries). */
export const RELAY_BROKEN_AFTER = 3;
export const RELAY_FAULT_MAX = 5;
export const RELAY_DENIED_MAX = 3;
export const ROUTE_SLACK = 20;
export const DIRECT_RETRY_MAX = 40;
export const DIRECT_RETRIES_PER_PAGE = 2;
export const PAID_SLACK = ROUTE_SLACK + DIRECT_RETRY_MAX;
export const RATE_LIMIT_WAIT_MS = 60000;   // after a 429, the next request waits this long (common.js fetchText's first 429 wait)
export const RELAY_LATENCY_WINDOW = 10;
export const RELAY_SLOW_MEDIAN_MS = 8000;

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
 * The relay trial (2026-12-21, rounds 2-3 after three independent reviews; sf-route.js, workers/sf-relay).
 * Two routes, "relay" and "direct", one attempt. Plan: claude/plan-snowforecast-relay-trial-2026-12-21.md.
 *
 * HARD BUDGET: every request in a routed attempt may reach the paid site (a relay request too), so the attempt makes at
 * most pages + PAID_SLACK requests (357 + 20 + 40). A first ask of a page is never refused. An EXTRA request is made only
 * while its pool has room AND the requests already made, plus one ask for every page still queued, plus this one, stay
 * within the budget. Pools: ROUTE_SLACK (20) for route extras (the trial's second leg, a fallback to direct, a re-ask
 * after a set-aside); DIRECT_RETRY_MAX (40) for direct transient failures asked again at the end of the queue. Every
 * request is single-shot (no client retries), and EVERY request after the first waits DELAY_MS before it, whatever its
 * route; after a 429 the next request waits RATE_LIMIT_WAIT_MS (today's fetchText backoff). The paid site never sees
 * more than today's pacing.
 *
 * What a route's answer is:
 *   ok      HTTP 200 whose page parses into rows (pageToRows). Only then is the page served.
 *   denied  HTTP 401/403 (Snow-Forecast refusing that address).
 *   fault   RELAY ONLY: anything else through the relay: the relay itself failing (bad token, Worker down, Cloudflare
 *           error, timeout, body too large), or the site answering it with a non-200 (3xx, 5xx, 429), or a 200 that does
 *           not parse (a challenge page). A relay 404 is judged by direct (D3): if direct also 404s the page, it is the
 *           site's (the slug's other tiers then go direct only); if direct serves it, it was a relay fault.
 *   failed  DIRECT ONLY: non-200 other than 401/403, a network fault, or a page that does not parse (as today).
 *           A transient one (5xx, 429, network) is asked again at the end, up to DIRECT_RETRIES_PER_PAGE times.
 * Whenever the relay answers a page with anything but ok (denied or fault), that page is asked DIRECT at once (round 3,
 * D1: also a refusal after the relay has served).
 * Setting a route aside (only while the other route is usable, except the relay's own config errors and faults):
 *   - a route that is denied or faults before it has served a page: at once;
 *   - the relay: RELAY_DENIED_MAX refusals after serving; RELAY_FAULT_MAX faults and refusals together; RELAY_BROKEN_AFTER
 *     faults in a row; one config error (unauthorized, not-configured); a slow relay (D5);
 *   - BLOCK_ABORT_AFTER denials in a row: the streak's pages not yet asked on the other route are asked there.
 *   - the last usable route keeps today's rule: BLOCK_ABORT_AFTER denials in a row stop the source as "refused".
 * A relay set aside because the RELAY itself failed (its own error, timeout or slowness) is attempt.route.relayProblem:
 * collect.js prints ::error and ends the run red (the snapshot, taken direct, is kept; the retry does not re-scrape).
 * Set aside for the site's answers (403, challenge page, 5xx) it is the trial's measurement: a ::warning.
 * "trial" asks the first page on BOTH routes (route.order) and records both: the paired measurement. The body kept is
 * the DIRECT one when it parses (never thrown away), else the relay's.
 * ------------------------------------------------------------------ */
const ROUTES = ["relay", "direct"];
const TRANSIENT = (st) => st === "network" || st === 429 || (typeof st === "number" && st >= 500);
const median = (xs) => { const a = [...xs].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

async function collectRouted({ resorts, sink, rawDir, fetchedAt, runId, log, io, signal, route }) {
  const getters = { direct: io.fetchText || fetchText, relay: io.relayFetch };
  const nap = io.sleep || sleep;
  const now = io.now || Date.now;
  const capAtMs = Number.isFinite(io.capAtMs) ? io.capAtMs : null;   // the source time cap, on the same clock as now()
  if (typeof getters.relay !== "function") throw new Error("relay route chosen but no relay fetcher was given (collect.js wiring)");
  const pages = [];
  for (const resort of resorts) for (const slug of resort.slugs) for (const tier of TIERS) pages.push({ resort, slug, tier, url: `${BASE}/${slug}/6day/${tier}`, n: pages.length + 1, asked: new Set(), retries: 0, pendingKind: null });
  const total = pages.length;
  const budget = total + PAID_SLACK;
  const R = Object.fromEntries(ROUTES.map((r) => [r, { requests: 0, ok: 0, good: 0, httpStatuses: {}, consecutiveDenied: 0, denials: 0, faultsInRow: 0, faults: 0, notFound: 0, streak: [], setAside: null, colos: [], upstreamServers: [] }]));
  const firstPage = {};
  const refusals = [];
  const failures = new Map();   // page n → message (a page asked again loses its old failure)
  const tried = new Set();
  const elevations = {};
  const notFoundSlugs = new Set();   // slugs the site 404s on both routes: their other tiers go direct only (D3)
  const relayTimes = [];             // the last RELAY_LATENCY_WINDOW relay request times, ms (D5)
  let ok = 0, refusedMsg = null, stoppedMsg = null, firstDone = false, requests = 0, relayProblem = null;
  let routeExtras = 0, directRetries = 0, extrasRefused = 0, pauseNext = null;
  /* Round 4 (M2): an extra request refused because its pool ran out is counted per pool, with its page, so the pages lost to
     an exhausted pool are stated in the manifest (route.poolExhausted) and the run says so loudly (sf-route.js budgetProblem). */
  const refusedByPool = { route: 0, retry: 0 };
  const lostToPool = new Set();
  const refuse = (kind, page) => { extrasRefused++; refusedByPool[kind]++; if (page) lostToPool.add(page.n); };
  const usable = (r) => !R[r].setAside;
  const queue = [...pages];
  /* An extra request: only while its pool has room and the budget still covers one ask for every page queued. Reserved
     when decided (a page queued for later counts at once). */
  const reserve = (kind, n = 1) => {
    const room = kind === "route" ? routeExtras + n <= ROUTE_SLACK : directRetries + n <= DIRECT_RETRY_MAX;
    if (!room || requests + queue.length + n > budget) return false;
    if (kind === "route") routeExtras += n; else directRetries += n;
    return true;
  };

  const bump = (r, key) => { R[r].httpStatuses[key] = (R[r].httpStatuses[key] ?? 0) + 1; };
  const note = (r, relay) => {
    if (!relay) return;
    if (relay.colo && !R[r].colos.includes(relay.colo) && R[r].colos.length < 5) R[r].colos.push(relay.colo);
    if (relay.upstreamServer && !R[r].upstreamServers.includes(relay.upstreamServer) && R[r].upstreamServers.length < 3) R[r].upstreamServers.push(relay.upstreamServer);
  };
  const parse = (page, text) => {
    const out = pageToRows(text, { resort: page.resort, slug: page.slug, tier: page.tier, fetchedAt, runId });
    if (!out.rows.length) throw new Error("page parsed to zero rows");
    return out;
  };

  /* One paced, single-shot request → { kind: ok | denied | fault | failed | budget | aborted, status, text, parsed, message } */
  async function ask(r, page) {
    if (requests >= budget) return { kind: "budget", status: "budget", message: `paid request budget (${budget}) reached` };
    if (requests > 0) await nap(pauseNext ?? DELAY_MS);
    pauseNext = null;
    if (signal?.aborted) return { kind: "aborted", status: "aborted", message: "collect deadline" };
    R[r].requests++; requests++; page.asked.add(r);
    const a = await answer(r, page);
    if (a.status === 429) pauseNext = RATE_LIMIT_WAIT_MS;
    return a;
  }
  async function answer(r, page) {
    let res;
    const t0 = now();
    try { res = await getters[r](page.url, { delayMs: DELAY_MS, retries: 0 }); }
    catch (e) {
      if (r === "relay") keepTime(now() - t0);
      note(r, e.relay);
      if (r === "relay") {
        const code = e.relayError ?? "unknown";
        bump(r, "relay-error");
        return { kind: "fault", relaySide: true, code, status: `relay-error:${code}`, message: `relay error (${code})` };
      }
      const m = /HTTP (\d{3})/.exec(e.message ?? "");
      const st = m ? Number(m[1]) : "network";
      bump(r, st);
      return { kind: "failed", status: st, message: m ? `HTTP ${st}` : String(e.message ?? "network error").replace(/https?:\/\/\S+/g, "<url>") };
    }
    if (r === "relay") keepTime(now() - t0);
    note(r, res.relay);
    bump(r, res.status);
    if (DENIED.has(res.status)) {
      if (refusals.length < MAX_REFUSALS_LISTED) refusals.push({ route: r, status: res.status, page: page.n, ...(res.relay?.upstreamServer ? { server: res.relay.upstreamServer } : {}) });
      return { kind: "denied", status: res.status, message: `HTTP ${res.status}` };
    }
    if (res.status !== 200) {
      const message = res.status === 404 ? `404 — slug "${page.slug}" is wrong or was renamed` : `HTTP ${res.status}`;
      return r === "relay" ? { kind: "fault", status: res.status, message: `${message} (through the relay)` } : { kind: "failed", status: res.status, message };
    }
    try { return { kind: "ok", status: 200, text: res.text, parsed: parse(page, res.text) }; }
    catch (e) {
      bump(r, "unparsed");
      return { kind: r === "relay" ? "fault" : "failed", status: "200-unparsed", message: `${e.message}${r === "relay" ? " (through the relay: a challenge or error page?)" : ""}` };
    }
  }
  function keepTime(ms) { if (Number.isFinite(ms)) { relayTimes.push(ms); if (relayTimes.length > RELAY_LATENCY_WINDOW) relayTimes.shift(); } }

  function setAside(r, why, { requeue = false, relaySide = false } = {}) {
    R[r].setAside = why;
    if (relaySide) relayProblem = why;
    const other = ROUTES.find((x) => x !== r);
    const again = [];
    // The streak's pages NOT yet asked on the other route, in page order, each only while the route pool and the budget
    // can spare an extra request for it (round 3, D8: a page both routes answered is never "asked again").
    if (requeue) for (const p of R[r].streak) {
      if (p.asked.has(other) || queue.includes(p) || again.includes(p)) continue;
      if (reserve("route")) again.push(p); else refuse("route", p);
    }
    for (const p of again) { failures.delete(p.n); p.pendingKind = "route"; }
    queue.unshift(...again);
    R[r].streak = [];
    log(`  ✗ snow-forecast route ${r} set aside — ${why}${again.length ? `; ${again.length} page(s) asked again on the other route` : ""}`);
  }

  /* After one answer on route r for page: counters, and whether r is set aside. */
  /* "Served" = answered with a page that parses, whether or not its body was the one kept (trial keeps direct's). */
  function judge(r, page, a) {
    const other = ROUTES.find((x) => x !== r);
    const neverServed = R[r].good === 0;
    if (a.kind === "ok") { R[r].good++; R[r].consecutiveDenied = 0; R[r].faultsInRow = 0; R[r].streak = []; return; }
    if (a.kind === "denied") {
      R[r].consecutiveDenied++; R[r].denials++; R[r].faultsInRow = 0; R[r].streak.push(page);
      if (!usable(r)) return;
      const streakMsg = `${R[r].consecutiveDenied} consecutive access-denied answers`;
      if (usable(other)) {
        if (neverServed) setAside(r, `refused (HTTP ${a.status}) before serving any page`, { requeue: true });
        else if (r === "relay" && R[r].denials >= RELAY_DENIED_MAX) setAside(r, `${R[r].denials} access-denied answers in this attempt after serving (last HTTP ${a.status})`, { requeue: true });
        else if (r === "relay" && R[r].denials + R[r].faults >= RELAY_FAULT_MAX) setAside(r, `${R[r].denials} access-denied answers and ${R[r].faults} relay faults in this attempt`, { requeue: true });
        else if (R[r].consecutiveDenied >= BLOCK_ABORT_AFTER) setAside(r, streakMsg, { requeue: true });
      } else if (R[r].consecutiveDenied >= BLOCK_ABORT_AFTER) R[r].setAside = streakMsg;
      return;
    }
    if (a.kind === "fault") {
      R[r].faults++; R[r].faultsInRow++; R[r].consecutiveDenied = 0; R[r].streak = [];
      if (!usable(r)) return;
      const config = a.relaySide && RELAY_CONFIG_ERRORS.has(a.code);
      let why = null;
      if (config) why = `relay misconfigured (${a.code})`;
      else if (neverServed) why = `${a.message} before serving any page`;
      else if (R[r].faultsInRow >= RELAY_BROKEN_AFTER) why = `${R[r].faultsInRow} relay faults in a row (last: ${a.message})`;
      else if (R[r].faults + R[r].denials >= RELAY_FAULT_MAX) why = `${R[r].faults} relay faults${R[r].denials ? ` and ${R[r].denials} access-denied answers` : ""} in this attempt (last: ${a.message})`;
      if (why) setAside(r, why, { relaySide: !!a.relaySide });
      return;
    }
    // failed (direct): resets the denial streak, as today's loop does
    R[r].consecutiveDenied = 0; R[r].streak = [];
  }

  /* The relay's answer for a page, judged with direct's answer for the same page (or null): a relay 404 is decided by direct. */
  function judgeRelay(page, a, d) {
    if (a.status !== 404) return judge("relay", page, a);
    if (d?.kind === "ok") return judge("relay", page, a);                       // direct had the page: the relay's 404 was wrong
    if (d?.status === 404) { R.relay.notFound++; notFoundSlugs.add(page.slug); }  // the site's: not held against the relay
    // anything else: undecided, not held against the relay (the page is a failure either way)
  }

  /* D5: a relay too slow for the run is set aside as its own fault (only while direct can take over). */
  function latencyCheck(pagesLeft) {
    if (!usable("relay") || !usable("direct") || relayTimes.length < RELAY_LATENCY_WINDOW) return;
    const med = median(relayTimes);
    if (med > RELAY_SLOW_MEDIAN_MS) return setAside("relay", `relay too slow: median ${Math.round(med)} ms over the last ${RELAY_LATENCY_WINDOW} requests (limit ${RELAY_SLOW_MEDIAN_MS} ms)`, { relaySide: true });
    if (capAtMs != null) {
      const projected = now() + pagesLeft * (med + DELAY_MS);
      if (projected > capAtMs) setAside("relay", `relay too slow for the source time cap: ${pagesLeft} pages at a median ${Math.round(med)} ms would end ${Math.round((projected - capAtMs) / 1000)} s after it`, { relaySide: true });
    }
  }

  const preferred = () => ROUTES.find(usable) ?? null;   // relay while it is usable, else direct
  const stopFor = (a) => (a.kind === "budget" ? a.message : `stopped at the collect deadline after ${tried.size} of ${total} pages`);

  outer: while (queue.length) {
    if (signal?.aborted) { stoppedMsg = `stopped at the collect deadline after ${tried.size} of ${total} pages; ${total - tried.size} not attempted`; break; }
    if (!preferred()) break;
    const page = queue.shift();
    tried.add(page.n);
    const kind = page.pendingKind ?? "first";
    page.pendingKind = null;
    let result, servedBy = null;
    if (route.mode === "trial" && !firstDone) {
      firstDone = true;
      const got = {};
      for (const r of route.order) {
        if (got[route.order[0]] && !reserve("route")) { refuse("route", page); break; }   // the second leg is an extra request
        got[r] = await ask(r, page);
        if (got[r].kind === "budget" || got[r].kind === "aborted") { result = got[r]; break; }
        firstPage[r] = got[r].status;
      }
      if (result?.kind === "budget" || result?.kind === "aborted") { stoppedMsg = stopFor(result); break outer; }
      // Judge the relay first, so when BOTH are refused the relay is set aside and direct keeps today's rule.
      if (got.relay) judgeRelay(page, got.relay, got.direct ?? null);
      if (got.direct) judge("direct", page, got.direct);
      servedBy = got.direct?.kind === "ok" ? "direct" : got.relay?.kind === "ok" ? "relay" : null;
      result = servedBy ? got[servedBy] : (got.direct ?? got.relay);
    } else {
      // a direct retry goes direct; a slug the site 404s goes direct only; otherwise the preferred route
      let r = preferred();
      if (r === "relay" && usable("direct") && (kind === "retry" || notFoundSlugs.has(page.slug))) r = "direct";
      result = await ask(r, page);
      if (result.kind === "budget" || result.kind === "aborted") { stoppedMsg = stopFor(result); if (kind !== "first") failures.set(page.n, `${page.slug}/${page.tier}: not asked again (attempt stopped)`); break; }
      if (!(r in firstPage)) firstPage[r] = result.status;
      firstDone = true;
      if (result.kind === "ok") { judge(r, page, result); servedBy = r; }
      else if (r === "relay") {
        // The relay did not serve this page (refused or faulted): ask it direct now (paced), if direct is usable and an
        // extra request can be spared. Then judge the relay, with direct's answer (a relay 404 is decided by direct).
        let d = null;
        if (usable("direct") && !page.asked.has("direct")) {
          if (reserve("route")) {
            d = await ask("direct", page);
            if (d.kind === "budget" || d.kind === "aborted") { stoppedMsg = stopFor(d); failures.set(page.n, `${page.slug}/${page.tier}: ${result.message}`); judgeRelay(page, result, null); break; }
            if (!("direct" in firstPage)) firstPage.direct = d.status;
          } else refuse("route", page);
        }
        judgeRelay(page, result, d);
        if (d) { judge("direct", page, d); result = d; if (d.kind === "ok") servedBy = "direct"; }
      } else judge(r, page, result);
      latencyCheck(queue.length);
    }
    if (servedBy) {
      R[servedBy].ok++;
      try {
        await saveRaw(`${rawDir}/${page.slug}-${page.tier}.html.gz`, result.text);
        result.parsed.rows.forEach((row) => sink.write(row));
        if (page.tier === "mid" && result.parsed.elevation && !elevations[page.resort.id]) elevations[page.resort.id] = result.parsed.elevation;
        ok++; failures.delete(page.n);
      } catch (e) { failures.set(page.n, `${page.slug}/${page.tier}: ${e.message}`); log(`  ✗ snow-forecast ${page.slug}/${page.tier} — ${e.message}`); }
    } else if (!queue.includes(page)) {
      // A transient direct failure: asked again at the end of the queue (today's fetchText retries it twice).
      if (result.kind === "failed" && TRANSIENT(result.status) && page.retries < DIRECT_RETRIES_PER_PAGE && usable("direct") && reserve("retry")) {
        page.retries++; page.pendingKind = "retry"; queue.push(page);
      } else {
        if (result.kind === "failed" && TRANSIENT(result.status) && page.retries < DIRECT_RETRIES_PER_PAGE && usable("direct")) refuse("retry", page);
        failures.set(page.n, `${page.slug}/${page.tier}: ${result.message}`);
        log(`  ✗ snow-forecast ${page.slug}/${page.tier} — ${result.message}`);
      }
    }
    if (!preferred()) {
      refusedMsg = `every route refused or failed (${ROUTES.map((r) => `${r}: ${R[r].setAside}`).join("; ")}). Stopped after ${tried.size} of ${total} pages.`;
      break;
    }
  }
  if (stoppedMsg) log(`  ✗ snow-forecast — ${stoppedMsg}`);
  if (refusedMsg) log(`  ✗ snow-forecast — ${refusedMsg}`);
  // Pages never answered because the attempt stopped are failures too (stated, never rows).
  for (const p of queue) if (tried.has(p.n) && !failures.has(p.n)) failures.set(p.n, `${p.slug}/${p.tier}: not asked again (attempt stopped)`);

  log(`snow-forecast: ${ok}/${tried.size} pages${tried.size < total ? ` (${total - tried.size} not attempted)` : ""} [route ${route.mode}: ${ROUTES.map((r) => `${r} ${R[r].ok}/${R[r].requests}${R[r].setAside ? " set aside" : ""}`).join(", ")}; ${requests} paid requests of a ${budget} budget]`);
  const failureList = [...failures.values()];
  const pagesLost = [...lostToPool].filter((n) => failures.has(n)).length;
  const poolExhausted = extrasRefused ? {
    ...(refusedByPool.route ? { routeExtras: { size: ROUTE_SLACK, used: routeExtras, refused: refusedByPool.route } } : {}),
    ...(refusedByPool.retry ? { directRetries: { size: DIRECT_RETRY_MAX, used: directRetries, refused: refusedByPool.retry } } : {}),
    pagesLost,
  } : null;
  if (poolExhausted) log(`  ✗ snow-forecast — extra-request pool exhausted: ${refusedByPool.route ? `route extras ${refusedByPool.route} refused; ` : ""}${refusedByPool.retry ? `direct retries ${refusedByPool.retry} refused; ` : ""}${pagesLost} page(s) lost`);
  const status = refusedMsg ? "refused" : (failureList.length || stoppedMsg) ? (ok ? "partial" : "failed") : "ok";
  const httpStatuses = {};
  for (const r of ROUTES) for (const [k, v] of Object.entries(R[r].httpStatuses)) httpStatuses[k] = (httpStatuses[k] ?? 0) + v;
  const perRoute = Object.fromEntries(ROUTES.map((r) => [r, { requests: R[r].requests, pagesOk: R[r].ok, httpStatuses: R[r].httpStatuses, ...(R[r].faults ? { faults: R[r].faults } : {}), ...(R[r].denials ? { denials: R[r].denials } : {}), ...(R[r].notFound ? { notFound: R[r].notFound } : {}), ...(R[r].setAside ? { setAside: R[r].setAside } : {}), ...(R[r].colos.length ? { colos: R[r].colos } : {}), ...(R[r].upstreamServers.length ? { upstreamServers: R[r].upstreamServers } : {}) }]));
  if (relayTimes.length) perRoute.relay.medianMs = Math.round(median(relayTimes));
  const attempt = {
    status, httpStatuses, pagesOk: ok, pagesTried: tried.size, pagesTotal: total, requests, requestBudget: budget,
    ...(refusedMsg ? { refused: refusedMsg } : {}), ...(stoppedMsg ? { stopped: stoppedMsg } : {}),
    route: { mode: route.mode, order: route.order, used: ROUTES.filter((r) => R[r].ok > 0), firstPage, refusals, perRoute, ...(routeExtras ? { routeExtras } : {}), ...(directRetries ? { directRetries } : {}), ...(extrasRefused ? { extrasRefusedByBudget: extrasRefused } : {}), ...(poolExhausted ? { poolExhausted } : {}), ...(relayProblem ? { relayProblem } : {}) },
  };
  return {
    ok: !refusedMsg && !stoppedMsg && tried.size > 0 && ok / tried.size >= MIN_OK_RATIO,
    pages: ok, tried: tried.size, total, attempt,
    failureCount: failureList.length, failures: failureList.slice(0, 30), elevations,
  };
}
