import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchRetry, FetchError } from "../scripts/archive/fetch-retry.js";

const URL_ = "https://api.weather.gc.ca/collections/swob-realtime/items?f=json";
const ok = (body) => ({ ok: true, status: 200, text: async () => body, headers: new Headers() });
const bad = (status, headers = {}) => ({ ok: false, status, text: async () => "", headers: new Headers(headers) });
const script = (...steps) => { let i = 0; const f = async () => { const s = steps[Math.min(i++, steps.length - 1)]; if (s instanceof Error) throw s; return s; }; f.calls = () => i; return f; };
const timeoutErr = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const run = (fetchImpl, opts = {}) => { const slept = []; return fetchRetry(URL_, { fetchImpl, sleep: async (ms) => slept.push(ms), rand: () => 0.5, ...opts }).then((r) => ({ r, slept }), (e) => Promise.reject(Object.assign(e, { slept })));  };

test("timeout then success: recovered, counted, one backoff with jitter", async () => {
  const stats = {};
  const { r, slept } = await run(script(timeoutErr(), ok("{}")), { json: true, stats });
  assert.deepEqual(r.json, {});
  assert.deepEqual(stats, { retries: 1, network: 1, recovered: 1 });
  assert.deepEqual(slept, [2000 + 0.5 * 2000]);
});

test("persistent network failure: transient FetchError, 3 attempts, counted as gave_up", async () => {
  const stats = {};
  await assert.rejects(run(script(new TypeError("fetch failed")), { stats }), (e) => e instanceof FetchError && e.kind === "network" && e.transient && e.attempts === 3);
  assert.equal(stats.gave_up, 1);
});

test("5xx is transient and retried with doubling backoff", async () => {
  const f = script(bad(503), bad(502), ok("x"));
  const { r, slept } = await run(f);
  assert.equal(r.text, "x");
  assert.deepEqual(slept, [3000, 5000]);
  await assert.rejects(run(script(bad(500))), (e) => e.kind === "5xx" && e.transient && e.status === 500);
});

test("404 and other 4xx are permanent: one attempt, never retried", async () => {
  for (const [code, kind] of [[404, "404"], [400, "4xx"], [403, "4xx"]]) {
    const f = script(bad(code));
    await assert.rejects(run(f), (e) => e.kind === kind && !e.transient);
    assert.equal(f.calls(), 1);
  }
});

test("429 honours Retry-After, capped", async () => {
  const { r, slept } = await run(script(bad(429, { "retry-after": "500" }), ok("x")));
  assert.equal(r.text, "x");
  assert.deepEqual(slept, [20000 + 1000]);
});

test("a 200 whose body is not JSON is retried as bad-body, then fails transient", async () => {
  const { r } = await run(script(ok("<html>"), ok('{"a":1}')), { json: true });
  assert.deepEqual(r.json, { a: 1 });
  await assert.rejects(run(script(ok("<html>")), { json: true }), (e) => e.kind === "bad-body" && e.transient);
});

test("total time per request is bounded", async () => {
  let t = 0;
  const f = script(timeoutErr());
  await assert.rejects(fetchRetry(URL_, { fetchImpl: f, policy: { tries: 10, timeoutMs: 20000, maxTotalMs: 60000 }, sleep: async (ms) => { t += ms + 20000; }, rand: () => 0, now: () => t }), (e) => e.transient);
  assert.ok(f.calls() < 5 && t <= 60000 + 20000);
});
