/* Tabulator freshness watchdog. Runs inside the scheduler Worker's hourly :07 cron, NOT in GitHub Actions, so it still
   works when Actions is broken. Why it exists: the scoreboard (verify.yml) was dead 2026-12-01..12-11 and again from
   12-14 and nobody was told, because alerts were comments on old issues, which notify no one.

   What it does each hour: measure the age of each product in health-config.json, run the state machine per product
   (one alert when it turns stale, a reminder every 12 h, one recovery), and push the messages to ntfy. A daily push at
   about 07:00 New York says everything is fresh (or lists what is not); if that push does not arrive, the watchdog
   itself is down. Plain arithmetic only: no model, no guessing. A product that cannot be MEASURED is an alert, never
   "fresh" and never zero.

   The pure parts (ageHours, step, markDelivered, buildMessage, heartbeatBody) take `now` and data and touch nothing, so
   they are unit-tested in test/watchdog.test.js. Everything with a side effect goes through the injected `fetchImpl`
   and `kv`. Secrets (set by Brian in Cloudflare, never in chat): NTFY_TOPIC (acts as the password; long and random),
   optional NTFY_TOKEN, GITHUB_READ_TOKEN, GITHUB_ISSUES_TOKEN. Optional var: NTFY_SERVER. */

import config from "./health-config.json" with { type: "json" };

export const HOUR = 3600e3;
const FETCH_TIMEOUT_MS = 10000;
const STATE_KEY = "state-v1";
const WATCHDOG_ID = "__watchdog__";
// The watchdog's own health, tracked like a product so a crash is alerted once, reminded, and recovered.
const WATCHDOG_PRODUCT = { id: WATCHDOG_ID, name: "Freshness watchdog", source: "public", kind: "json", url: "/", maxAgeHours: 1, blocks: "All stale alerts: if the watchdog is failing, nothing else is being watched." };

// ---------- pure helpers ----------

/** Age in hours of an ISO timestamp, or throws with a plain reason. A timestamp in the future (> 10 min) is an error,
 *  not "fresh": a wrong clock or a wrong file must be loud. */
export function ageHours(ts, now) {
  const t = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(t)) throw new Error(`timestamp is missing or unreadable: ${JSON.stringify(ts)}`);
  if (t - now > 10 * 60e3) throw new Error(`timestamp is in the future: ${new Date(t).toISOString()}`);
  return Math.max(0, (now - t) / HOUR);
}

export const fmtH = (h) => (h >= 10 ? Math.round(h) : Math.round(h * 10) / 10) + " h";
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace(".000Z", "Z") : "unknown");

/** measurement = { ok: true, lastGood: ms } | { ok: false, error: string }.  Returns the status of one product. */
export function statusOf(product, m, now) {
  if (!m || !m.ok) return { status: "unmeasurable", error: m?.error || "no measurement" };
  const ageH = (now - m.lastGood) / HOUR;
  return { status: ageH > product.maxAgeHours ? "stale" : "fresh", ageH: Math.max(0, ageH), lastGood: m.lastGood };
}

/** The state machine for one product. prev is the stored state (or undefined). Returns { next, action } where action is
 *  null | { type: "alert" | "reminder" | "recovery", ... }. It never marks anything as SENT: the caller does that with
 *  markDelivered() only after the push really went out, so a failed push is retried next hour instead of lost. */
export function step(prev, product, m, now, reminderHours = config.reminderHours) {
  const s = statusOf(product, m, now);
  prev = prev || { status: "fresh" };
  const last = { ageH: s.ageH ?? null, lastGood: s.lastGood ?? null, error: s.error ?? null, at: now };
  if (s.status === "fresh") {
    if (prev.status !== "fresh") {
      // incident over. Recovery is only sent if the alert itself reached the phone.
      const wasNotified = prev.notifiedAt != null;
      const pendingRecovery = wasNotified ? { since: prev.since, recoveredAt: now, kind: prev.status } : null;
      return { next: { status: "fresh", issue: prev.issue ?? null, pendingRecovery, last }, action: pendingRecovery ? { type: "recovery", ...pendingRecovery } : null };
    }
    const pr = prev.pendingRecovery || null;
    return { next: { ...prev, status: "fresh", pendingRecovery: pr, last }, action: pr ? { type: "recovery", ...pr } : null };
  }
  if (prev.status === s.status) {
    const next = { ...prev, last };
    if (prev.notifiedAt == null) return { next, action: { type: "alert", kind: s.status, since: prev.since } };
    if (now - prev.notifiedAt >= reminderHours * HOUR) return { next, action: { type: "reminder", kind: s.status, since: prev.since } };
    return { next, action: null };
  }
  // fresh -> incident, or stale <-> unmeasurable (new information): one alert now
  const since = prev.status === "fresh" ? now : prev.since;
  return { next: { status: s.status, since, notifiedAt: null, issue: prev.issue ?? null, pendingRecovery: null, last }, action: { type: "alert", kind: s.status, since } };
}

/** Record that a push really went out. */
export function markDelivered(st, action, now) {
  if (action.type === "recovery") return { ...st, pendingRecovery: null };
  return { ...st, notifiedAt: now };
}

const ascii = (s) => String(s).replace(/[^\x20-\x7e]/g, "?").slice(0, 250); // HTTP header values: plain ASCII only

/** The push for one action. `info` = { failureUrl, failureReason } when known. Priority: high for alert, default for
 *  reminder, low for recovery. */
export function buildMessage(action, product, st, info, now, cfg = config, repo = "briantafel/Tabulator") {
  const L = st.last || {};
  const tag = product.source === "paid/benchmark" ? "paid/benchmark source" : "public-data product";
  const lines = [
    `Product: ${product.name} (${tag})`,
    L.lastGood != null ? `Last good: ${iso(L.lastGood)}` : "Last good: unknown",
    `Limit: ${product.maxAgeHours} h`,
    `Blocks: ${product.blocks}`,
  ];
  let title, priority, tags;
  const click = info?.failureUrl || (product.kind === "run" ? `https://github.com/${repo}/actions/workflows/${product.workflow}` : new URL(product.url, cfg.siteBase).href);
  if (action.type === "recovery") {
    const dur = action.since != null ? ` after ${fmtH((action.recoveredAt - action.since) / HOUR)}` : "";
    title = `[Tabulator] RECOVERED: ${product.name} (fresh again${dur})`;
    priority = "low"; tags = "white_check_mark";
    lines.unshift("Fresh again.");
  } else {
    const unmeasurable = action.kind === "unmeasurable";
    const age = L.ageH != null ? fmtH(L.ageH) : "unknown age";
    const head = unmeasurable ? "CANNOT MEASURE" : action.type === "reminder" ? "STILL STALE" : "STALE";
    title = unmeasurable
      ? `[Tabulator] ${head}: ${product.name}`
      : `[Tabulator] ${head}: ${product.name} (${age}, limit ${product.maxAgeHours} h)`;
    priority = action.type === "reminder" ? "default" : "high";
    tags = action.type === "reminder" ? "warning" : unmeasurable ? "rotating_light,question" : "rotating_light,warning";
    if (unmeasurable) lines.splice(1, 0, `Could not measure it: ${L.error}. This is treated as a problem, not as fresh.`);
    else lines.splice(1, 0, `Age now: ${age}`);
    if (action.type === "reminder" && action.since != null) lines.push(`Problem first seen: ${iso(action.since)} (${fmtH((now - action.since) / HOUR)} ago). Reminders repeat every ${cfg.reminderHours} h.`);
    if (info?.failureUrl) lines.push(`Failing workflow run: ${info.failureUrl}`);
    else if (product.kind === "run") lines.push(`Workflow: https://github.com/${repo}/actions/workflows/${product.workflow}`);
    if (info?.failureReason) lines.push(`Last failure: ${info.failureReason}`);
    if (info?.issueUrl) lines.push(`Issue: ${info.issueUrl}`);
  }
  return { title, body: lines.join("\n"), priority, tags, click };
}

/** Body of the daily heartbeat. rows = [{ product, status, ageH, error }]. */
export function heartbeatBody(rows, extra = {}) {
  const bad = rows.filter((r) => r.status !== "fresh");
  const title = bad.length
    ? `Tabulator health: ${bad.length} of ${rows.length} NOT fresh`
    : `Tabulator health: all ${rows.length} products fresh`;
  const lines = rows.map((r) => {
    const p = r.product;
    const mark = r.status === "fresh" ? "ok   " : r.status === "stale" ? "STALE" : "CANNOT MEASURE";
    const age = r.status === "unmeasurable" ? `unmeasurable (${r.error})` : `${fmtH(r.ageH)} of ${p.maxAgeHours} h`;
    return `${mark} ${p.name}${p.source === "paid/benchmark" ? " [paid/benchmark]" : ""}: ${age}`;
  });
  const notes = [];
  if (extra.deliveryFailure) notes.push(`NOTE: alert delivery failed ${extra.deliveryFailure.count} time(s), last at ${iso(extra.deliveryFailure.at)}: ${extra.deliveryFailure.error}`);
  if (!extra.kv) notes.push("NOTE: no state store (KV) is configured, so only this daily message is sent; hourly stale alerts are OFF.");
  if (!extra.issues) notes.push("NOTE: GitHub issue creation is not configured (no GITHUB_ISSUES_TOKEN); alerts come by push only.");
  if (extra.issueError) notes.push(`NOTE: last issue update failed: ${extra.issueError}`);
  const footer = "If this message does not arrive by about 07:15 New York time, the watchdog itself is down: check the Worker's logs in Cloudflare.";
  return { title, body: [...lines, "", ...notes, ...(notes.length ? [""] : []), footer].join("\n").slice(0, 3800), priority: bad.length ? "default" : "low", tags: bad.length ? "warning" : "white_check_mark" };
}

/** New York clock for `now`: { date: "YYYY-MM-DD", hour }. DST handled by Intl. */
export function newYorkClock(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/** Heartbeat is due from 07:00 New York on, once per New York day. Without a state store it can only go at hour 7. */
export function heartbeatDue(now, lastDay, hasKv) {
  const c = newYorkClock(now);
  if (!hasKv) return c.hour === 7;
  return c.hour >= 7 && lastDay !== c.date;
}

// ---------- measurement (IO, injected fetch) ----------

async function getJson(fetchImpl, url, headers, retries = 1) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetchImpl(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (r.status >= 500 && i < retries) { lastErr = new Error(`HTTP ${r.status}`); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status} from ${new URL(url).host}${new URL(url).pathname}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      if (/^HTTP 4/.test(e.message)) break; // a 4xx will not change on retry
    }
  }
  throw new Error(`${lastErr?.message || lastErr}`);
}

const ghHeaders = (env) => {
  const token = env.GITHUB_READ_TOKEN || env.GITHUB_TOKEN;
  return { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tabulator-watchdog", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
};

/** One product -> { ok, lastGood } | { ok:false, error }. Never throws, never returns a guess. */
export async function measure(product, env, fetchImpl, now, cfg = config) {
  try {
    const repo = env.REPO || "briantafel/Tabulator";
    if (product.kind === "run") {
      // Age of the last SUCCESSFUL run of the workflow (GitHub's `updated_at` of a completed run is when it finished).
      const d = await getJson(fetchImpl, `https://api.github.com/repos/${repo}/actions/workflows/${product.workflow}/runs?status=success&per_page=1&branch=main`, ghHeaders(env));
      const run = d?.workflow_runs?.[0];
      if (!run) throw new Error(`no successful run of ${product.workflow} found`);
      ageHours(run.updated_at, now); // validates
      return { ok: true, lastGood: Date.parse(run.updated_at) };
    }
    if (product.kind === "json") {
      // The file as served by the live site: what users actually see. Cache-busted so a CDN copy cannot hide staleness.
      const u = new URL(product.url, cfg.siteBase);
      u.searchParams.set("wd", String(Math.floor(now / 60e3)));
      const d = await getJson(fetchImpl, u.href, { "Cache-Control": "no-cache", "User-Agent": "tabulator-watchdog" });
      let ts;
      if (product.extract === "newestEntryRun") {
        // terrain/index.json: { resortId: { run: <NBM run time>, ... }, ... }. The app hides a map by its `run`.
        const runs = Object.entries(d || {}).filter(([k, v]) => !k.startsWith("_") && v && typeof v === "object" && v.run).map(([, v]) => Date.parse(v.run)).filter(Number.isFinite);
        if (!runs.length) throw new Error("no map with a readable run time in the index");
        ts = Math.max(...runs);
      } else {
        ts = d?.[product.timestampField];
        if (ts == null) throw new Error(`field ${product.timestampField} is missing`);
      }
      ageHours(ts, now);
      return { ok: true, lastGood: typeof ts === "number" ? ts : Date.parse(ts) };
    }
    throw new Error(`unknown kind ${product.kind}`);
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}

/** For a stale workflow product: the newest failed run and which step failed. Best effort; says so if it cannot. */
export async function failureInfo(product, env, fetchImpl) {
  if (product.kind !== "run") return {};
  try {
    const repo = env.REPO || "briantafel/Tabulator";
    const d = await getJson(fetchImpl, `https://api.github.com/repos/${repo}/actions/workflows/${product.workflow}/runs?per_page=10&branch=main`, ghHeaders(env));
    const bad = (d?.workflow_runs || []).find((r) => ["failure", "timed_out", "startup_failure"].includes(r.conclusion));
    if (!bad) {
      const running = (d?.workflow_runs || []).find((r) => r.status !== "completed");
      return { failureReason: running ? "no recent failed run; a run is queued or in progress" : "no failed run in the last 10: the workflow is not being started" };
    }
    let reason = `${bad.conclusion} on ${bad.updated_at}`;
    try {
      const j = await getJson(fetchImpl, `https://api.github.com/repos/${repo}/actions/runs/${bad.id}/jobs?per_page=30`, ghHeaders(env));
      const step = (j?.jobs || []).flatMap((x) => (x.steps || []).filter((s) => s.conclusion === "failure").map((s) => `${x.name} / ${s.name}`))[0];
      if (step) reason += `, failed step: ${step}`;
    } catch (e) { reason += ` (step detail unavailable: ${e.message})`; }
    return { failureUrl: bad.html_url, failureReason: reason };
  } catch (e) {
    return { failureReason: `could not fetch failure details: ${e.message}` };
  }
}

// ---------- delivery (ntfy) ----------

/** POST one push to ntfy. Retries once. Returns { ok } or { ok:false, error }. The topic is a secret: it is never put in
 *  an error message or a log line. */
export async function sendPush(env, msg, fetchImpl, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  if (!env.NTFY_TOPIC) return { ok: false, error: "NTFY_TOPIC secret is not set" };
  const server = (env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
  const headers = { Title: ascii(msg.title), Priority: msg.priority, Tags: msg.tags, "Content-Type": "text/plain; charset=utf-8" };
  if (msg.click) headers.Click = ascii(msg.click);
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
  let err;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetchImpl(`${server}/${encodeURIComponent(env.NTFY_TOPIC)}`, { method: "POST", headers, body: msg.body, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (r.status >= 200 && r.status < 300) return { ok: true };
      err = `ntfy answered HTTP ${r.status}`;
    } catch (e) {
      err = `network error sending to ntfy: ${String(e.message || e).replace(env.NTFY_TOPIC, "<topic>")}`;
    }
    if (i === 0) await sleep(2000);
  }
  return { ok: false, error: err };
}

// ---------- GitHub issues (optional) ----------

async function gh(env, fetchImpl, method, path, body) {
  const r = await fetchImpl(`https://api.github.com/repos/${env.REPO || "briantafel/Tabulator"}${path}`, {
    method,
    headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tabulator-watchdog", Authorization: `Bearer ${env.GITHUB_ISSUES_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]} -> HTTP ${r.status}`);
  return r.status === 204 ? null : r.json();
}

/** Open ONE new issue per incident per product; close it with a comment on recovery. Never touches old issues:
 *  it only reuses an open issue that carries the watchdog label and this exact title. Returns the new issue number. */
export async function syncIssue(env, fetchImpl, product, st, note) {
  const title = `STALE: ${product.name}`;
  const incident = st.status !== "fresh";
  if (incident && !st.issue) {
    const open = await gh(env, fetchImpl, "GET", "/issues?state=open&labels=freshness-watchdog&per_page=50");
    const same = (open || []).find((i) => i.title === title && !i.pull_request);
    if (same) return same.number;
    const made = await gh(env, fetchImpl, "POST", "/issues", { title, labels: ["freshness-watchdog"], body: note });
    return made.number;
  }
  if (!incident && st.issue) {
    await gh(env, fetchImpl, "POST", `/issues/${st.issue}/comments`, { body: "Fresh again. Closing." });
    await gh(env, fetchImpl, "PATCH", `/issues/${st.issue}`, { state: "closed", state_reason: "completed" });
    return null;
  }
  return st.issue ?? null;
}

// ---------- the run ----------

/** One full pass. Returns { sent: [...], wouldSend: [...], report: "text" }. In dry mode: measures everything, sends
 *  nothing, writes no state, touches no issue. Injected deps make this testable: { env, now, fetchImpl, kv, dry, cfg, sleep }. */
export async function runWatchdog({ env, now = Date.now(), fetchImpl = fetch, kv = env.WATCHDOG_KV, dry = false, cfg = config, sleep, forceHeartbeat = false }) {
  const hasKv = !!kv;
  const state = (hasKv ? await kv.get(STATE_KEY, "json").catch((e) => { throw new Error("cannot read watchdog state: " + e.message); }) : null) || { products: {}, lastHeartbeatDay: null, deliveryFailure: null, issueError: null };
  // each product is measured on its own: one broken product cannot stop the others
  const settled = await Promise.allSettled(cfg.products.map((p) => measure(p, env, fetchImpl, now, cfg)));
  const ms = settled.map((s, i) => (s.status === "fulfilled" ? s.value : { ok: false, error: String(s.reason?.message || s.reason) }));
  const out = { sent: [], wouldSend: [], lines: [] };
  const issuesOn = !!env.GITHUB_ISSUES_TOKEN;
  const rows = [];
  const stepped = cfg.products.map((p, i) => ({ p, ...step(state.products[p.id], p, ms[i], now, cfg.reminderHours), m: ms[i] }));
  if (!hasKv) console.error("watchdog: no WATCHDOG_KV binding, so there is no memory between runs; hourly alerts are OFF and only the daily heartbeat is sent");

  // Alerts/reminders/recoveries are skipped without a state store: without memory they would repeat every hour.
  const toSend = [];
  for (const { p, next, action, m } of stepped) {
    const s = statusOf(p, m, now);
    rows.push({ product: p, status: s.status, ageH: s.ageH, error: s.error });
    out.lines.push(`${s.status.padEnd(12)} ${p.name}: ${s.status === "unmeasurable" ? s.error : `${fmtH(s.ageH)} of ${p.maxAgeHours} h`}`);
    if (action && hasKv) toSend.push({ p, next, action });
  }
  const newProducts = Object.fromEntries(stepped.map(({ p, next }) => [p.id, next]));
  const wdStep = step(state.products[WATCHDOG_ID], WATCHDOG_PRODUCT, { ok: true, lastGood: now }, now, cfg.reminderHours);
  newProducts[WATCHDOG_ID] = wdStep.next;
  if (wdStep.action && hasKv) toSend.push({ p: WATCHDOG_PRODUCT, next: wdStep.next, action: wdStep.action });

  let st = { ...state, products: newProducts };
  // Details for the stale ones (best effort; failure to fetch details is stated in the message, not hidden)
  // GitHub issues (optional). A failure here is recorded and shown in the heartbeat; it never blocks the push.
  if (issuesOn && !dry) {
    for (const { p, next, m } of stepped) {
      try {
        const bodyNote = `${p.name} is ${next.status === "stale" ? "stale" : "unmeasurable"}. ${next.status === "stale" ? `Last good ${iso(m.lastGood)}, limit ${p.maxAgeHours} h.` : `Error: ${m.error}.`}\nBlocks: ${p.blocks}\nOpened by the freshness watchdog (workers/scheduler/watchdog.js); closed automatically on recovery.`;
        const n = await syncIssue(env, fetchImpl, p, next, bodyNote);
        st.products[p.id] = { ...st.products[p.id], issue: n };
        st.issueError = null;
      } catch (e) { st.issueError = e.message; console.error("watchdog: issue update failed:", e.message); }
    }
  }

  const infos = await Promise.all(toSend.map(({ p, action }) => (action.type === "recovery" ? {} : failureInfo(p, env, fetchImpl))));
  const issueUrl = (id) => (st.products[id]?.issue ? `https://github.com/${env.REPO || "briantafel/Tabulator"}/issues/${st.products[id].issue}` : null);

  const deliver = async (msg) => {
    if (dry) { out.wouldSend.push(msg); return { ok: true, dry: true }; }
    let m2 = msg;
    if (st.deliveryFailure) m2 = { ...msg, body: `NOTE: alert delivery failed ${st.deliveryFailure.count} time(s) (last ${iso(st.deliveryFailure.at)}: ${st.deliveryFailure.error}).\n\n${msg.body}` };
    const r = await sendPush(env, m2, fetchImpl, sleep);
    if (r.ok) { out.sent.push(msg); st.deliveryFailure = null; }
    else {
      st.deliveryFailure = { count: (st.deliveryFailure?.count || 0) + 1, at: now, error: r.error };
      console.error("watchdog: ALERT DELIVERY FAILED:", r.error, "|", msg.title);
    }
    return r;
  };

  for (let i = 0; i < toSend.length; i++) {
    const { p, action } = toSend[i];
    const cur = st.products[p.id];
    const msg = buildMessage(action, p, cur, { ...infos[i], issueUrl: issueUrl(p.id) }, now, cfg, env.REPO);
    const r = await deliver(msg);
    if (r.ok && !dry) st.products[p.id] = markDelivered(st.products[p.id], action, now);
  }

  // heartbeat (daily, ~07:00 New York)
  if (forceHeartbeat || heartbeatDue(now, st.lastHeartbeatDay, hasKv)) {
    const hb = heartbeatBody(rows, { deliveryFailure: st.deliveryFailure, kv: hasKv, issues: issuesOn, issueError: st.issueError });
    const r = await deliver(hb);
    if (r.ok && !dry) st.lastHeartbeatDay = newYorkClock(now).date;
  }

  if (!dry && hasKv) await kv.put(STATE_KEY, JSON.stringify(st));
  out.report = [...out.lines, "", dry ? `DRY RUN: would send ${out.wouldSend.length} push(es), sent none, wrote no state.` : `Sent ${out.sent.length} push(es).`, ...out.wouldSend.map((m) => `--- [${m.priority}] ${m.title}\n${m.body}`)].join("\n");
  return out;
}

/** Entry from the scheduler. NEVER throws: an exception here is caught, logged, and itself alerted (once, via the
 *  __watchdog__ state), so it can never stop the scheduler's own dispatches. */
export async function runWatchdogSafely(env, scheduledTime, deps = {}) {
  try {
    if (env.WATCHDOG_ENABLED !== "1") { console.log("watchdog: off (WATCHDOG_ENABLED is not 1)"); return null; }
    return await runWatchdog({ env, now: scheduledTime, dry: env.WATCHDOG_DRY_RUN === "1", ...deps });
  } catch (e) {
    console.error("watchdog: FAILED:", e?.stack || e);
    try {
      // best effort: tell Brian the watchdog is broken, at most once per reminder period (state kept in KV)
      const kv = deps.kv ?? env.WATCHDOG_KV;
      const f = deps.fetchImpl ?? fetch;
      const st = (kv && (await kv.get(STATE_KEY, "json").catch(() => null))) || { products: {} };
      const w = st.products?.[WATCHDOG_ID];
      const due = !w || w.status === "fresh" || (w.notifiedAt != null ? scheduledTime - w.notifiedAt >= config.reminderHours * HOUR : true);
      if (due) {
        const r = await sendPush(env, { title: "[Tabulator] WATCHDOG BROKEN: freshness checks are not running", body: `The freshness watchdog threw an error and could not check anything this hour.\nError: ${String(e?.message || e).slice(0, 300)}\nThe scheduler's own job starts were not affected.`, priority: "high", tags: "rotating_light,skull" }, f, deps.sleep);
        if (r.ok && kv) await kv.put(STATE_KEY, JSON.stringify({ ...st, products: { ...(st.products || {}), [WATCHDOG_ID]: { status: "stale", since: scheduledTime, notifiedAt: scheduledTime, issue: null, pendingRecovery: null, last: { error: String(e?.message || e), at: scheduledTime } } } })).catch(() => {});
        else if (!r.ok) console.error("watchdog: could not deliver the 'watchdog broken' push:", r.error);
      }
    } catch (e2) { console.error("watchdog: alerting about the failure also failed:", e2?.message || e2); }
    return null;
  }
}
