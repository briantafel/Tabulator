import { test } from "node:test";
import assert from "node:assert/strict";
import { awdbFetch, awdbBudget, AWDB_WAITS_MS, MAX_REFUSED_IN_A_ROW, TOTAL_BUDGET_MS } from "../scripts/season/awdb-fetch.js";

const seq = (...st) => { let i = 0; const calls = []; return { calls, fetchText: async (u) => { calls.push(u); return { status: st[Math.min(i++, st.length - 1)], text: "x" }; } }; };

test("403 then 200: waits 30 s, succeeds, and the refusal was logged", async () => {
  const f = seq(403, 200); const naps = []; const logs = [];
  const r = await awdbFetch("https://x/y?a=1", { ...f, sleep: async (ms) => { naps.push(ms); }, log: (s) => logs.push(s) });
  assert.equal(r.status, 200);
  assert.deepEqual(naps, [AWDB_WAITS_MS[0]]);
  assert.match(logs[0], /^::warning::AWDB answered HTTP 403/);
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
  assert.equal(logs.length, 3);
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
import { AWDB_TIMEOUT_MS, AWDB_WORST_CASE_MS } from "../scripts/season/awdb-fetch.js";
const serve = (handler) => new Promise((res) => { const hits = []; const srv = createServer((q, r) => { hits.push(Date.now()); handler(q, r); }); srv.listen(0, "127.0.0.1", () => res({ srv, hits, url: `http://127.0.0.1:${srv.address().port}/x` })); });

test("worst case for ONE request is far under the 9-minute budget and the 15-minute job limit", () => {
  assert.equal(AWDB_WORST_CASE_MS, 3 * AWDB_TIMEOUT_MS + 120_000);
  assert.ok(AWDB_WORST_CASE_MS <= 5 * 60_000, `${AWDB_WORST_CASE_MS} ms`);
  assert.ok(TOTAL_BUDGET_MS + AWDB_WORST_CASE_MS < 15 * 60_000, "budget spent + one last slow chunk still ends before the job limit");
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

test("the real fetchText is asked for an explicit timeout and no inner retries", async () => {
  const seen = [];
  await awdbFetch("https://x/y", { fetchText: async (u, o) => { seen.push(o); return { status: 200, text: "" }; }, sleep: async () => {}, log: () => {} });
  assert.deepEqual(seen, [{ timeoutMs: AWDB_TIMEOUT_MS, retries: 0 }]);
});

test("season.yml: the issue step runs on failure() || cancelled(); build and commit steps have their own limits under the job limit", async () => {
  const { readFileSync } = await import("node:fs");
  const { parse } = await import("yaml");
  const wf = parse(readFileSync(new URL("../.github/workflows/season.yml", import.meta.url), "utf8")).jobs.season;
  const byName = (re) => wf.steps.find((s) => re.test(s.name ?? ""));
  assert.match(byName(/Open an issue/).if, /^\(failure\(\) \|\| cancelled\(\) \|\| steps\.build\.outputs\.degraded != ''\)/);
  assert.ok(byName(/Build public/)["timeout-minutes"] && byName(/Commit season/)["timeout-minutes"]);
  // (the step limits now sum to 15 = the job limit on purpose: build 9 (was 11) + commit 2 + redeploy 1 + issue 1. Steps are skipped after a
  // failure, so the longest REAL chains are asserted in test/season-phases.test.js instead of the plain sum.)
  assert.equal(wf["timeout-minutes"], 15);
  assert.equal(wf.steps.filter((s) => !s["timeout-minutes"] && s.run).length, 0, "every run step has its own limit");
});
