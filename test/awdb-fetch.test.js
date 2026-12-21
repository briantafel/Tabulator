import { test } from "node:test";
import assert from "node:assert/strict";
import { awdbFetch, awdbGet, awdbBudget, awdbSummaryText, writeAwdbSummary, AWDB_SLOW_ATTEMPT_MS, AWDB_WAITS_MS, MAX_REFUSED_IN_A_ROW, TOTAL_BUDGET_MS } from "../scripts/season/awdb-fetch.js";

const seq = (...st) => { let i = 0; const calls = []; return { calls, fetchText: async (u) => { calls.push(u); return { status: st[Math.min(i++, st.length - 1)], text: "x" }; } }; };

test("403 then 200: waits 30 s, succeeds, and the refusal was logged", async () => {
  const f = seq(403, 200); const naps = []; const logs = [];
  const r = await awdbFetch("https://x/y?a=1", { ...f, sleep: async (ms) => { naps.push(ms); }, log: (s) => logs.push(s) });
  assert.equal(r.status, 200);
  assert.deepEqual(naps, [AWDB_WAITS_MS[0]]);
  assert.match(logs[0], /^AWDB attempt 1\/3 y: HTTP 403 in [\d.]+ s, \d+ bytes$/);
  assert.match(logs[1], /^::warning::AWDB answered HTTP 403/);
  assert.match(logs[2], /^AWDB attempt 2\/3 y: HTTP 200 /);
});

test("persistent 403 is returned (so the caller fails loudly) after 3 tries", async () => {
  const f = seq(403); const naps = [];
  const r = await awdbFetch("https://x/y", { ...f, sleep: async (ms) => { naps.push(ms); }, log: () => {} });
  assert.equal(r.status, 403);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(naps, AWDB_WAITS_MS);
});

test("404 and 200 are final at once", async () => {
  for (const code of [200, 404]) { const f = seq(code); await awdbFetch("u", { ...f, sleep: async () => { throw new Error("no wait"); }, log: () => {} }); assert.equal(f.calls.length, 1); }
});

test("a thrown network fault is retried, then rethrown loudly", async () => {
  let n = 0; const logs = [];
  await assert.rejects(awdbFetch("https://x/y", { fetchText: async () => { n++; throw new Error("fetch failed (UND_ERR_CONNECT_TIMEOUT)"); }, sleep: async () => {}, log: (s) => logs.push(s) }), /CONNECT_TIMEOUT/);
  assert.equal(n, 3);
  assert.equal(logs.filter((l) => l.startsWith("::warning::")).length, 3);
  assert.equal(logs.filter((l) => /^AWDB attempt \d\/3 y: failed/.test(l)).length, 3, "every attempt gets its own line");
  let m = 0;
  const r = await awdbFetch("u", { fetchText: async () => { if (m++ === 0) throw new Error("boom"); return { status: 200, text: "" }; }, sleep: async () => {}, log: () => {} });
  assert.equal(r.status, 200);
});

test("budget: gives up after N refused chunks in a row, and a success resets the count", () => {
  const b = awdbBudget();
  for (let i = 0; i < MAX_REFUSED_IN_A_ROW - 1; i++) { b.check(); b.record(false); }
  b.check(); b.record(true); // reset
  for (let i = 0; i < MAX_REFUSED_IN_A_ROW; i++) { b.check(); b.record(false); }
  assert.throws(() => b.check(), /refused \d+ data chunks in a row/);
});

test("budget: gives up when wall-clock is spent, well under the 15-minute job timeout", () => {
  let t = 0; const b = awdbBudget({ now: () => t });
  b.check(); t = TOTAL_BUDGET_MS; b.check(); t = TOTAL_BUDGET_MS + 1;
  assert.throws(() => b.check(), /budget/);
  assert.ok(TOTAL_BUDGET_MS + 2 * 120_000 < 15 * 60_000, "budget + one more refused chunk must still end before the job timeout");
});

test("simulated build loop: 45 chunks all refused ends in 3 chunks (about 6 min of backoff), not 45", async () => {
  const f = seq(403); let waited = 0; const b = awdbBudget(); let chunks = 0, err;
  try {
    for (let i = 0; i < 45; i++) {
      b.check(); chunks++;
      const r = await awdbFetch("https://x/data", { ...f, sleep: async (ms) => { waited += ms; }, log: () => {} });
      b.record(r.status === 200);
    }
  } catch (e) { err = e; }
  assert.equal(chunks, MAX_REFUSED_IN_A_ROW);
  assert.match(err.message, /giving up early/);
  assert.ok(waited <= MAX_REFUSED_IN_A_ROW * 120_000 && waited < 15 * 60_000);
});

/* 2026-12-19 review: slow paths past the 15-minute job limit. Real fetchText against local servers that stall or answer 429. */
import { createServer } from "node:http";
import { AWDB_ATTEMPT_CAP_MS, AWDB_STALL_MS, AWDB_WORST_CASE_MS } from "../scripts/season/awdb-fetch.js";
const serve = (handler) => new Promise((res) => { const hits = []; const srv = createServer((q, r) => { hits.push(Date.now()); handler(q, r); }); srv.listen(0, "127.0.0.1", () => res({ srv, hits, url: `http://127.0.0.1:${srv.address().port}/x` })); });

test("worst case for ONE request: the cap alone would be 570 s, but the shared 375 s budget always cuts it, so it ends under the 9-minute build step and the 15-minute job limit", () => {
  assert.equal(AWDB_ATTEMPT_CAP_MS, 150_000);
  assert.equal(AWDB_WORST_CASE_MS, 3 * AWDB_ATTEMPT_CAP_MS + 120_000);
  assert.ok(AWDB_WORST_CASE_MS > TOTAL_BUDGET_MS, "uncapped it would not fit: the budget is what bounds it (asserted on a fake clock in season-phases.test.js)");
  assert.ok(TOTAL_BUDGET_MS + 120_000 + 15_000 === 510_000 && 510_000 < 9 * 60_000 && 9 + 2 + 1 + 1 + 1 + 1 === 15);
});

test("a stalled connection (no answer at all) is cut off per attempt, 3 tries, then throws; no sleep longer than the planned pauses", async () => {
  const { srv, hits, url } = await serve(() => { /* never answers */ });
  const naps = []; const t0 = Date.now();
  try {
    await assert.rejects(awdbFetch(url, { timeoutMs: 150, sleep: async (ms) => { naps.push(ms); }, log: () => {} }), /fetch failed|timeout|abort/i);
  } finally { srv.closeAllConnections?.(); srv.close(); }
  assert.equal(hits.length, 3);
  assert.deepEqual(naps, AWDB_WAITS_MS);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test("a body that stalls half-way is cut off too", async () => {
  const { srv, hits, url } = await serve((q, r) => { r.writeHead(200, { "Content-Length": "1000" }); r.write("abc"); /* then nothing */ });
  const t0 = Date.now();
  try { await assert.rejects(awdbFetch(url, { timeoutMs: 150, sleep: async () => {}, log: () => {} })); } finally { srv.closeAllConnections?.(); srv.close(); }
  assert.equal(hits.length, 3);
  assert.ok(Date.now() - t0 < 3000);
});

test("HTTP 429 is paced by awdbFetch's 30 s / 90 s pauses only: fetchText no longer sleeps 60 s + 120 s itself", async () => {
  const { srv, hits, url } = await serve((q, r) => { r.writeHead(429); r.end("slow down"); });
  const naps = []; const t0 = Date.now();
  try { await assert.rejects(awdbFetch(url, { sleep: async (ms) => { naps.push(ms); }, log: () => {} }), /429/); } finally { srv.close(); }
  assert.equal(hits.length, 3);
  assert.deepEqual(naps, AWDB_WAITS_MS);
  assert.ok(Date.now() - t0 < 2000, "no hidden real sleep inside fetchText (it would take minutes)");
});

test("the getter is asked for an explicit timeout and no inner retries", async () => {
  const seen = [];
  await awdbFetch("https://x/y", { fetchText: async (u, o) => { seen.push(o); return { status: 200, text: "" }; }, sleep: async () => {}, log: () => {} });
  assert.deepEqual(seen, [{ timeoutMs: AWDB_ATTEMPT_CAP_MS, retries: 0 }]);
});

test("season.yml: the issue step runs on failure() || cancelled(); build and commit steps have their own limits under the job limit", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const wf = parse(readFileSync(new URL("../.github/workflows/season.yml", import.meta.url), "utf8")).jobs.season;
  const byName = (re) => wf.steps.find((s) => re.test(s.name ?? ""));
  assert.match(byName(/Open an issue/).if, /^failure\(\) \|\| cancelled\(\) \|\| steps\.build\.outputs\.degraded != ''/);
  assert.ok(byName(/Build public/)["timeout-minutes"] && byName(/Commit season/)["timeout-minutes"]);
  // (the step limits now sum to 15 = the job limit on purpose: build 9 (was 11) + commit 2 + redeploy 1 + issue 1. Steps are skipped after a
  // failure, so the longest REAL chains are asserted in test/season-phases.test.js instead of the plain sum.)
  assert.equal(wf["timeout-minutes"], 15);
  assert.equal(wf.steps.filter((s) => !s["timeout-minutes"] && s.run).length, 0, "every run step has its own limit");
});

/* 2026-12-20: stall detection and the slow-but-healthy path, on the REAL getter against local servers (short times). */
test("awdbGet: a slow steady answer (first byte late, then bytes every 60 ms for ~400 ms) succeeds under a 150 ms stall limit", async () => {
  const { srv, url } = await serve((q, r) => { setTimeout(() => {
    r.writeHead(200); let n = 0; const iv = setInterval(() => { r.write("0123456789"); if (++n === 7) { clearInterval(iv); r.end(); } }, 60);
  }, 300); });   // 300 ms before the first byte is longer than the stall limit: waiting for AWDB to compute is not a stall
  try {
    const r = await awdbGet(url, { timeoutMs: 3000, stallMs: 150 });
    assert.equal(r.status, 200); assert.equal(r.bytes, 70); assert.equal(r.text.length, 70);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test("awdbGet: bytes that stop mid-body abort after the stall limit, long before the attempt cap", async () => {
  const { srv, url } = await serve((q, r) => { r.writeHead(200, { "Content-Length": "1000" }); r.write("abc"); });
  const t0 = Date.now();
  try { await assert.rejects(awdbGet(url, { timeoutMs: 5000, stallMs: 150 }), /stalled: no bytes/); } finally { srv.closeAllConnections?.(); srv.close(); }
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

test("awdbGet: no byte at all is bounded by the attempt cap, not left to undici's 300 s", async () => {
  const { srv, url } = await serve(() => {});
  const t0 = Date.now();
  try { await assert.rejects(awdbGet(url, { timeoutMs: 200, stallMs: 100 }), /timeout: no complete answer/); } finally { srv.closeAllConnections?.(); srv.close(); }
  assert.ok(Date.now() - t0 < 1500);
});

test("awdbGet: same answers as fetchText with retries 0: 404 is returned, 429 and 5xx throw", async () => {
  for (const [code, want] of [[404, null], [429, /429/], [503, /HTTP 503/]]) {
    const { srv, url } = await serve((q, r) => { r.writeHead(code); r.end("no"); });
    try { if (!want) assert.equal((await awdbGet(url, { timeoutMs: 2000 })).status, 404); else await assert.rejects(awdbGet(url, { timeoutMs: 2000 }), want); } finally { srv.close(); }
  }
  assert.equal(AWDB_STALL_MS, 45_000);
});

test("every attempt is one log line and the step summary shows the slowest attempt and the retries", async () => {
  let t = 0; const b = awdbBudget({ now: () => t }); const logs = [];
  const answers = [{ status: 200, ms: 51_000, text: "a".repeat(10) }, { status: 403, ms: 2_000, text: "no" }, { status: 200, ms: 88_000, text: "b".repeat(20) }];
  let i = 0;
  const io = { budget: b, log: (s) => logs.push(s), sleep: async (ms) => { t += ms; }, fetchText: async () => { const a = answers[i++]; t += a.ms; return { status: a.status, text: a.text }; } };
  await awdbFetch("https://x/stations?q=1", { ...io, label: "stations" });
  await awdbFetch("https://x/data?q=1", { ...io, label: "chunk 0" });
  assert.deepEqual(logs.filter((l) => l.startsWith("AWDB attempt")), [
    "AWDB attempt 1/3 stations: HTTP 200 in 51.0 s, 10 bytes",
    "AWDB attempt 1/3 chunk 0: HTTP 403 in 2.0 s, 2 bytes",
    "AWDB attempt 2/3 chunk 0: HTTP 200 in 88.0 s, 20 bytes",
  ]);
  const text = awdbSummaryText(b);
  assert.match(text, /attempts: 3, retries: 1, not-200 or failed attempts: 1/);
  assert.match(text, /slowest attempt: 88\.0 s \(chunk 0, attempt 2, HTTP 200\)/);
  const out = []; writeAwdbSummary(b, "/x/summary", (f, tx) => out.push([f, tx]));
  assert.equal(out.length, 1); assert.equal(out[0][0], "/x/summary");
  const out2 = []; writeAwdbSummary(b, "", (f) => out2.push(f)); assert.equal(out2.length, 0, "no file, no write");
});

test("slow AWDB attempt (> 120 s): a ::warning annotation and a SLOW line in the step summary; a 119 s attempt stays quiet", () => {
  const mk = (ms) => { const b = awdbBudget({ now: () => 0, totalMs: 375_000 }); b.note({ label: "chunk 1", attempt: 1, ms, bytes: 5, outcome: "HTTP 200" }); b.note({ label: "stations", attempt: 1, ms: 3000, bytes: 5, outcome: "HTTP 200" }); return b; };
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(" "));
  const out = [];
  try { writeAwdbSummary(mk(121_000), "/x/summary", (f, tx) => out.push(tx)); writeAwdbSummary(mk(119_000), "/x/summary", (f, tx) => out.push(tx)); } finally { console.log = orig; }
  const warns = logs.filter((l) => l.startsWith("::warning"));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /^::warning title=AWDB slow::slowest AWDB attempt took 121\.0 s \(chunk 1/);
  assert.match(out[0], /- SLOW AWDB: the slowest attempt took 121\.0 s, over 120 s \(chunk 1\)/);
  assert.doesNotMatch(out[1], /SLOW AWDB/);
  assert.equal(AWDB_SLOW_ATTEMPT_MS, 120_000);
  assert.match(awdbSummaryText(mk(150_000)), /SLOW AWDB/);   // the failed-at-the-cap case too
});
