import { test } from "node:test";
import assert from "node:assert/strict";
import { awdbFetch, AWDB_WAITS_MS } from "../scripts/season/awdb-fetch.js";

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
