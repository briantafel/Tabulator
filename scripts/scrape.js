#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * Fetches every resort from Snow-Forecast, parses, and writes
 * public/forecast.json. Also appends today's observed snowfall to
 * public/history.json, which is what restores the "-3 days" column.
 *
 * Design rule: FAIL LOUDLY. The spreadsheet rotted for months because a
 * broken scrape looked identical to a quiet week. A partial scrape here
 * exits non-zero so the Action goes red.
 * ------------------------------------------------------------------ */

import { appendFile, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseResortPage } from "./parse.js";
import { openHistory, recordDay } from "./history.js";

const BASE = "https://www.snow-forecast.com/resorts";
const UA = "Tabulator/1.0 (personal ski-trip planner; low volume; 1 req/1.5s)";
const DELAY_MS = 1500;      // deliberately unhurried
const RETRIES = 2;          // for 429 / 5xx / network faults only
const MAX_RETRY_WAIT_MS = 120_000;
const MIN_OK_RATIO = 0.8;   // below this the run is considered failed
// Consecutive access-denied (401/403) answers after which the whole run stops.
// A 403 is the site refusing this address, not a flaky page: asking 134 more
// times (and 3x each) does not change the answer, it only hammers the host and
// burns 10 minutes of runner time. Stop, say so, keep the last good file.
const BLOCK_ABORT_AFTER = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = new URL("..", import.meta.url).pathname;

/** A fetch failure with a class, so the log and the issue say WHAT happened.
 *  kind: access-denied (401/403) | not-found (404) | rate-limited (429) |
 *        server-error (5xx) | network | parse */
export class ScrapeError extends Error {
  constructor(kind, message, { url, status = null, retryAfterMs = null } = {}) {
    super(message);
    this.kind = kind; this.url = url; this.status = status; this.retryAfterMs = retryAfterMs;
  }
}

/** Retry-After as milliseconds (seconds or HTTP date); null when absent/invalid. */
export function retryAfterMs(header, now = Date.now()) {
  if (header == null || header === "") return null;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const t = Date.parse(header);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

export function classifyStatus(status) {
  if (status === 401 || status === 403) return "access-denied";
  if (status === 404) return "not-found";
  if (status === 429) return "rate-limited";
  if (status >= 500) return "server-error";
  return "http-error";
}

/** One page, bounded retries. 401/403/404 are final on the first answer;
 *  429/5xx/network faults retry with backoff, waiting at least Retry-After
 *  (capped). `io` is injectable for tests. */
export async function fetchPage(slug, tier, io = {}) {
  const doFetch = io.fetch || fetch;
  const wait = io.sleep || sleep;
  const url = `${BASE}/${slug}/6day/${tier}`;
  let last;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt) {
      const backoff = DELAY_MS * 2 ** attempt;
      await wait(Math.min(MAX_RETRY_WAIT_MS, Math.max(backoff, last?.retryAfterMs ?? 0)));
    }
    try {
      const res = await doFetch(url, { headers: { "User-Agent": UA, "Accept-Language": "en" } });
      if (res.ok) return await res.text();
      const kind = classifyStatus(res.status);
      const ra = retryAfterMs(res.headers?.get?.("retry-after"));
      last = new ScrapeError(kind, `${kind} (HTTP ${res.status}) for ${url}`, { url, status: res.status, retryAfterMs: ra });
      if (kind === "not-found") last.message = `not-found (HTTP 404) for ${url} — slug "${slug}" is wrong or was renamed`;
      if (kind === "access-denied" || kind === "not-found" || kind === "http-error") throw last;
    } catch (e) {
      if (e instanceof ScrapeError && ["access-denied", "not-found", "http-error"].includes(e.kind)) throw e;
      if (!(e instanceof ScrapeError)) last = new ScrapeError("network", `network (${e.cause?.code || e.message}) for ${url}`, { url });
    }
  }
  throw last;
}

/** Where a resort spans several lift-connected slugs, fold them together.
 *  Snow takes the max: if one face got it, that's where you ski. Temp and
 *  wind take the max because the warnings are worst-case by design. */
function combine(parsed, rule = "max") {
  if (parsed.length === 1) return parsed[0];
  const pick = (vals) => {
    const n = vals.filter((v) => typeof v === "number" && Number.isFinite(v));
    if (!n.length) return null;
    return rule === "mean" ? n.reduce((a, b) => a + b, 0) / n.length : Math.max(...n);
  };
  const base = parsed[0];
  return {
    ...base,
    elevation: base.elevation,
    days: base.days.map((d, i) => ({
      ...d,
      snow: Number(pick(parsed.map((p) => p.days[i]?.snow)).toFixed(2)),
      tempMax: pick(parsed.map((p) => p.days[i]?.tempMax)),
      tempMin: pick(parsed.map((p) => p.days[i]?.tempMin)),
      windMax: pick(parsed.map((p) => p.days[i]?.windMax)),
      freezeMin: pick(parsed.map((p) => p.days[i]?.freezeMin)),
      freezeMax: pick(parsed.map((p) => p.days[i]?.freezeMax)),
    })),
  };
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return fallback; }
}

/** Failure counts by class -> the run summary and a small JSON the workflow's
 *  issue step quotes. Written whenever anything failed, even a partial run. */
async function reportFailures({ failureDetails, total, ok, aborted }) {
  if (!failureDetails.length) return;
  const byKind = {};
  for (const f of failureDetails) byKind[f.kind] = (byKind[f.kind] || 0) + 1;
  const md = [
    "## Snow-Forecast scrape failures",
    "",
    `${ok}/${total} resorts parsed. ${aborted ? `**Run stopped early:** ${aborted}` : ""}`,
    "",
    "| class | count |", "|---|---|",
    ...Object.entries(byKind).map(([k, n]) => `| ${k} | ${n} |`),
    "",
    "First failures:",
    ...failureDetails.slice(0, 15).map((f) => `- ${f.resort} (${f.kind}${f.status ? ` ${f.status}` : ""}): ${f.url}`),
    "",
  ].join("\n");
  try {
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, md + "\n");
    if (process.env.RUNNER_TEMP) await writeFile(`${process.env.RUNNER_TEMP}/scrape-failure.md`, md);
  } catch (e) { console.error(`note: could not write the failure summary (${e.message})`); }
}

async function main() {
  const cfg = await readJson(`${root}src/data/resorts.json`);
  // archiveOnly resorts are the archive's business (scripts/archive), not the app's.
  cfg.resorts = cfg.resorts.filter((r) => !r.archiveOnly);
  const tier = cfg.tier || "mid";
  const rule = cfg.combine?.rule || "max";
  const now = new Date();

  const out = [];
  const failures = [];
  const failureDetails = [];
  let consecutiveDenied = 0;
  let aborted = null;

  outer: for (const r of cfg.resorts) {
    const parsed = [];
    for (const slug of r.slugs) {
      try {
        const html = await fetchPage(slug, tier);
        try { parsed.push(parseResortPage(html, { now })); }
        catch (pe) { throw new ScrapeError("parse", `parse (${pe.message}) for ${BASE}/${slug}/6day/${tier}`, { url: `${BASE}/${slug}/6day/${tier}` }); }
        consecutiveDenied = 0;
      } catch (e) {
        const kind = e.kind || "network";
        failures.push(`${r.name} (${slug}): ${e.message}`);
        failureDetails.push({ resort: r.name, slug, kind, status: e.status ?? null, url: e.url ?? null });
        console.error(`  ✗ ${r.name} [${slug}] — ${e.message}`);
        consecutiveDenied = kind === "access-denied" ? consecutiveDenied + 1 : 0;
        if (consecutiveDenied >= BLOCK_ABORT_AFTER) {
          aborted = `${consecutiveDenied} consecutive access-denied (HTTP 401/403) answers from snow-forecast.com: this runner's address is being refused. Stopped after ${failureDetails.length} requests instead of retrying all ${cfg.resorts.length} resorts.`;
          break outer;
        }
      }
      await sleep(DELAY_MS);
    }
    if (!parsed.length) continue;
    const merged = combine(parsed, rule);
    out.push({ id: r.id, name: r.name, region: r.region, slugs: r.slugs, ...merged });
    console.error(`  ✓ ${r.name} — ${merged.days.length}d, ${merged.days.reduce((a, d) => a + d.snow, 0).toFixed(1)}cm`);
  }

  const ratio = out.length / cfg.resorts.length;
  console.error(`\n${out.length}/${cfg.resorts.length} resorts (${(ratio * 100).toFixed(0)}%)`);

  await reportFailures({ failureDetails, total: cfg.resorts.length, ok: out.length, aborted });

  if (aborted || ratio < MIN_OK_RATIO) {
    console.error(`\nFAILED: ${aborted || `below the ${MIN_OK_RATIO * 100}% threshold`}. Not writing output; the last good public/forecast.json and public/history.json are kept (failed resorts are never written as zero snow).`);
    failures.slice(0, 20).forEach((f) => console.error(`  - ${f}`));
    if (failures.length > 20) console.error(`  ... and ${failures.length - 20} more`);
    process.exit(1);
  }

  // Roll the observed day-0 snowfall into a history file. Three days of runs
  // and the "-3 days" column has a real source again — our own archive of
  // Snow-Forecast's nowcast, rather than a second provider.
  //
  // A synthetic archive left behind by `npm run fixture` is discarded, not
  // appended to: mixing invented and observed snowfall would present fabricated
  // numbers as fact in the one column the user reads as ground truth.
  const existing = await readJson(`${root}public/history.json`, null);
  const opened = openHistory(existing);
  if (opened.discarded) {
    console.error("\nnote: discarded a synthetic history.json (from `npm run fixture`).");
    console.error('      "-3 days" will read "—" until three real runs accumulate.');
  }
  const history = recordDay(opened, out, now);

  const forecast = {
    generatedAt: now.toISOString(),
    source: "snow-forecast.com",
    tier,
    combineRule: rule,
    units: { snow: "cm", temp: "C", wind: "km/h", elevation: "m" },
    horizonDays: 6,
    resortCount: out.length,
    failures,
    resorts: out,
  };

  await writeFile(`${root}public/forecast.json`, JSON.stringify(forecast, null, 1));
  await writeFile(`${root}public/history.json`, JSON.stringify(history, null, 1));
  console.error(`\nwrote public/forecast.json (${out.length} resorts) and public/history.json (${Object.keys(history.days).length} days)`);
  if (failures.length) console.error(`\n${failures.length} slug failure(s) — output written, but investigate:`);
  failures.forEach((f) => console.error(`  - ${f}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(`\nfatal: ${e.stack || e.message}`); process.exit(1); });
