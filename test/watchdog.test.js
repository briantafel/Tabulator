import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ageHours, statusOf, step, markDelivered, buildMessage, heartbeatBody, heartbeatDue, newYorkClock, measure, sendPush, runWatchdog, runWatchdogSafely, HOUR } from "../workers/scheduler/watchdog.js";
import worker from "../workers/scheduler/index.js";

const cfg = JSON.parse(readFileSync(new URL("../workers/scheduler/health-config.json", import.meta.url), "utf8"));
const P = { id: "scoreboard", name: "Scoreboard", source: "public", kind: "run", workflow: "verify.yml", maxAgeHours: 36, blocks: "Scoring." };
const T0 = Date.parse("2026-12-18T12:00:00Z");
const good = (hAgo, now = T0) => ({ ok: true, lastGood: now - hAgo * HOUR });
const noSleep = async () => {};

test("config: every product has the fields the messages need", () => {
  assert.ok(cfg.products.length >= 9);
  const ids = new Set();
  for (const p of cfg.products) {
    assert.ok(p.id && p.name && p.blocks && p.why && p.maxAgeHours > 0, p.id);
    assert.ok(["public", "paid/benchmark"].includes(p.source), p.id);
    assert.ok(p.kind === "run" ? p.workflow : p.url, p.id);
    assert.ok(!ids.has(p.id), "duplicate " + p.id); ids.add(p.id);
  }
  const lim = Object.fromEntries(cfg.products.map((p) => [p.id, p.maxAgeHours]));
  assert.deepEqual([lim.scoreboard, lim.blend, lim.archive, lim["snow-forecast"], lim.terrain], [36, 6, 13, 24, 24]);
  assert.equal(cfg.products.find((p) => p.id === "snow-forecast").source, "paid/benchmark");
});

test("staleness arithmetic: at the limit is fresh, over it is stale, never negative", () => {
  assert.equal(statusOf(P, good(36), T0).status, "fresh");
  assert.equal(statusOf(P, good(36.01), T0).status, "stale");
  assert.equal(statusOf(P, good(0), T0).status, "fresh");
  assert.equal(ageHours("2026-12-18T10:00:00Z", T0), 2);
  assert.throws(() => ageHours("nonsense", T0), /unreadable/);
  assert.throws(() => ageHours(undefined, T0), /unreadable/);
  assert.throws(() => ageHours(T0 + 3 * HOUR, T0), /future/);
});

test("measurement failure is its own status, never fresh and never zero", () => {
  const s = statusOf(P, { ok: false, error: "HTTP 500" }, T0);
  assert.equal(s.status, "unmeasurable");
  assert.equal(s.ageH, undefined);
  assert.equal(statusOf(P, undefined, T0).status, "unmeasurable");
});

test("state machine: stale -> one alert -> silence -> reminder at 12 h -> silence -> one recovery", () => {
  let st, a;
  const run = (m, now) => { const r = step(st, P, m, now); st = r.next; return r.action; };
  const deliver = (a, now) => { st = markDelivered(st, a, now); };
  assert.equal(run(good(1), T0), null);                                   // fresh, nothing
  a = run(good(37), T0 + HOUR); assert.equal(a.type, "alert"); deliver(a, T0 + HOUR);
  for (let h = 2; h <= 12; h++) assert.equal(run(good(37 + h), T0 + h * HOUR), null, "no flood at h=" + h); // 11 hourly runs, silent
  a = run(good(50), T0 + 13 * HOUR); assert.equal(a.type, "reminder"); deliver(a, T0 + 13 * HOUR);
  assert.equal(run(good(51), T0 + 14 * HOUR), null);
  assert.equal(run(good(60), T0 + 24 * HOUR), null);                      // 11 h after the reminder: still quiet
  a = run(good(61), T0 + 25 * HOUR); assert.equal(a.type, "reminder"); deliver(a, T0 + 25 * HOUR);
  a = run(good(2), T0 + 26 * HOUR); assert.equal(a.type, "recovery"); deliver(a, T0 + 26 * HOUR);
  assert.equal(run(good(3), T0 + 27 * HOUR), null);                       // no second recovery
  assert.equal(st.status, "fresh");
});

test("an alert that was not delivered is retried next run, and a recovery for it is not sent", () => {
  let st = step(undefined, P, good(40), T0).next;                          // alert planned, never marked delivered
  let r = step(st, P, good(41), T0 + HOUR); assert.equal(r.action.type, "alert");
  st = r.next;
  r = step(st, P, good(1), T0 + 2 * HOUR);
  assert.equal(r.action, null, "never told Brian it was stale, so no 'recovered' message");
});

test("an undelivered recovery stays pending until it is delivered", () => {
  let st = step(undefined, P, good(40), T0).next; st = markDelivered(st, { type: "alert" }, T0);
  let r = step(st, P, good(1), T0 + HOUR); assert.equal(r.action.type, "recovery");
  r = step(r.next, P, good(2), T0 + 2 * HOUR); assert.equal(r.action.type, "recovery");   // retried
  st = markDelivered(r.next, r.action, T0 + 2 * HOUR);
  assert.equal(step(st, P, good(3), T0 + 3 * HOUR).action, null);
});

test("stale -> cannot-measure is new information and alerts once; cannot-measure alone alerts", () => {
  let st = markDelivered(step(undefined, P, good(40), T0).next, { type: "alert" }, T0);
  const r = step(st, P, { ok: false, error: "HTTP 503" }, T0 + HOUR);
  assert.equal(r.action.type, "alert"); assert.equal(r.action.kind, "unmeasurable");
  assert.equal(step(undefined, P, { ok: false, error: "x" }, T0).action.kind, "unmeasurable");
});

test("messages: subject, priority mapping, tags, click, contents", () => {
  const s0 = step(undefined, P, good(38), T0);
  const m = buildMessage(s0.action, P, s0.next, { failureUrl: "https://github.com/x/actions/runs/1", failureReason: "failure, failed step: Score" }, T0);
  assert.equal(m.title, "[Tabulator] STALE: Scoreboard (38 h, limit 36 h)");
  assert.equal(m.priority, "high"); assert.match(m.tags, /warning/);
  assert.equal(m.click, "https://github.com/x/actions/runs/1");
  for (const w of ["Scoreboard", "Last good: 2026-12-16T22:00:00Z", "Limit: 36 h", "Blocks: Scoring.", "runs/1", "failed step: Score"]) assert.ok(m.body.includes(w), w);
  const rem = buildMessage({ type: "reminder", kind: "stale", since: T0 }, P, s0.next, {}, T0 + 13 * HOUR);
  assert.equal(rem.priority, "default"); assert.match(rem.title, /STILL STALE/); assert.match(rem.body, /13 h ago/);
  const rec = buildMessage({ type: "recovery", since: T0, recoveredAt: T0 + 5 * HOUR }, P, s0.next, {}, T0 + 5 * HOUR);
  assert.equal(rec.priority, "low"); assert.match(rec.title, /RECOVERED: Scoreboard.*5\.?0? h/); assert.match(rec.tags, /white_check_mark/);
  const cm = step(undefined, P, { ok: false, error: "HTTP 500 from x" }, T0);
  const m2 = buildMessage(cm.action, P, cm.next, {}, T0);
  assert.match(m2.title, /CANNOT MEASURE: Scoreboard/); assert.match(m2.body, /HTTP 500/); assert.equal(m2.priority, "high");
  const paid = { ...P, source: "paid/benchmark" };
  assert.match(buildMessage(s0.action, paid, s0.next, {}, T0).body, /paid\/benchmark/);
  assert.equal(buildMessage(s0.action, P, s0.next, {}, T0).click.startsWith("https://github.com/"), true);
});

test("heartbeat: all fresh, or the stale list with age vs limit; footer says the watchdog may be down", () => {
  const rows = [{ product: P, status: "fresh", ageH: 5 }, { product: { ...P, name: "Archive", maxAgeHours: 13 }, status: "stale", ageH: 20 }, { product: { ...P, name: "Terrain" }, status: "unmeasurable", error: "HTTP 404" }];
  const h = heartbeatBody(rows, { kv: true, issues: false });
  assert.match(h.title, /2 of 3 NOT fresh/); assert.match(h.body, /STALE Archive: 20 h of 13 h/); assert.match(h.body, /unmeasurable \(HTTP 404\)/);
  assert.match(h.body, /issue creation is not configured/); assert.match(h.body, /watchdog itself is down/);
  const ok = heartbeatBody([rows[0]], { kv: true, issues: true });
  assert.equal(ok.title, "Tabulator health: all 1 products fresh"); assert.equal(ok.priority, "low");
  assert.match(heartbeatBody([rows[0]], { kv: false, issues: true }).body, /hourly stale alerts are OFF/);
  assert.match(heartbeatBody([rows[0]], { kv: true, issues: true, deliveryFailure: { count: 2, at: T0, error: "HTTP 500" } }).body, /alert delivery failed 2/);
});

test("heartbeat timing follows New York, including DST", () => {
  assert.deepEqual(newYorkClock(Date.parse("2026-12-18T12:07:00Z")), { date: "2026-12-18", hour: 7 });  // EST = UTC-5
  assert.equal(newYorkClock(Date.parse("2026-07-18T11:07:00Z")).hour, 7);                                // EDT = UTC-4
  assert.equal(heartbeatDue(Date.parse("2026-12-18T11:07:00Z"), null, true), false);                      // 06:07 ET
  assert.equal(heartbeatDue(Date.parse("2026-12-18T12:07:00Z"), "2026-12-17", true), true);
  assert.equal(heartbeatDue(Date.parse("2026-12-18T12:07:00Z"), "2026-12-18", true), false);             // already sent today
  assert.equal(heartbeatDue(Date.parse("2026-12-18T15:07:00Z"), "2026-12-17", true), true);              // catch-up after a failed push
  assert.equal(heartbeatDue(Date.parse("2026-12-18T15:07:00Z"), null, false), false);                     // no KV: only at hour 7
  assert.equal(heartbeatDue(Date.parse("2026-12-18T12:07:00Z"), null, false), true);
});

// ---- IO with a fake world ----
const json = (o, status = 200) => ({ ok: status < 300, status, json: async () => o, text: async () => JSON.stringify(o) });
function world({ now = T0, runAge = {}, files = {}, fail = {}, ntfy = () => 200 } = {}) {
  const calls = { ntfy: [], gh: [], other: [] };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === "ntfy.sh" || u.host === "ntfy.example.org") { calls.ntfy.push({ url, init }); const s = ntfy(calls.ntfy.length); if (s === "throw") throw new Error("boom " + url); return { ok: s < 300, status: s }; }
    if (u.host === "api.github.com") {
      calls.gh.push({ url, init });
      const wf = u.pathname.match(/workflows\/([^/]+)\/runs/);
      if (wf) {
        if (fail[wf[1]]) return json({}, fail[wf[1]]);
        if (u.searchParams.get("status") === "success") {
          const a = wf[1] in runAge ? runAge[wf[1]] : 1;
          return json({ workflow_runs: a == null ? [] : [{ updated_at: new Date(now - a * HOUR).toISOString() }] });
        }
        return json({ workflow_runs: [{ id: 9, conclusion: "failure", status: "completed", updated_at: "2026-12-18T09:00:00Z", html_url: "https://github.com/briantafel/Tabulator/actions/runs/9" }] });
      }
      if (/\/jobs/.test(u.pathname)) return json({ jobs: [{ name: "score", steps: [{ name: "Run verify", conclusion: "failure" }] }] });
      if (u.pathname.endsWith("/issues") && init.method === "GET") return json([]);
      if (u.pathname.endsWith("/issues") && init.method === "POST") return json({ number: 77 });
      return json({});
    }
    calls.other.push(url);
    const f = u.pathname.replace("/Tabulator/", "");
    if (fail[f]) return json({}, fail[f]);
    return json(files[f] ?? { generatedAt: new Date(now - 1 * HOUR).toISOString(), a: { run: new Date(now - 5 * HOUR).toISOString() } });
  };
  return { fetchImpl, calls };
}
const mkKv = (hbDay = "2026-12-18") => { const m = new Map(hbDay ? [["state-v1", JSON.stringify({ products: {}, lastHeartbeatDay: hbDay })]] : []); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => { m.set(k, v); } }; };
const ENV = { NTFY_TOPIC: "sekret-topic-123", REPO: "briantafel/Tabulator", WATCHDOG_ENABLED: "1" };

test("measure: run age, json timestamp, newest terrain run, and every failure mode is an error not a number", async () => {
  const w = world({ runAge: { "verify.yml": 3 }, files: { "terrain/index.json": { _x: 1, a: { run: "2026-12-18T00:00:00+00:00" }, b: { run: "2026-12-18T06:00:00+00:00" } } } });
  const m1 = await measure(cfg.products.find((p) => p.id === "scoreboard"), ENV, w.fetchImpl, T0);
  assert.deepEqual([m1.ok, Math.round((T0 - m1.lastGood) / HOUR)], [true, 3]);
  const m2 = await measure(cfg.products.find((p) => p.id === "terrain"), ENV, w.fetchImpl, T0);
  assert.equal((T0 - m2.lastGood) / HOUR, 6);                                           // newest of the two
  const m3 = await measure(cfg.products.find((p) => p.id === "blend"), ENV, w.fetchImpl, T0);
  assert.equal(m3.ok, true); assert.match(w.calls.other.at(-1), /blend-forecast\.json\?wd=/);
  assert.equal(w.calls.other.at(-1).startsWith("https://briantafel.github.io/Tabulator/"), true);
  const no = world({ runAge: { "verify.yml": null } });
  assert.match((await measure(cfg.products[0], ENV, no.fetchImpl, T0)).error, /no successful run/);
  const e403 = world({ fail: { "verify.yml": 403 } });
  assert.match((await measure(cfg.products[0], ENV, e403.fetchImpl, T0)).error, /HTTP 403/);
  const e500 = world({ fail: { "blend-forecast.json": 500 } });
  const m5 = await measure(cfg.products.find((p) => p.id === "blend"), ENV, e500.fetchImpl, T0);
  assert.equal(m5.ok, false); assert.equal(e500.calls.other.length, 2, "retried once on a 5xx");
  const bad = world({ files: { "blend-forecast.json": { generatedAt: "garbage" } } });
  assert.equal((await measure(cfg.products.find((p) => p.id === "blend"), ENV, bad.fetchImpl, T0)).ok, false);
  const missing = world({ files: { "blend-forecast.json": { other: 1 } } });
  assert.match((await measure(cfg.products.find((p) => p.id === "blend"), ENV, missing.fetchImpl, T0)).error, /missing/);
  const thrower = async () => { throw new TypeError("network down"); };
  assert.equal((await measure(cfg.products[0], ENV, thrower, T0)).ok, false);
});

test("sendPush: headers, priority, bearer token, custom server, no topic leak, retry once, loud failure", async () => {
  const sent = [];
  const f = async (url, init) => { sent.push({ url, init }); return { ok: true, status: 200 }; };
  const msg = { title: "[Tabulator] STALE: X \u2014 y", body: "b", priority: "high", tags: "warning", click: "https://e.com/1" };
  assert.deepEqual(await sendPush({ NTFY_TOPIC: "t0p/ic" }, msg, f, noSleep), { ok: true });
  assert.equal(sent[0].url, "https://ntfy.sh/t0p%2Fic");
  assert.equal(sent[0].init.method, "POST");
  assert.deepEqual([sent[0].init.headers.Priority, sent[0].init.headers.Tags, sent[0].init.headers.Click], ["high", "warning", "https://e.com/1"]);
  assert.match(sent[0].init.headers.Title, /^[\x20-\x7e]+$/);                    // ASCII-safe header
  assert.equal(sent[0].init.headers.Authorization, undefined);
  await sendPush({ NTFY_TOPIC: "t", NTFY_SERVER: "https://ntfy.example.org/", NTFY_TOKEN: "tk_1" }, msg, f, noSleep);
  assert.equal(sent[1].url, "https://ntfy.example.org/t"); assert.equal(sent[1].init.headers.Authorization, "Bearer tk_1");
  assert.match((await sendPush({}, msg, f, noSleep)).error, /NTFY_TOPIC/);
  let n = 0;
  const flaky = async () => (++n === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 });
  assert.equal((await sendPush({ NTFY_TOPIC: "t" }, msg, flaky, noSleep)).ok, true); assert.equal(n, 2);
  n = 0;
  const dead = async () => { n++; throw new Error("down: https://ntfy.sh/SECRETTOPIC"); };
  const r = await sendPush({ NTFY_TOPIC: "SECRETTOPIC" }, msg, dead, noSleep);
  assert.equal(r.ok, false); assert.equal(n, 2); assert.ok(!r.error.includes("SECRETTOPIC"), "topic must not leak into errors");
});

test("runWatchdog: stale product -> ONE push; next hour silent; recovery once; state saved", async () => {
  const kv = mkKv();
  let w = world({ runAge: { "verify.yml": 40 } });
  await runWatchdog({ env: ENV, now: T0, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 1);
  const h = w.calls.ntfy[0].init.headers;
  assert.match(h.Title, /STALE: Scoreboard \(40 h, limit 36 h\)/); assert.equal(h.Priority, "high");
  assert.match(h.Click, /actions\/runs\/9/); assert.match(w.calls.ntfy[0].init.body, /failed step: score \/ Run verify/);
  w = world({ now: T0 + HOUR, runAge: { "verify.yml": 41 } });
  await runWatchdog({ env: ENV, now: T0 + HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 0, "no repeat");
  w = world({ now: T0 + 13 * HOUR, runAge: { "verify.yml": 53 } });
  await runWatchdog({ env: ENV, now: T0 + 13 * HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 1); assert.match(w.calls.ntfy[0].init.headers.Title, /STILL STALE/); assert.equal(w.calls.ntfy[0].init.headers.Priority, "default");
  w = world({ now: T0 + 14 * HOUR, runAge: { "verify.yml": 1 } });
  await runWatchdog({ env: ENV, now: T0 + 14 * HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 1); assert.match(w.calls.ntfy[0].init.headers.Title, /RECOVERED/); assert.equal(w.calls.ntfy[0].init.headers.Priority, "low");
  w = world({ now: T0 + 15 * HOUR });
  await runWatchdog({ env: ENV, now: T0 + 15 * HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 0);
});

test("one broken product does not stop the others; a measurement error alerts", async () => {
  const kv = mkKv();
  const w = world({ fail: { "archive.yml": 500, "terrain/index.json": 404 }, runAge: { "verify.yml": 99 } });
  const r = await runWatchdog({ env: ENV, now: T0, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  const titles = w.calls.ntfy.map((c) => c.init.headers.Title);
  assert.ok(titles.some((t) => /STALE: Scoreboard/.test(t)));
  assert.ok(titles.some((t) => /CANNOT MEASURE: Archive/.test(t)));
  assert.ok(titles.some((t) => /CANNOT MEASURE: Terrain maps/.test(t)));
  assert.equal(titles.length, 3, "the healthy products sent nothing");
  assert.match(r.report, /fresh\s+Our blend forecast/);
});

test("delivery failure: retried, logged, state NOT advanced, retried next hour, and mentioned in the next push", async () => {
  const kv = mkKv();
  const errs = []; const orig = console.error; console.error = (...a) => errs.push(a.join(" "));
  try {
    let w = world({ runAge: { "verify.yml": 40 }, ntfy: () => 500 });
    await runWatchdog({ env: ENV, now: T0, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
    assert.equal(w.calls.ntfy.length, 2, "one retry");
    const saved = JSON.parse(kv.m.get("state-v1"));
    assert.equal(saved.products.scoreboard.notifiedAt, null, "not marked sent");
    assert.equal(saved.deliveryFailure.count, 1);
    assert.ok(errs.some((e) => /ALERT DELIVERY FAILED/.test(e)));
    w = world({ now: T0 + HOUR, runAge: { "verify.yml": 41 } });
    await runWatchdog({ env: ENV, now: T0 + HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
    assert.equal(w.calls.ntfy.length, 1);
    assert.match(w.calls.ntfy[0].init.body, /alert delivery failed 1 time/);
    const saved2 = JSON.parse(kv.m.get("state-v1"));
    assert.equal(saved2.products.scoreboard.notifiedAt, T0 + HOUR); assert.equal(saved2.deliveryFailure, null);
  } finally { console.error = orig; }
});

test("dry run: measures, would-send list, sends nothing, writes no state, opens no issue", async () => {
  const kv = mkKv(null);
  const w = world({ runAge: { "verify.yml": 40 } });
  const r = await runWatchdog({ env: { ...ENV, GITHUB_ISSUES_TOKEN: "x" }, now: T0, fetchImpl: w.fetchImpl, kv, dry: true, forceHeartbeat: true });
  assert.equal(w.calls.ntfy.length, 0); assert.equal(kv.m.size, 0);
  assert.equal(w.calls.gh.some((c) => c.init.method === "POST"), false);
  assert.ok(r.wouldSend.length >= 2); assert.match(r.report, /DRY RUN: would send/); assert.match(r.report, /STALE: Scoreboard/);
});

test("heartbeat is sent once at ~07:00 New York and marks the day", async () => {
  const kv = mkKv(null); const t = Date.parse("2026-12-18T12:07:00Z");
  let w = world({ now: t });
  await runWatchdog({ env: ENV, now: t, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 1); assert.match(w.calls.ntfy[0].init.headers.Title, /all 9 products fresh/); assert.equal(w.calls.ntfy[0].init.headers.Priority, "low");
  w = world({ now: t + HOUR });
  await runWatchdog({ env: ENV, now: t + HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.ntfy.length, 0);
});

test("without a KV store: no hourly alerts (they would repeat), heartbeat still goes at 07:00 ET and says so", async () => {
  const t = Date.parse("2026-12-18T12:07:00Z");
  const errs = []; const orig = console.error; console.error = (...a) => errs.push(a.join(" "));
  try {
    const w = world({ now: t, runAge: { "verify.yml": 99 } });
    await runWatchdog({ env: ENV, now: t, fetchImpl: w.fetchImpl, kv: null, sleep: noSleep });
    assert.equal(w.calls.ntfy.length, 1); assert.match(w.calls.ntfy[0].init.headers.Title, /NOT fresh/); assert.match(w.calls.ntfy[0].init.body, /hourly stale alerts are OFF/);
    assert.ok(errs.some((e) => /no WATCHDOG_KV/.test(e)));
    const w2 = world({ now: t + 2 * HOUR, runAge: { "verify.yml": 99 } });
    await runWatchdog({ env: ENV, now: t + 2 * HOUR, fetchImpl: w2.fetchImpl, kv: null, sleep: noSleep });
    assert.equal(w2.calls.ntfy.length, 0);
  } finally { console.error = orig; }
});

test("GitHub issue: one fresh issue per incident, closed on recovery, never an old one; heartbeat says when not configured", async () => {
  const kv = mkKv(); const env = { ...ENV, GITHUB_ISSUES_TOKEN: "x" };
  let w = world({ runAge: { "verify.yml": 40 } });
  await runWatchdog({ env, now: T0, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  const posts = w.calls.gh.filter((c) => c.init.method === "POST");
  assert.equal(posts.length, 1); assert.match(posts[0].init.body, /"title":"STALE: Scoreboard"/);
  assert.match(w.calls.ntfy[0].init.body, /issues\/77/);
  w = world({ now: T0 + HOUR, runAge: { "verify.yml": 41 } });
  await runWatchdog({ env, now: T0 + HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  assert.equal(w.calls.gh.filter((c) => c.init.method === "POST").length, 0, "no second issue");
  w = world({ now: T0 + 2 * HOUR });
  await runWatchdog({ env, now: T0 + 2 * HOUR, fetchImpl: w.fetchImpl, kv, sleep: noSleep });
  const m = w.calls.gh.filter((c) => ["POST", "PATCH"].includes(c.init.method));
  assert.deepEqual(m.map((c) => c.init.method), ["POST", "PATCH"]); assert.match(m[0].url, /issues\/77\/comments/); assert.match(m[1].init.body, /closed/);
  assert.equal(JSON.parse(kv.m.get("state-v1")).products.scoreboard.issue, null);
});

// ---- isolation from the scheduler ----
test("a thrown error in the watchdog never throws out of runWatchdogSafely, and is alerted once", async () => {
  const kv = mkKv();
  const sent = []; const f = async (u, i) => { sent.push(i); return { ok: true, status: 200 }; };
  const badKv = { get: async () => { throw new Error("kv exploded"); }, put: async () => {} };
  const orig = console.error; console.error = () => {};
  try {
    const r = await runWatchdogSafely(ENV, T0, { kv: badKv, fetchImpl: f, sleep: noSleep });
    assert.equal(r, null);
    assert.ok(sent.some((i) => /WATCHDOG BROKEN/.test(i.headers.Title)));
    // dedupe: with a working store holding a notified incident, a second crash 1 h later is silent
    const st = { products: { __watchdog__: { status: "stale", since: T0, notifiedAt: T0 } } };
    kv.m.set("state-v1", JSON.stringify(st));
    sent.length = 0;
    const r2 = await runWatchdogSafely(ENV, T0 + HOUR, { kv: { get: async () => st, put: async () => { throw new Error("x"); } }, fetchImpl: async (u, i) => { if (/ntfy/.test(u)) { sent.push(i); } return { ok: true, status: 200, json: async () => { throw new Error("bad"); } }; }, sleep: noSleep });
    assert.equal(r2, null);
  } finally { console.error = orig; }
  // switch off
  assert.equal(await runWatchdogSafely({ ...ENV, WATCHDOG_ENABLED: "0" }, T0), null);
});

test("scheduler.scheduled: dispatches happen even if the watchdog is broken, and a dispatch failure still throws", async () => {
  const realFetch = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/dispatches")) { hits.push(u); return { status: u.includes("watchdog.yml") ? 500 : 204, text: async () => "no" }; }
    throw new Error("network: " + u);           // every watchdog fetch fails
  };
  const orig = console.error; console.error = () => {};
  try {
    const ev = { scheduledTime: Date.parse("2026-12-18T09:07:00Z") };
    await assert.rejects(worker.scheduled(ev, { ...ENV, GITHUB_TOKEN: "t" }), /dispatch failed: watchdog.yml/);
    assert.ok(hits.length >= 5, "all due workflows were dispatched: " + hits.length);
    hits.length = 0;
    // watchdog enabled but everything it touches fails: scheduled() still resolves
    const ev2 = { scheduledTime: Date.parse("2026-12-18T09:07:00Z") };
    globalThis.fetch = async (url) => { const u = String(url); if (u.includes("/dispatches")) { hits.push(u); return { status: 204, text: async () => "" }; } throw new Error("down"); };
    await worker.scheduled(ev2, { ...ENV, GITHUB_TOKEN: "t", WATCHDOG_KV: { get: async () => { throw new Error("kv"); }, put: async () => {} } });
    assert.ok(hits.length >= 5);
    // the :45 trigger does not run the watchdog
    let touched = 0;
    globalThis.fetch = async (url) => { const u = String(url); if (!u.includes("/dispatches")) touched++; return { status: 204, text: async () => "" }; };
    await worker.scheduled({ scheduledTime: Date.parse("2026-12-18T06:45:00Z") }, { ...ENV, GITHUB_TOKEN: "t" });
    assert.equal(touched, 0);
  } finally { globalThis.fetch = realFetch; console.error = orig; }
});

test("HTTP: /watchdog is a dry run; test-push needs the topic as bearer", async () => {
  const realFetch = globalThis.fetch; const pushes = [];
  globalThis.fetch = async (url, init) => { if (String(url).includes("ntfy.sh")) { pushes.push(init); return { ok: true, status: 200 }; } return { ok: true, status: 200, json: async () => ({ generatedAt: new Date().toISOString(), workflow_runs: [{ updated_at: new Date().toISOString() }], a: { run: new Date().toISOString() } }) }; };
  try {
    const res = await worker.fetch(new Request("https://x/watchdog"), ENV);
    assert.match(await res.text(), /DRY RUN/); assert.equal(pushes.length, 0);
    assert.equal((await worker.fetch(new Request("https://x/watchdog/test-push", { method: "POST" }), ENV)).status, 403);
    assert.equal((await worker.fetch(new Request("https://x/watchdog/test-push", { method: "POST", headers: { Authorization: "Bearer wrong" } }), ENV)).status, 403);
    const ok = await worker.fetch(new Request("https://x/watchdog/test-push", { method: "POST", headers: { Authorization: `Bearer ${ENV.NTFY_TOPIC}` } }), ENV);
    assert.equal(ok.status, 200); assert.equal(pushes.length, 1);
  } finally { globalThis.fetch = realFetch; }
});
