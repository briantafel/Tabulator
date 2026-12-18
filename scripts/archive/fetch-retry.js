/* Bounded HTTP GET for flaky public APIs (ECCC GeoMet): a timeout on every request, retries with exponential backoff
 * and jitter, a cap on the total time one request may take, and a named kind for every failure so callers can tell
 * "the server is down" from "we asked wrongly".
 *
 *   kind "network"   no HTTP answer (timeout, DNS, reset, TLS, body cut off)   transient: retried
 *        "5xx"       server error                                              transient: retried
 *        "429"/"408" slow down / request timeout (Retry-After honoured, capped) transient: retried
 *        "bad-body"  200 but the body is not what was asked for (cut JSON)     transient: retried
 *        "404"       not there                                                 permanent: never retried
 *        "4xx"       any other client error                                    permanent: never retried
 * Nothing here returns partial data. Added 2026-12-18 (claude/state-2026-12-18-eccc-resilience.md). */
import { UA } from "./common.js";

const TRANSIENT = new Set(["network", "5xx", "429", "408", "bad-body"]);

export class FetchError extends Error {
  constructor(url, kind, detail, { status = null, attempts = 1 } = {}) {
    super(`${url} -> ${kind} after ${attempts} attempt(s): ${detail}`);
    this.name = "FetchError"; this.url = url; this.kind = kind; this.detail = detail; this.status = status; this.attempts = attempts;
    this.transient = TRANSIENT.has(kind);
  }
}

export const DEFAULT_POLICY = { timeoutMs: 20000, tries: 3, baseMs: 2000, capMs: 20000, maxTotalMs: 90000 };

/** GET url, return { text, json } (json only if `json` is true). stats, if given, counts retries / recovered / gave_up / per kind. */
export async function fetchRetry(url, { headers = {}, json = false, policy = {}, stats = null, fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), rand = Math.random, now = Date.now } = {}) {
  const p = { ...DEFAULT_POLICY, ...policy };
  const t0 = now();
  const bump = (k) => { if (stats) stats[k] = (stats[k] ?? 0) + 1; };
  let last;
  for (let attempt = 1; attempt <= p.tries; attempt++) {
    let retryAfterMs = null;
    try {
      const res = await fetchImpl(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(p.timeoutMs) });
      if (res.ok) {
        const text = await res.text();
        const out = { text };
        if (json) {
          try { out.json = JSON.parse(text); }
          catch (e) { throw new FetchError(url, "bad-body", `not JSON (${text.length} bytes): ${e.message}`, { attempts: attempt }); }
        }
        if (attempt > 1) bump("recovered");
        return out;
      }
      const c = res.status, ra = Number(res.headers?.get?.("retry-after"));
      if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
      const kind = c === 404 ? "404" : c === 429 ? "429" : c === 408 ? "408" : c >= 500 ? "5xx" : "4xx";
      last = new FetchError(url, kind, `HTTP ${c}`, { status: c, attempts: attempt });
    } catch (e) {
      last = e instanceof FetchError ? Object.assign(e, { attempts: attempt }) : new FetchError(url, "network", `${e.name}: ${e.cause?.code ?? e.cause?.message ?? e.message}`, { attempts: attempt });
    }
    if (!last.transient) throw last;
    if (attempt === p.tries) break;
    const wait = Math.min(p.capMs, retryAfterMs ?? p.baseMs * 2 ** (attempt - 1)) + rand() * p.baseMs;
    if (now() - t0 + wait + p.timeoutMs > p.maxTotalMs) break;
    bump("retries"); bump(last.kind);
    await sleep(wait);
  }
  bump("gave_up");
  throw last;
}
