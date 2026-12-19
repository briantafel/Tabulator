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
