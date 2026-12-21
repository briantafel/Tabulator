/* ------------------------------------------------------------------ *
 * OnTheSnow request log (2026-12-21). DIAGNOSTIC ONLY: it watches requests, it never makes, delays, retries or shapes one.
 *
 * Why: the season log had no per-page timing and no HTTP status for pages that worked, and a page that timed out once and then
 * worked was invisible (plans/onthesnow-slowness-2026-12-21.md). This writes, per ATTEMPT, one compact line
 *
 *   ots-try resort=alta page=skireport try=1 outcome=ok status=200 ms=412 bytes=183204
 *
 * limit_ms is the timeout the try ran with ("-" when it had none). outcome is one of: ok (HTTP 200), http_NNN (any other status, 429
 * included), timeout, network, aborted (the source's time cap stopped it), parse (a page that came back 200 but did not parse; its own
 * line after the attempt line), and skipped_budget (the phase's time budget was spent, so the try was never made; ms=0 limit_ms=0). Then, for the whole
 * phase, one summary line, a short step-summary table (top 10 slowest attempts) and a small `timing` object for the archive manifest.
 *
 * Safety (asserted in test/ots-timing.test.js): every entry point swallows its own errors, so a logging fault cannot change a result;
 * a line carries the resort id and the page name only (no URL, no query, no headers, no cookies, no body, no error text).
 * ------------------------------------------------------------------ */
import { appendFileSync } from "node:fs";

const TOP = 10;           // slowest attempts kept for the table / manifest
const LIST_MAX = 20;      // names listed for "needed a 2nd try" / "failed" (keeps the manifest object under 4.5 KB, asserted in the tests)
const NAME_MAX = 40;      // one listed entry, characters
const clean = (v) => String(v ?? "").replace(/[^\w.-]/g, "_").slice(0, 48) || "_";
const nm = (x) => (x.length > NAME_MAX ? x.slice(0, NAME_MAX - 1) + "~" : x);
const rnd = (ms) => (Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : null);

/** What kind of failure an attempt error is. Reads the error's type, status and code only; its text is never copied anywhere. */
export function classifyError(e) {
  try {
    if (e?.rateLimited) return { outcome: "http_429", status: 429 };
    if (e?.sourceAborted) return { outcome: "aborted", status: null };
    const msg = String(e?.message ?? "");
    const m = /\bHTTP (\d{3})\b/.exec(msg);
    if (m) return { outcome: `http_${m[1]}`, status: Number(m[1]) };
    const hay = `${e?.name} ${msg} ${e?.cause?.name} ${e?.cause?.code} ${e?.cause?.message}`;
    if (/timeout|timed out|TimeoutError|ETIMEDOUT/i.test(hay)) return { outcome: "timeout", status: null };
    return { outcome: "network", status: null };
  } catch { return { outcome: "network", status: null }; }
}

const outcomeOfStatus = (status) => (status === 200 ? { outcome: "ok", status } : { outcome: `http_${status}`, status });
/** Nearest-rank percentile of a sorted list. */
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);

/** One recorder per phase (season) or per pass (archive). `log` writes one line; `label` names the phase in the summary. */
export function createOtsTimer({ label = "ots", log = (s) => console.log(s) } = {}) {
  const pages = new Map();   // "resort/page" -> { resort, page, attempts: [], parseFailed }
  const attempts = [];
  const page = (resort, name) => {
    const key = `${clean(resort)}/${clean(name)}`;
    if (!pages.has(key)) pages.set(key, { key, resort: clean(resort), page: clean(name), attempts: [], parseFailed: false });
    return pages.get(key);
  };
  const out = (line) => { try { log(line); } catch { /* a broken log sink must not matter */ } };

  /** The hook for one page: pass it as `onAttempt` to phase.get / fetchText. */
  function hook(resort, name) {
    return (info) => {
      try {
        const c = info?.skipped ? { outcome: "skipped_budget", status: null } : info?.aborted ? { outcome: "aborted", status: null } : info?.error !== undefined ? classifyError(info.error) : outcomeOfStatus(info?.status);
        const a = { resort: clean(resort), page: clean(name), try: Number(info?.try) || 1, outcome: c.outcome, status: c.status ?? null, ms: rnd(info?.ms), bytes: Number.isFinite(info?.bytes) ? info.bytes : 0, limitMs: rnd(info?.limitMs) };
        const pg = page(resort, name);
        pg.attempts.push(a);
        if (a.outcome !== "skipped_budget") attempts.push(a);
        out(`ots-try resort=${a.resort} page=${a.page} try=${a.try} outcome=${a.outcome} status=${a.status ?? "-"} ms=${a.ms ?? "-"} bytes=${a.bytes} limit_ms=${a.limitMs ?? "-"}`);
      } catch { /* never throws */ }
    };
  }
  /** A page that answered 200 but did not parse. */
  function parseFailed(resort, name) {
    try {
      const p = page(resort, name);
      p.parseFailed = true;
      const last = p.attempts[p.attempts.length - 1];
      out(`ots-try resort=${p.resort} page=${p.page} try=${last?.try ?? 1} outcome=parse status=${last?.status ?? "-"} ms=- bytes=${last?.bytes ?? 0} limit_ms=${last?.limitMs ?? "-"}`);
    } catch { /* never throws */ }
  }
  /** A page that was only ever skipped for budget is skipped_budget; one whose 2nd try was skipped keeps the real result of its 1st. */
  const finalOutcome = (p) => {
    if (p.parseFailed) return "parse";
    const real = p.attempts.filter((a) => a.outcome !== "skipped_budget");
    return real.length ? real[real.length - 1].outcome : p.attempts.length ? "skipped_budget" : "not_tried";
  };
  /** A resort the loop never asked (the phase's budget was already spent): one line, no request. */
  function skipped(resort, name) { hook(resort, name)({ try: 1, skipped: true, ms: 0, limitMs: 0 }); }

  function summary() {
    try {
      const outcomes = {};
      const second = [], failed = [];
      for (const p of pages.values()) {
        const f = finalOutcome(p);
        outcomes[f] = (outcomes[f] ?? 0) + 1;
        if (p.attempts.filter((a) => a.outcome !== "skipped_budget").length > 1) second.push(nm(`${p.key}(${f})`));
        if (f !== "ok" && f !== "skipped_budget") failed.push(nm(`${p.key}(${f})`));
      }
      const ms = attempts.map((a) => a.ms).filter((v) => v != null).sort((a, b) => a - b);
      const slowest = [...attempts].sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1)).slice(0, TOP)
        .map((a) => ({ resort: a.resort, page: a.page, try: a.try, outcome: a.outcome, status: a.status, ms: a.ms, bytes: a.bytes, limitMs: a.limitMs }));
      const cut = (l) => (l.length > LIST_MAX ? [...l.slice(0, LIST_MAX), `+${l.length - LIST_MAX} more`] : l);
      return { pages: pages.size, attempts: attempts.length, notTried: outcomes.skipped_budget ?? 0, outcomes, p50Ms: pct(ms, 50), p90Ms: pct(ms, 90), maxMs: ms.length ? ms[ms.length - 1] : null, secondTry: cut(second), failed: cut(failed), slowest };
    } catch { return null; }
  }
  const counts = (o) => Object.entries(o).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(" ") || "none";

  function summaryLine() {
    try {
      const s = summary();
      if (!s) return;
      out(`ots-summary phase=${label} pages=${s.pages} attempts=${s.attempts} not_tried=${s.notTried} ${counts(s.outcomes)} p50_ms=${s.p50Ms ?? "-"} p90_ms=${s.p90Ms ?? "-"} max_ms=${s.maxMs ?? "-"} second_try=[${s.secondTry.join(",")}] failed=[${s.failed.join(",")}]`);
    } catch { /* never throws */ }
  }
  function markdown() {
    try {
      const s = summary();
      if (!s) return "";
      const sec = (ms) => (ms == null ? "-" : (ms / 1000).toFixed(1));
      const rows = s.slowest.map((a, i) => `| ${i + 1} | ${a.resort} | ${a.page} | ${a.try} | ${a.outcome} | ${a.status ?? "-"} | ${sec(a.ms)} | ${sec(a.limitMs)} | ${(a.bytes / 1024).toFixed(0)} |`);
      return `### OnTheSnow requests (${label})\n- pages: ${s.pages} (${s.notTried} never tried: time budget spent), attempts: ${s.attempts}; by final outcome: ${counts(s.outcomes)}\n- time per attempt: p50 ${sec(s.p50Ms)} s, p90 ${sec(s.p90Ms)} s, max ${sec(s.maxMs)} s\n- needed a 2nd try: ${s.secondTry.join(", ") || "none"}\n- failed: ${s.failed.join(", ") || "none"}\n\n| # | resort | page | try | outcome | status | seconds | limit s | KB |\n|---|---|---|---|---|---|---|---|---|\n${rows.join("\n")}\n`;
    } catch { return ""; }
  }
  /** Append the table to the job's step summary. Never throws, never blocks beyond one small append. */
  function writeStepSummary(file = process.env.GITHUB_STEP_SUMMARY, append = appendFileSync) {
    try { const md = markdown(); if (file && md) append(file, md + "\n"); } catch { /* never throws */ }
  }
  /** The small additive `timing` object for the archive manifest (undefined when nothing was recorded or on any fault). */
  function manifest() {
    try {
      const s = summary();
      return s && s.attempts ? s : undefined;
    } catch { return undefined; }
  }
  return { hook, skipped, parseFailed, summary, summaryLine, markdown, writeStepSummary, manifest };
}
