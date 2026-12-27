import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ifs9ToRows, run, markerExists, runKey, SOURCE, MODEL, FLAG } from "../scripts/archive/om-ifs9.js";
import { MODELS } from "../scripts/archive/om-forecast.js";

const NOW = Date.parse("2026-12-22T14:00:00Z");
const meta = (init = "2026-12-22T06:00:00Z", avail = "2026-12-22T12:30:00Z") =>
  ({ last_run_initialisation_time: Date.parse(init) / 1000, last_run_availability_time: Date.parse(avail) / 1000 });
const body = (over = {}) => {
  const time = Array.from({ length: 30 }, (_, i) => new Date(Date.parse("2026-12-22T00:00Z") + i * 3600e3).toISOString().slice(0, 16));
  return { latitude: 40.6, longitude: -111.64, hourly_units: { precipitation: "mm", temperature_2m: "°C" },
    hourly: { time, precipitation: time.map((_, i) => (i > 24 ? null : 0.5)), temperature_2m: time.map((_, i) => (i > 24 ? null : -5)) }, ...over };
};
const resorts = [{ id: "alta", latlon: [40.6, -111.6] }, { id: "far", latlon: [46, 7], archiveOnly: true }];
const timing = { gapMs: 0, pauseMs: 0, retryDelayMs: 0 };
const fake = ({ metas = [meta()], reply = () => ({ status: 200, text: JSON.stringify(body()) }) } = {}) => {
  const seen = [];
  let m = 0;
  const impl = async (url) => {
    seen.push(url);
    if (url.includes("meta.json")) return { status: 200, text: JSON.stringify(metas[Math.min(m++, metas.length - 1)]) };
    return reply(url);
  };
  return { impl, seen };
};
const go = async (opts = {}, f = fake()) => {
  const out = mkdtempSync(join(tmpdir(), "ifs9-"));
  const r = await run(out, { flags: { [FLAG]: "on" }, resorts, elevations: { alta: 2900 }, env: {}, fetchImpl: f.impl,
    hasMarker: () => false, log: () => {}, now: () => NOW, timing, ...opts });
  const p = `${out}/rows/${SOURCE}.ndjson.gz`;
  const rows = existsSync(p) ? gunzipSync(readFileSync(p)).toString().split("\n").filter(Boolean).map(JSON.parse) : [];
  return { ...r, rows, out, seen: f.seen };
};

test("rows: own source and model, 6-hour blocks plus hourly temp; empty hours are no row, never zero", () => {
  const rows = ifs9ToRows(body(), { resort: resorts[0], elevation: 2900, fetchedAt: "2026-12-22T14:00:00.000Z", runId: "r" });
  assert.ok(rows.every((r) => r.source === SOURCE && r.model === MODEL && r.tier === "mid" && r.elevation_m === 2900));
  assert.deepEqual(rows.filter((r) => r.variable === "precip").map((r) => r.value), [3, 3, 3, 3]); // hours 1-24; 25+ are empty
  assert.equal(rows.filter((r) => r.variable === "temp").length, 25);
  assert.ok(!rows.some((r) => r.value === 0));
});

test("a response without both variables in their units is refused", () => {
  const ctx = { resort: resorts[0], fetchedAt: "2026-12-22T14:00:00.000Z" };
  assert.throws(() => ifs9ToRows(body({ hourly_units: { precipitation: "inch", temperature_2m: "°C" } }), ctx), /precipitation/);
  const b = body(); delete b.hourly.temperature_2m;
  assert.throws(() => ifs9ToRows(b, ctx), /temperature_2m/);
});

test("a whole pass: every resort incl. archiveOnly, run label, marker allowed", async () => {
  const r = await go();
  assert.equal(r.code, 0);
  assert.deepEqual(r.outputs, { collected: "true", complete: "true", run_key: "2026122206" });
  assert.deepEqual([...new Set(r.rows.map((x) => x.resort_id))], ["alta", "far"]);
  assert.ok(r.rows.every((x) => x.period_label === "latest_run=2026-12-22T06Z"));
  assert.ok(r.seen.filter((u) => u.includes("/v1/forecast")).every((u) => u.includes("models=ecmwf_ifs&") && u.includes("forecast_days=16")));
});

test("skips without fetching forecasts: marker present, run not settled, switch off", async () => {
  for (const [opts, f, why] of [[{ hasMarker: () => true }, fake(), /already archived/],
    [{}, fake({ metas: [meta("2026-12-22T06:00Z", "2026-12-22T13:55Z")] }), /under 10 min/],
    [{ flags: {} }, fake(), /switch/]]) {
    const r = await go(opts, f);
    assert.equal(r.code, 0);
    assert.equal(r.outputs.collected, "false");
    assert.match(r.message, why);
    assert.ok(!r.seen.some((u) => u.includes("/v1/forecast")));
  }
});

test("a stalled or dead model feed fails", async () => {
  await assert.rejects(go({}, fake({ metas: [meta("2026-12-20T00:00Z", "2026-12-20T06:00Z")] })), /stalled/);
});

test("run changed during the pass: rows kept unlabelled, no marker", async () => {
  const r = await go({}, fake({ metas: [meta(), meta("2026-12-22T12:00Z")] }));
  assert.equal(r.outputs.complete, "false");
  assert.ok(r.rows.length > 0 && r.rows.every((x) => x.period_label === null));
});

test("a short pass fails loudly, keeps what it has and allows no marker", async () => {
  const r = await go({}, fake({ reply: (u) => (u.includes("latitude=46") ? { status: 500, text: "boom" } : { status: 200, text: JSON.stringify(body()) }) }));
  assert.equal(r.code, 1);
  assert.equal(r.outputs.complete, "false");
  assert.equal(r.outputs.collected, "true");
  assert.match(r.message, /far: HTTP 500/);
});

test("a rate limit stops the pass", async () => {
  const f = fake({ reply: () => { throw Object.assign(new Error("HTTP 429 (rate limited)"), { rateLimited: true }); } });
  const r = await go({}, f);
  assert.equal(r.code, 1);
  assert.equal(f.seen.filter((u) => u.includes("/v1/forecast")).length, 1);
});

test("done marker: a missing key is false, a broken listing throws", () => {
  const key = runKey(meta());
  assert.equal(markerExists(key, { env: {}, exec: () => `2026-12-22 1 ${key}.json\n` }), true);
  assert.equal(markerExists(key, { env: {}, exec: () => { throw Object.assign(new Error("x"), { status: 1, stderr: "", stdout: "" }); } }), false);
  assert.throws(() => markerExists(key, { env: {}, exec: () => { throw Object.assign(new Error("x"), { status: 255, stderr: "AccessDenied" }); } }), /AccessDenied/);
});

/* Archive only until a pre-registered test: nothing that scores, blends or draws may name this source or model. When that
   test is approved, this is the test to change, on purpose. */
test("no reader of the archive asks for open-meteo-ifs9 or ecmwf_ifs", () => {
  const root = new URL("..", import.meta.url).pathname;
  const walk = (d) => readdirSync(join(root, d), { withFileTypes: true }).flatMap((e) => (e.name === "__pycache__" ? [] :
    e.isDirectory() ? walk(join(d, e.name)) : /\.(js|jsx|mjs|py|sh)$/.test(e.name) ? [join(d, e.name)] : []));
  const files = ["scripts", "src", "workers"].flatMap(walk).filter((f) => !["scripts/archive/om-ifs9.js", "src/lib/flags.js", "workers/scheduler/index.js", "scripts/ops/cancelled-runs.js",
    "scripts/ops/health-registry.mjs"].includes(f));   // the health check lists file names and sizes there, never rows
  const bad = files.filter((f) => /ifs9|ecmwf_ifs(?![0-9_])/i.test(readFileSync(join(root, f), "utf8")));
  assert.deepEqual(bad, []);
  assert.ok(!MODELS.includes(MODEL), "om-forecast.js (the blend's inputs) must not fetch it");
});
