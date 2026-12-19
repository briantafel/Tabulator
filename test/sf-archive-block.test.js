import { test } from "node:test";
import assert from "node:assert/strict";
import { collect, BLOCK_ABORT_AFTER } from "../scripts/archive/snow-forecast.js";

const resorts = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, slugs: [`Slug${i}`], tz: "America/Denver" }));
const sink = { rows: [], write(r) { this.rows.push(r); } };
const logs = [];
const base = () => ({ resorts, sink, rawDir: "/tmp/sf-test-raw", fetchedAt: "2026-12-19T06:45:00Z", runId: "t", log: (s) => logs.push(s) });

test("a wall of 403s stops the source, says refused, and writes no rows", async () => {
  let calls = 0;
  const io = { fetchText: async () => { calls++; return { status: 403, text: "no" }; }, sleep: async () => {} };
  const r = await collect({ ...base(), io });
  assert.equal(calls, BLOCK_ABORT_AFTER);
  assert.equal(r.ok, false);
  assert.equal(r.attempt.status, "refused");
  assert.equal(r.attempt.httpStatuses[403], BLOCK_ABORT_AFTER);
  assert.equal(r.attempt.pagesTotal, 30);
  assert.equal(r.attempt.pagesTried, BLOCK_ABORT_AFTER);
  assert.match(r.attempt.refused, /address is being refused/);
  assert.equal(sink.rows.length, 0); // never zeros for missing data
});

test("an isolated 403 is a failed page, not a block", async () => {
  let calls = 0;
  const io = { fetchText: async () => { calls++; return calls === 2 ? { status: 403, text: "" } : { status: 500, text: "" }; }, sleep: async () => {} };
  const r = await collect({ ...base(), io });
  assert.equal(r.attempt.status, "failed");
  assert.equal(calls, 30);
  assert.equal(r.ok, false);
});

test("network faults are counted as network, not as a block", async () => {
  const io = { fetchText: async () => { throw new Error("fetch failed (ECONNRESET)"); }, sleep: async () => {} };
  const r = await collect({ ...base(), io });
  assert.equal(r.attempt.httpStatuses.network, 30);
  assert.equal(r.attempt.status, "failed");
});
