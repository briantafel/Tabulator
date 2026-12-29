/* ------------------------------------------------------------------ *
 * Shared plumbing for the forecast archive.
 *
 * Every collector produces two things:
 *   - the RAW bytes it fetched, gzipped, exactly as received, so any parser
 *     bug can be fixed later by re-parsing history;
 *   - ROWS in the archive's one long shape (one row per value), written as
 *     gzipped NDJSON and turned into Parquet by to_parquet.py.
 *
 * Storage is metric and UTC. Missing is no row, never a zero.
 * See archive/dictionary.yaml for every variable's meaning and unit.
 * ------------------------------------------------------------------ */

import { createWriteStream } from "node:fs";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { createGzip, gzipSync } from "node:zlib";
import { AsyncLocalStorage } from "node:async_hooks";

export const UA = "Tabulator/1.0 (personal ski-trip planner; forecast archive; low volume; github.com/briantafel/Tabulator)";
/** collect.js runs each source inside sourceContext.run({ signal }, ...): the source's time cap (run-sources.js, deadline.js).
 *  fetchText and sleep read it, so EVERY request and pause a source makes stops when its cap is reached, without each source
 *  having to pass a signal around. Outside collect.js there is no context and nothing changes. */
export const sourceContext = new AsyncLocalStorage();
const capSignal = () => sourceContext.getStore()?.signal;
const capError = (signal) => Object.assign(new Error(`stopped: ${signal.reason?.message ?? "source time cap reached"}`), { sourceAborted: true });

/** A pause. Ends early (does not throw) when the source's time cap is reached, so loops reach their next check at once. */
export const sleep = (ms) => new Promise((resolve) => {
  const signal = capSignal();
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

/** The archive's columns, in order. to_parquet.py declares the same list
 *  with types; keep the two in step. */
export const COLUMNS = [
  "source", "kind", "resort_id", "tier", "elevation_m", "lat", "lon", "station_id",
  "issued_at", "fetched_at", "valid_start", "valid_end", "period_label",
  "variable", "value", "value_text", "unit", "model", "member", "run_id", "parser_version",
];

/** Diagnostic hook (2026-12-21, ots-timing.js): `onAttempt` is told how each attempt went (status, elapsed ms, bytes, or the error) and
 *  nothing else. It is called with a thunk that builds the facts; any throw, in the thunk or the hook, is swallowed here, so logging
 *  can never change a request, a pause, a retry or a result. Without a hook nothing below costs more than one falsy check. */
export function noteAttempt(hook, facts) {
  if (typeof hook !== "function") return;
  try {
    const r = hook(facts());
    if (r && typeof r.then === "function") r.then(undefined, () => {});
  } catch { /* logging must never change what the request does */ }
}
export const textBytes = (t) => { try { return typeof t === "string" ? Buffer.byteLength(t) : null; } catch { return null; } };
export const msSince = (t0) => { try { return performance.now() - t0; } catch { return null; } };
export const nowMs = () => { try { return performance.now(); } catch { return 0; } };

/** Fetch with retries. Returns { status, text }.
 *  A 4xx other than 429 is returned at once, unretried, with its body — the
 *  body is usually the source saying exactly what it rejected. A 429 (rate
 *  limit) waits at least a minute before trying again. */
export async function fetchText(url, { retries = 2, delayMs = 2000, headers = {}, retry429 = true, timeoutMs = 0, onAttempt } = {}) {
  let lastErr, wait = 0;
  const cap = capSignal();
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (cap?.aborted) throw capError(cap);
    if (attempt) await sleep(Math.max(wait, delayMs * (attempt + 1)));
    if (cap?.aborted) throw capError(cap);
    wait = 0;
    const t0 = onAttempt ? nowMs() : 0, noted = { v: false };
    try {
      // timeoutMs (2026-11-23): optional cap on ONE attempt, connect through body. Without it a stalled connection waits
      // for undici's own timeouts and the attempt costs ~10 s or more; the live Previous Runs pieces ask for 25 s.
      const signals = [...(timeoutMs ? [AbortSignal.timeout(timeoutMs)] : []), ...(cap ? [cap] : [])];
      const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "en", ...headers }, ...(signals.length ? { signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] } : {}) });
      const text = await res.text();
      if (onAttempt) { noted.v = true; noteAttempt(onAttempt, () => ({ try: attempt + 1, status: res.status, ms: msSince(t0), bytes: textBytes(text), limitMs: timeoutMs || null })); }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return { status: res.status, text };
      if (res.status === 429) {
        // retry429: false — the caller stops the whole source instead of
        // spending minutes per request waiting out a quota (archive run
        // 2026-11-11, cancelled at its 60-min limit with nothing uploaded).
        if (!retry429) {
          const e = new Error("HTTP 429 (rate limited)"); e.rateLimited = true;
          e.body = String(text); e.retryAfter = res.headers.get("retry-after");   // which limit it was, for the caller's log
          throw e;
        }
        wait = 60000 * (attempt + 1); throw new Error("HTTP 429 (rate limited)");
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { status: res.status, text };
    } catch (e) { if (onAttempt && !noted.v) noteAttempt(onAttempt, () => ({ try: attempt + 1, error: e, ms: msSince(t0), limitMs: timeoutMs || null, aborted: !!cap?.aborted })); if (cap?.aborted) throw capError(cap); if (e.rateLimited) throw e; lastErr = e; }
  }
  // Node's fetch reports every network fault as "fetch failed"; the real
  // reason (reset, timeout, DNS) is on .cause. Say it.
  const cause = lastErr.cause?.code || lastErr.cause?.message;
  throw new Error(`${url}: ${lastErr.message}${cause ? ` (${cause})` : ""}`);
}

/** A sink for one source's rows: gzipped NDJSON, every row carrying every
 *  column (null where it does not apply) so the Parquet schema never guesses. */
export async function rowSink(path) {
  await mkdir(dirname(path), { recursive: true });
  const gz = createGzip();
  const file = createWriteStream(path);
  gz.pipe(file);
  let count = 0, closed = false;
  return {
    write(row) {
      if (closed) return;   // a source stopped at its time cap may still try to write; its rows so far are the file
      const full = {};
      for (const c of COLUMNS) full[c] = row[c] ?? null;
      if (full.value != null && !Number.isFinite(full.value)) full.value = null;
      if (full.value == null && full.value_text == null) return; // missing is no row
      gz.write(JSON.stringify(full) + "\n");
      count++;
    },
    get count() { return count; },
    close: () => new Promise((resolve, reject) => {
      closed = true;
      file.on("finish", resolve);
      file.on("error", reject);
      gz.end();
    }),
  };
}

/** Save fetched bytes exactly as received, gzipped. */
export async function saveRaw(path, text) {
  await mkdir(dirname(path), { recursive: true });
  // tmp + rename (2026-12-21): a Collect killed in the middle of a write leaves a ".part" file, never a truncated .gz under the
  // real name, so every raw file that has its real name is complete. Package drops the ".part" files.
  const tmp = `${path}.part`;
  await writeFile(tmp, gzipSync(text));
  await rename(tmp, path);
}

/** UTC instant for a wall-clock time in an IANA zone. Two passes of the
 *  offset lookup handle the hour either side of a DST change. */
export function zonedToUtc(date, hour, tz) {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour);
  const offset = (t) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return asUtc - t;
  };
  let t = guess - offset(guess);
  t = guess - offset(t);
  return new Date(t).toISOString();
}

export const addHours = (iso, h) => new Date(Date.parse(iso) + h * 3600e3).toISOString();

/** End of a period that starts at `hour` local on `date` and runs `hours`
 *  of WALL-CLOCK time. Snow-Forecast's night is 18:00 → 06:00 local; adding
 *  12 real hours instead ends it at 07:00 on the spring-forward night
 *  (overlapping the next morning) and 05:00 on the fall-back night (a gap). */
export function zonedWallEnd(date, hour, hours, tz) {
  const end = hour + hours;
  const day = new Date(Date.parse(`${date}T00:00:00Z`) + Math.floor(end / 24) * 86400e3).toISOString().slice(0, 10);
  return zonedToUtc(day, end % 24, tz);
}

/** Resort coordinates: the NWS mid-slope point for US resorts, `latlon` for
 *  the rest. Both are points on the mountain, not the base town. */
export const coordsOf = (r) => r.nws ?? r.latlon ?? null;
