/* A fake paid site behind both routes, for the routed scrape (relay trial, rounds 2 and 3). Requests go through the REAL
 * relay client (sf-route.js makeRelayFetch) and the REAL Worker code (workers/sf-relay), on a virtual clock.
 *
 * site(route, n, page) → { status, body, headers? }, or for route "relay-pre" null / "unreachable" (the Worker itself
 * fails before the site). n counts that route's requests from 1; page is the page number (1..) the URL stands for.
 * relayMs(n) → virtual ms one relay request takes (default REQ_MS). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeRelayFetch } from "../scripts/archive/sf-route.js";
import { handle } from "../workers/sf-relay/index.js";
import { buildPage } from "./sf-fixture.js";

export const PAGE = buildPage();
export const CHALLENGE = "<html><title>Just a moment...</title><body>Checking your browser</body></html>";
export const TOKEN = "x".repeat(40);
export const REQ_MS = 300;   // virtual time one request takes
export const resortsN = (n) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, slugs: [`Slug${i}`], tz: "America/Denver" }));
const TIERS = ["top", "mid", "bot"];
export const pageOf = (url) => { const m = /\/Slug(\d+)\/6day\/(top|mid|bot)$/.exec(url); return m ? Number(m[1]) * 3 + TIERS.indexOf(m[2]) + 1 : 0; };

/* every world's raw-page folder is removed when the test process ends (357 small files each; the fuzz makes hundreds) */
const rawDirs = [];
process.on("exit", () => { for (const d of rawDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

export function world(site, { pages = 357, relayMs = () => REQ_MS, todayRetries = false } = {}) {
  let clock = 0;
  const hits = { relay: 0, direct: 0 }, workerCalls = { n: 0 }, events = [];
  const siteFetch = (route) => async (url) => {
    hits[route]++; clock += route === "relay" ? relayMs(hits.relay) : REQ_MS; events.push(route);
    const a = site(route, hits[route], pageOf(url));
    return new Response(a.body ?? "", { status: a.status, headers: a.headers ?? {} });
  };
  const workerFetch = async (u, init) => {
    workerCalls.n++;
    const a = site("relay-pre", workerCalls.n, pageOf(init.headers["X-Relay-Target"]));
    if (a === "unreachable") { clock += REQ_MS; events.push("relay-x"); return new Response("relay: x", { status: 502, headers: { "x-relay-error": "upstream-unreachable" } }); }
    return handle(new Request(u, init), { RELAY_TOKEN: TOKEN }, { fetch: siteFetch("relay") });
  };
  const relayFetch = makeRelayFetch({ url: "https://relay.example.workers.dev", token: TOKEN, fetch: workerFetch });
  const direct = siteFetch("direct");
  /* Routed direct requests are single-shot (retries: 0). With todayRetries, an unrouted (direct-mode) request behaves as
     common.js fetchText does today: up to 2 retries, the pause before retry k being max(wait, 2000 × (k + 1)), and a 429
     waiting 60 s × (k + 1). */
  const fetchText = async (url, opts = {}) => {
    const retries = opts.retries ?? (todayRetries ? 2 : null);
    assert.notEqual(retries, null, "routed direct requests are single-shot (retries: 0)");
    let wait = 0, last;
    for (let k = 0; k <= retries; k++) {
      if (k) { const ms = Math.max(wait, 2000 * (k + 1)); clock += ms; events.push(`nap${ms}`); }
      wait = 0;
      const res = await direct(url);
      const text = await res.text();
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return { status: res.status, text };
      if (res.status === 429) { wait = 60000 * (k + 1); last = new Error(`${url}: HTTP 429 (rate limited)`); continue; }
      if (!res.ok) { last = new Error(`${url}: HTTP ${res.status}`); continue; }
      return { status: res.status, text };
    }
    throw last;
  };
  const sink = { rows: 0, pages: new Set(), write(row) { this.rows++; this.pages.add(`${row.station_id}/${row.tier ?? "mid"}`); } };
  const logs = [];
  const io = { fetchText, relayFetch, sleep: async (ms) => { clock += ms; events.push(`nap${ms}`); }, now: () => clock };
  const rawDir = mkdtempSync(join(tmpdir(), "sfb-"));
  rawDirs.push(rawDir);
  const base = { resorts: resortsN(Math.ceil(pages / 3)), sink, rawDir, fetchedAt: "2026-12-19T06:45:00Z", runId: "t", log: (s) => logs.push(s) };
  return { io, base, hits, events, clock: () => clock, sink, logs };
}

export const ok = { status: 200, body: PAGE };
export const always = (a) => (route) => (route === "relay-pre" ? null : a);
export const relayOnly = (relayAns) => (route, n, page) => (route === "relay-pre" ? null : route === "relay" ? (typeof relayAns === "function" ? relayAns(n, page) : relayAns) : ok);
export const relayRoute = { mode: "relay", order: ["relay"] };
export const trialRoute = { mode: "trial", order: ["relay", "direct"] };

/** Counts every request, checks the hard budget (written out, not read back from the code under test), the pacing (every
 *  request after the first preceded by a pause of at least 2 s, and 60 s after a 429) and the elapsed virtual time. */
export function check(w, r, { mode }, { budget = r.total + 60, routeExtrasMax = 20 } = {}) {
  const req = w.hits.relay + w.hits.direct + w.events.filter((e) => e === "relay-x").length;
  assert.equal(r.attempt.requests, req, "the attempt counts every request");
  assert.equal(r.attempt.requestBudget, budget);
  assert.ok(req <= budget, `${mode}: ${req} requests > budget ${budget}`);
  assert.ok((r.attempt.route.routeExtras ?? 0) <= routeExtrasMax, `${mode}: route extras ${r.attempt.route.routeExtras} > ${routeExtrasMax}`);
  const reqIdx = w.events.map((e, i) => (e.startsWith("nap") ? -1 : i)).filter((i) => i >= 0);
  for (const i of reqIdx.slice(1)) {
    const prev = w.events[i - 1];
    assert.ok(prev.startsWith("nap") && Number(prev.slice(3)) >= 2000, `${mode}: two requests without a pause`);
  }
  return req;
}
