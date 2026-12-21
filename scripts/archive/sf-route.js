/* ------------------------------------------------------------------ *
 * Which network route the archive's paid scrape (Snow-Forecast) takes. TRIAL, 2026-12-21.
 * Plan and checklist: claude/plan-snowforecast-relay-trial-2026-12-21.md.
 *
 * The switch is archive/switches.json, key "archive.paidSourceRoute":
 *   "direct"  (default; also when the file or the key is missing) today's scrape, request for request.
 *   "relay"   every page through the relay Worker (workers/sf-relay); if the relay is refused or broken, the SAME
 *             attempt carries on direct, at once (direct is the fallback, not a retry 15 minutes later).
 *   "trial"   as relay, plus the FIRST page is also asked direct, so every attempt measures both routes at the same
 *             minute on the same page (a paired comparison). One extra paid request per ~357.
 * Not public/flags.json: that file is the app's switch table (src/lib/flags.js); flags-check.yml rejects keys it does
 * not know and values other than off/preview/on, and the site serves it publicly.
 *
 * Secrets (names only here; values are entered by Brian in GitHub → Settings → Secrets → Actions):
 *   SF_RELAY_URL    the Worker's https://…workers.dev address (origin only)
 *   SF_RELAY_TOKEN  the shared secret the Worker checks (same value as the Worker's RELAY_TOKEN)
 * Neither is ever printed, put in an error message, the manifest or the step summary.
 *
 * Loud, never silent: a broken switch file, an unknown value, or relay/trial chosen with a secret missing or malformed
 * is a `problem`. The run then scrapes DIRECT (a paid snapshot cannot be refilled, so it is not thrown away), prints
 * ::error, records the problem in the manifest, and collect.js ends the run red.
 * ------------------------------------------------------------------ */

import { readFile } from "node:fs/promises";
import { sourceContext } from "./common.js";

export const ROUTE_KEY = "archive.paidSourceRoute";   // neutral name: issues and annotations never name the paid source
export const ROUTE_MODES = Object.freeze(["direct", "relay", "trial"]);
export const SWITCH_FILE = new URL("../../archive/switches.json", import.meta.url).pathname;
export const MIN_TOKEN_LENGTH = 32;   // the Worker refuses shorter ones (workers/sf-relay MIN_TOKEN_LENGTH)
/* Relay answers that mean the relay is misconfigured: no point asking it again this run. */
export const RELAY_CONFIG_ERRORS = new Set(["unauthorized", "not-configured", "bad-target", "not-found", "method-not-allowed"]);

/** Reads the switch. Missing file → { value: undefined } (the default, direct). Broken file → a problem. */
export async function readSwitch(path = SWITCH_FILE) {
  let text;
  try { text = await readFile(path, "utf8"); }
  // Missing: the default (direct), but said (a ::warning), so a deleted file is never a quiet change of route.
  catch (e) { return e.code === "ENOENT" ? { value: undefined, warning: "archive/switches.json is missing: the paid source was scraped direct (the default)" } : { value: undefined, problem: `cannot read archive/switches.json (${e.code ?? "error"})` }; }
  let data;
  try { data = JSON.parse(text); } catch { return { value: undefined, problem: "archive/switches.json is not valid JSON" }; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { value: undefined, problem: "archive/switches.json is not a JSON object" };
  // A key this code does not know (a typo such as a trailing space) is said, never silently ignored.
  const unknown = Object.keys(data).filter((k) => !KNOWN_SWITCH_KEYS.includes(k));
  return { value: data[ROUTE_KEY], ...(unknown.length ? { warning: `archive/switches.json has key(s) this code does not know: ${unknown.map((k) => JSON.stringify(k).slice(0, 60)).join(", ")} (known: ${KNOWN_SWITCH_KEYS.join(", ")})` } : {}) };
}
export const KNOWN_SWITCH_KEYS = Object.freeze([ROUTE_KEY, "_about"]);

const RELAY_URL_RE = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/?$/;

/** The route for this run. Never returns a secret: the relay URL and token stay in env and are read by makeRelayFetch.
 *  { requested, mode, order, problem? }  (order: the order the first page is asked in "trial") */
export function resolveRoute({ value, problem: switchProblem, warning, env = {}, runNumber = 0, prevRelayFailed = false }) {
  const requested = value === undefined ? "direct" : value;
  // The switch file's own warning (missing file, unknown key) is carried on EVERY path (round 3, D6), never only on direct.
  const warn = warning ? { warning } : {};
  const direct = (problem) => ({ requested: typeof requested === "string" ? requested.slice(0, 40) : typeof requested, mode: "direct", order: ["direct"], ...(problem ? { problem } : {}), ...(problem ? {} : warn) });
  if (switchProblem) return direct(`${switchProblem}; scraped direct`);
  if (!ROUTE_MODES.includes(requested)) return direct(`${ROUTE_KEY} is ${JSON.stringify(requested).slice(0, 40)}, not one of ${ROUTE_MODES.join(" | ")}; scraped direct`);
  if (requested === "direct") return direct();
  const missing = [];
  if (!env.SF_RELAY_URL) missing.push("SF_RELAY_URL");
  if (!env.SF_RELAY_TOKEN) missing.push("SF_RELAY_TOKEN");
  if (missing.length) return direct(`${ROUTE_KEY} is "${requested}" but the repository secret(s) ${missing.join(" and ")} are not set (or not passed to the Collect step); scraped direct`);
  if (!RELAY_URL_RE.test(env.SF_RELAY_URL)) return direct(`${ROUTE_KEY} is "${requested}" but SF_RELAY_URL is not an https origin like https://name.account.workers.dev (value not shown); scraped direct`);
  if (String(env.SF_RELAY_TOKEN).length < MIN_TOKEN_LENGTH) return direct(`${ROUTE_KEY} is "${requested}" but SF_RELAY_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters (value not shown); scraped direct`);
  /* A retry after an attempt in which the relay was set aside or refused never goes relay-first: it scrapes direct (today's
     loop). archive.yml passes prev_relay_failed to the retry; the record says why. */
  if (prevRelayFailed) return { requested, mode: "direct", order: ["direct"], note: "relay skipped: it failed, was refused, or its attempt did not finish in an earlier attempt of this archive pass", ...warn };
  // trial: alternate which route asks the first page, by run number, so neither always goes first.
  const order = requested === "trial" ? (Number(runNumber) % 2 ? ["direct", "relay"] : ["relay", "direct"]) : ["relay"];
  return { requested, mode: requested, order, ...warn };
}

const capSignal = () => sourceContext.getStore()?.signal;

/** A relay error: never carries the relay URL or token. `relayError` is the Worker's X-Relay-Error code (or a local one). */
export class RelayError extends Error {
  constructor(code) { super(`relay: ${code}`); this.name = "RelayError"; this.relayError = code; }
}

/* Round 3 (D5, D9): one relay request may take at most RELAY_TIMEOUT_MS (connect through body), and its body at most
   RELAY_MAX_BYTES (the Worker's own cap, workers/sf-relay MAX_BYTES, checked again here so a misbehaving relay cannot make
   the runner read an unbounded body). Either is a relay fault (RelayError "timeout" / "too-large"). */
export const RELAY_TIMEOUT_MS = 20000;
export const RELAY_MAX_BYTES = 3 * 1024 * 1024;

/** Reads a body up to maxBytes; null when it is bigger (the rest is not read). Decoded as Response.text() does (UTF-8). */
async function readTextCapped(res, maxBytes) {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) { try { await res.body?.cancel(); } catch { /* dropped */ } return null; }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) { try { await reader.cancel(); } catch { /* dropped */ } return null; }
    parts.push(value);
  }
  const buf = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.byteLength; }
  return new TextDecoder("utf-8").decode(buf);
}

/** ONE request through the relay, never retried (round 2: a relay-side failure may already have reached the paid site,
 *  so the collector falls back to direct instead of asking again). Returns { status, text, relay } for ANY answer from
 *  the site (the collector judges it), and throws RelayError when the RELAY failed (not Snow-Forecast), timed out
 *  (timeoutMs) or sent a body over RELAY_MAX_BYTES. */
export function makeRelayFetch({ url, token, fetch: doFetch = fetch, timeoutMs = RELAY_TIMEOUT_MS }) {
  const endpoint = `${String(url).replace(/\/$/, "")}/fetch`;
  return async function relayFetchText(target) {
    const cap = capSignal();
    if (cap?.aborted) throw new RelayError("stopped at the source time cap");
    const timer = AbortSignal.timeout(timeoutMs);
    const signal = cap ? AbortSignal.any([cap, timer]) : timer;
    const why = () => (timer.aborted && !cap?.aborted ? "timeout" : cap?.aborted ? "stopped at the source time cap" : null);
    let res;
    try {
      res = await doFetch(endpoint, { method: "GET", redirect: "manual", headers: { "X-Relay-Token": token, "X-Relay-Target": target }, signal });
    } catch { throw new RelayError(why() ?? "unreachable"); }
    const upstream = res.headers.get("x-relay-upstream-status");
    if (res.status !== 200 || upstream == null || !/^\d{3}$/.test(upstream)) {
      const code = (res.headers.get("x-relay-error") || `http-${res.status}`).replace(/[^a-z0-9-]/gi, "").slice(0, 40);
      try { await res.body?.cancel(); } catch { /* dropped */ }
      throw new RelayError(code);
    }
    const relay = { colo: res.headers.get("x-relay-colo") || "", upstreamServer: res.headers.get("x-relay-upstream-server") || "", upstreamRay: res.headers.get("x-relay-upstream-ray") || "" };
    let text;
    try { text = await readTextCapped(res, RELAY_MAX_BYTES); }
    catch { throw new RelayError(why() ?? "body-error"); }
    if (text === null) throw new RelayError("too-large");
    return { status: Number(upstream), text, relay };
  };
}

/* ---- what the run says about the route (collect.js), in one place so it is tested ---- */

/** The paid source is never named in annotations, summaries or issues (public): any case, any separator. */
/* Any case; any run of spaces (incl. no-break), underscores, dots, hyphens, the unicode hyphens/dashes/minus/soft hyphen,
   zero-width space U+200B, word joiner U+2060, and the escaped hyphens %2D, &#8209; / &#x2011; and &#45; / &#x2d;.
   The ONE copy of this pattern: archive.yml's fail step prints through sf-route-cli.js, never a jq copy (round 3, D7). */
export const PAID_NAME_RE = /snow(?:[\s_.\-\u00ad\u200b\u2060\u2010-\u2015\u2212\ufe58\ufe63\uff0d]|%2d|&#(?:8209|x2011|45|x2d);)*forecast/gi;
export const scrubPaid = (t) => String(t ?? "").replace(PAID_NAME_RE, "paid source");
const oneLine = (t) => scrubPaid(t).replace(/[\r\n]+/g, " ").slice(0, 400);

/** The workflow-command lines for this run's route: [ "::error title=…::…", "::warning …" ]. */
export function routeAnnotations({ route, attempt }) {
  const out = [];
  if (!route) return out;
  if (route.problem) out.push(`::error title=archive route switch::${oneLine(route.problem)}`);
  if (route.warning) out.push(`::warning title=archive route switch::${oneLine(route.warning)}`);
  const r = attempt?.route;
  if (r?.relayProblem) out.push(`::error title=archive relay::the relay was set aside for its own fault (${oneLine(r.relayProblem)}); this run's pages were taken direct and kept, but the trial is not measuring. Check SF_RELAY_URL, SF_RELAY_TOKEN and the Worker (relay trial plan in claude/).`);
  else if (r?.perRoute?.relay?.setAside) out.push(`::warning title=archive relay::the relay was set aside for the site's answers (${oneLine(r.perRoute.relay.setAside)}); pages were taken direct. This is the trial's measurement, not a fault.`);
  else if (r?.perRoute?.relay?.faults || r?.perRoute?.relay?.denials) out.push(`::warning title=archive relay::${r.perRoute.relay.faults ?? 0} relay fault(s) and ${r.perRoute.relay.denials ?? 0} refusal(s) through the relay this run; those pages were asked direct.`);
  if (route.note) out.push(`::notice title=archive relay::${oneLine(route.note)}`);
  if (attempt?.stopped && /budget/.test(attempt.stopped)) out.push(`::error title=archive paid budget::${oneLine(attempt.stopped)}`);
  return out;
}

/** Why the run must end red because of the route, or null. A route problem or a relay set aside for its own fault. */
export function routeFailure({ route, attempt }) {
  if (route?.problem) return oneLine(route.problem);
  if (attempt?.route?.relayProblem) return oneLine(`the relay was set aside: ${attempt.route.relayProblem}`);
  return null;
}

/* ---- the workflow's reading of a manifest (scripts/archive/sf-route-cli.js), one place, tested ---- */

/** The scrubbed ::error lines for archive.yml's fail step: a route switch problem and a relay set aside for its own fault. */
export function routeProblemLines(manifest) {
  const probs = [manifest?.paidSourceRoute?.problem, manifest?.sources?.["snow-forecast"]?.attempt?.route?.relayProblem].filter((x) => x != null);
  return probs.map((p) => `::error::Route problem (archive/switches.json, the relay secrets or the relay Worker): ${oneLine(p)}`);
}

/** Round 3 (D1, D5): whether a workflow retry must skip the relay. True whenever this attempt's relay was refused or
 *  faulted on ANY page (not only when it was set aside), and on any doubt: no manifest, no paid entry or no attempt record
 *  (Collect killed while the paid source ran), or a relay/trial attempt without the relay's per-route record. False only
 *  for an attempt whose relay answered every request with a page (or a direct attempt, which says nothing against it). */
export function prevRelayFailed(manifest) {
  if (!manifest || typeof manifest !== "object") return true;
  const a = manifest.sources?.["snow-forecast"]?.attempt;
  if (!a || typeof a !== "object") return true;
  const r = a.route;
  if (!r || typeof r !== "object") return true;
  if (r.mode === "direct") return false;
  const relay = r.perRoute?.relay;
  if (!relay || typeof relay !== "object") return true;
  if (r.relayProblem || relay.setAside || relay.faults || relay.denials) return true;
  const st = relay.httpStatuses ?? {};
  // any relay answer other than a parsed 200 (a 404 that direct confirmed is the site's, recorded apart as notFound)
  const bad = Object.entries(st).some(([k, v]) => v > 0 && k !== "200" && !(k === "404" && (relay.notFound ?? 0) >= v));
  if (bad) return true;
  if ((r.refusals ?? []).some((x) => x.route === "relay")) return true;
  return false;
}
