import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchPage, retryAfterMs, classifyStatus, ScrapeError } from "../scripts/scrape.js";

const res = (status, body = "", headers = {}) => ({
  ok: status >= 200 && status < 300, status, text: async () => body,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
});
const script = (...steps) => {
  const calls = [];
  return { calls, fetch: async (url) => { calls.push(url); const s = steps[Math.min(calls.length - 1, steps.length - 1)]; if (s instanceof Error) throw s; return s; } };
};
const naps = () => { const w = []; return { w, sleep: async (ms) => { w.push(ms); } }; };

test("403 is access-denied, quotes the URL, and is NOT retried", async () => {
  const f = script(res(403)); const n = naps();
  await assert.rejects(fetchPage("Vail", "mid", { fetch: f.fetch, sleep: n.sleep }), (e) => {
    assert.ok(e instanceof ScrapeError);
    assert.equal(e.kind, "access-denied");
    assert.equal(e.status, 403);
    assert.match(e.message, /https:\/\/www\.snow-forecast\.com\/resorts\/Vail\/6day\/mid/);
    return true;
  });
  assert.equal(f.calls.length, 1);
  assert.equal(n.w.length, 0);
});

test("404 is not-found with the slug hint, not retried", async () => {
  const f = script(res(404));
  await assert.rejects(fetchPage("Nope", "mid", { fetch: f.fetch, sleep: naps().sleep }), (e) => e.kind === "not-found" && /renamed/.test(e.message));
  assert.equal(f.calls.length, 1);
});

test("429 honours Retry-After, then succeeds", async () => {
  const f = script(res(429, "", { "retry-after": "30" }), res(200, "<html>ok</html>")); const n = naps();
  assert.equal(await fetchPage("Vail", "mid", { fetch: f.fetch, sleep: n.sleep }), "<html>ok</html>");
  assert.equal(f.calls.length, 2);
  assert.ok(n.w[0] >= 30000);
});

test("Retry-After is capped so a huge value cannot stall the run", async () => {
  const f = script(res(429, "", { "retry-after": "99999" }), res(200, "x")); const n = naps();
  await fetchPage("Vail", "mid", { fetch: f.fetch, sleep: n.sleep });
  assert.equal(n.w[0], 120000);
});

test("5xx retries a bounded number of times, then reports server-error", async () => {
  const f = script(res(503)); const n = naps();
  await assert.rejects(fetchPage("Vail", "mid", { fetch: f.fetch, sleep: n.sleep }), (e) => e.kind === "server-error" && e.status === 503);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(n.w, [3000, 6000]);
});

test("network faults retry then classify as network", async () => {
  const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const f = script(err); const n = naps();
  await assert.rejects(fetchPage("Vail", "mid", { fetch: f.fetch, sleep: n.sleep }), (e) => e.kind === "network" && /ECONNRESET/.test(e.message));
  assert.equal(f.calls.length, 3);
});

test("retryAfterMs parses seconds, dates, junk", () => {
  assert.equal(retryAfterMs("5"), 5000);
  assert.equal(retryAfterMs("Thu, 01 Jan 2026 00:00:10 GMT", Date.parse("2026-01-01T00:00:00Z")), 10000);
  assert.equal(retryAfterMs("soon"), null);
  assert.equal(retryAfterMs(null), null);
});

test("classifyStatus", () => {
  assert.equal(classifyStatus(401), "access-denied");
  assert.equal(classifyStatus(403), "access-denied");
  assert.equal(classifyStatus(404), "not-found");
  assert.equal(classifyStatus(429), "rate-limited");
  assert.equal(classifyStatus(502), "server-error");
});

test("a wall of 403s aborts early, exits non-zero, writes nothing (no zeros)", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/scrape-`);
  const before = existsSync(new URL("../public/forecast.json", import.meta.url)) ? readFileSync(new URL("../public/forecast.json", import.meta.url), "utf8") : null;
  const r = spawnSync(process.execPath, ["--import", new URL("./fixtures/stub-403.mjs", import.meta.url).pathname, new URL("../scripts/scrape.js", import.meta.url).pathname],
    { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: `${dir}/summary.md`, RUNNER_TEMP: dir } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /5 consecutive access-denied/);
  assert.equal((r.stderr.match(/✗/g) || []).length, 5, "stops after 5, not all resorts");
  const summary = readFileSync(`${dir}/summary.md`, "utf8");
  assert.match(summary, /access-denied \| 5/);
  assert.match(summary, /snow-forecast\.com\/resorts\//);
  const after = before === null ? null : readFileSync(new URL("../public/forecast.json", import.meta.url), "utf8");
  assert.equal(after, before, "forecast.json untouched");
});
