/* Tabulator Snow-Forecast relay (Cloudflare Worker). TRIAL, added 2026-12-21. Separate from the scheduler Worker.
 *
 * Why: from 2026-11-23 Snow-Forecast refuses (HTTP 403, every page) about one archive scrape in five, one in three in
 * the week of 12-14, from GitHub's runner addresses (claude/plan-snowforecast-relay-trial-2026-12-21.md). This Worker
 * lets the archive scrape ask for the SAME page from Cloudflare's network instead, to find out cheaply whether that
 * network is refused less. It may be refused the same or more; the trial exists to measure that.
 *
 * What it does, and nothing else: one request in, at most ONE request out, to ONE allowlisted kind of URL:
 *   https://www.snow-forecast.com/resorts/<slug>/6day/<top|mid|bot>
 * It is not an open proxy:
 *   - the caller must send the shared secret in the X-Relay-Token header (compared in constant time). The secret is the
 *     Worker secret RELAY_TOKEN, entered by Brian (never in chat, never in the repo). Without it set, every request is
 *     refused (fail closed).
 *   - GET only, on the path /fetch only; the target is the raw X-Relay-Target header, matched in full against one
 *     anchored pattern (exact lowercase host, https, no port, no userinfo, no query, no fragment, no percent signs,
 *     slug of [A-Za-z0-9_-] up to 80 characters). The outgoing URL is REBUILT from constants plus the matched slug and
 *     tier; the caller's string is never fetched as given.
 *   - redirects are not followed (redirect: "manual"): a 3xx is reported, never chased to another host.
 *   - the body is capped at MAX_BYTES; a bigger page is an error, not a truncated page.
 * It logs nothing (no console calls): no token, no page body, no target.
 *
 * Answer: HTTP 200 from the relay means "Snow-Forecast answered"; its status is in X-Relay-Upstream-Status and its
 * body (bytes as received) is the body. Any other relay status, or a missing X-Relay-Upstream-Status, is the RELAY
 * failing (X-Relay-Error says which), never Snow-Forecast's answer, so a bad token can never be counted as a refusal.
 * Diagnostics for the trial: X-Relay-Colo (the Cloudflare data centre that ran this request; its subrequest leaves
 * from Cloudflare's network, AS13335), X-Relay-Upstream-Server and X-Relay-Upstream-Ray (who answered: tells a
 * Cloudflare-front refusal from the origin's own). Cloudflare does not expose the egress IP to a Worker.
 * ------------------------------------------------------------------------------------------------------------------ */

export const UPSTREAM_ORIGIN = "https://www.snow-forecast.com";
/* The whole target, anchored. Anything else (case, trailing dot, port, userinfo, IP host, unicode, %, .., query,
   fragment, backslash, whitespace) does not match. Keep in step with scripts/archive/snow-forecast.js BASE. */
export const TARGET_RE = /^https:\/\/www\.snow-forecast\.com\/resorts\/([A-Za-z0-9_-]{1,80})\/6day\/(top|mid|bot)$/;
export const MAX_TARGET_LENGTH = 160;
export const MAX_BYTES = 3 * 1024 * 1024;   // a 6-day page is well under 1 MB; bigger is wrong, not data
export const UPSTREAM_TIMEOUT_MS = 25000;
export const MIN_TOKEN_LENGTH = 32;
/* The same User-Agent the direct scrape sends (scripts/archive/common.js UA; a test keeps them equal), so the route is
   the only thing that differs. */
export const UA = "Tabulator/1.0 (personal ski-trip planner; forecast archive; low volume; github.com/briantafel/Tabulator)";

const enc = new TextEncoder();

/** The slug and tier when `raw` is exactly an allowlisted target, else null. Checked on the raw string first, then
 *  again after the URL parser, so a parser normalisation can never widen what passes. */
export function parseTarget(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_TARGET_LENGTH) return null;
  const m = TARGET_RE.exec(raw);
  if (!m) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.hostname !== "www.snow-forecast.com" || u.port !== "" || u.username !== "" ||
      u.password !== "" || u.search !== "" || u.hash !== "" || u.pathname !== `/resorts/${m[1]}/6day/${m[2]}`) return null;
  return { slug: m[1], tier: m[2] };
}

/** The URL actually fetched: constants plus the two matched parts, never the caller's string. */
export const upstreamUrl = ({ slug, tier }) => `${UPSTREAM_ORIGIN}/resorts/${slug}/6day/${tier}`;

/** Constant-time equality: both sides are hashed first, so length and content leak nothing through timing. */
export async function tokenMatches(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string" || !given || !expected) return false;
  const [a, b] = await Promise.all([given, expected].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const relayError = (status, code, extra = {}) =>
  new Response(`relay: ${code}\n`, { status, headers: { "content-type": "text/plain", "x-relay-error": code, "cache-control": "no-store", ...extra } });

/* A short, printable header value from the upstream (server name, ray id): nothing else is passed on. */
const safeHeader = (v) => (v == null ? "" : String(v).replace(/[^\x20-\x7e]/g, "").slice(0, 60));

/** Read at most `max` bytes. Returns the bytes, or null when the body is bigger (the read is cancelled). */
export async function readCapped(body, max) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { try { await reader.cancel(); } catch { /* already closed */ } return null; }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

export async function handle(request, env = {}, io = {}) {
  const doFetch = io.fetch || fetch;
  const url = new URL(request.url);
  // Fail closed: no secret configured (or a weak one) means nobody gets through.
  const expected = env.RELAY_TOKEN;
  if (typeof expected !== "string" || expected.length < MIN_TOKEN_LENGTH) return relayError(503, "not-configured");
  if (url.pathname !== "/fetch") return relayError(404, "not-found");
  if (request.method !== "GET") return relayError(405, "method-not-allowed", { allow: "GET" });
  // Auth before anything about the target is looked at or reported.
  if (!(await tokenMatches(request.headers.get("x-relay-token"), expected))) return relayError(401, "unauthorized");
  if (url.search !== "") return relayError(400, "bad-target");
  const target = parseTarget(request.headers.get("x-relay-target"));
  if (!target) return relayError(400, "bad-target");

  const colo = safeHeader(request.cf?.colo);
  let res;
  try {
    res = await doFetch(upstreamUrl(target), {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": UA, "Accept-Language": "en" },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return relayError(502, "upstream-unreachable", { "x-relay-colo": colo });
  }
  const bytes = await readCapped(res.body, MAX_BYTES);
  if (bytes === null) return relayError(502, "upstream-too-large", { "x-relay-colo": colo });
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      "x-relay-upstream-status": String(res.status),
      "x-relay-colo": colo,
      "x-relay-upstream-server": safeHeader(res.headers.get("server")),
      "x-relay-upstream-ray": safeHeader(res.headers.get("cf-ray")),
    },
  });
}

export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch { return relayError(500, "relay-exception"); }   // no detail: never echo anything back
  },
};
