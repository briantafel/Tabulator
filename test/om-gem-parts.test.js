import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { partToRows, run, markerExists, mustCover, HRDPS_SOUTH_OF_45, markerKey, countTries, triesPrefix, MAX_TRIES, sourceOf, PARTS, FLAG } from "../scripts/archive/om-gem-parts.js";
import { MODELS, HOURLY, URL_BASE } from "../scripts/archive/om-forecast.js";
import { coordsOf } from "../scripts/archive/common.js";

/* Reply shapes as captured from the live API on 2026-12-27 (probe run 52181052028): a model asked alone returns series
 * WITHOUT a model suffix; a point outside a regional model's domain is HTTP 400 with this body; hours past the model's
 * horizon are null. */
const NOW = Date.parse("2026-12-27T14:00:00Z");
const OUTSIDE = { status: 400, text: '{"error":true,"reason":"No data is available for this location"}' };
const meta = (init = "2026-12-27T06:00:00Z", avail = "2026-12-27T11:00:00Z") =>
  ({ last_run_initialisation_time: Date.parse(init) / 1000, last_run_availability_time: Date.parse(avail) / 1000 });
const body = (over = {}) => {
  const time = Array.from({ length: 30 }, (_, i) => new Date(Date.parse("2026-12-27T00:00Z") + i * 3600e3).toISOString().slice(0, 16));
  return { latitude: 50.05, longitude: -122.95, hourly_units: { time: "iso8601", precipitation: "mm", temperature_2m: "°C" },
    hourly: { time, precipitation: time.map((_, i) => (i > 26 ? null : i === 3 ? 0 : 0.5)), temperature_2m: time.map((_, i) => (i > 26 ? null : -5)) }, ...over };
};
const resorts = [{ id: "whistler", latlon: [50.06, -122.95] }, { id: "chamonix", latlon: [45.92, 6.87] }, { id: "old", latlon: [46, 7], archiveOnly: true }];
const timing = { gapMs: 0, pauseMs: 0, retryDelayMs: 0 };
const modelOf = (url) => new URL(url).searchParams.get("models");
const isChamonix = (url) => new URL(url).searchParams.get("latitude") === "45.92";
/** Live-like fake: chamonix is outside both regional models. `over(url)` may answer a forecast request first. */
const fake = ({ metas = () => meta(), over = () => null } = {}) => {
  const seen = [];
  const impl = async (url) => {
    seen.push(url);
    if (url.includes("meta.json")) return { status: 200, text: JSON.stringify(metas(url, seen)) };
    return over(url) ?? (isChamonix(url) && modelOf(url) !== "gem_global" ? OUTSIDE : { status: 200, text: JSON.stringify(body()) });
  };
  return { impl, seen, asked: () => seen.filter((u) => u.includes("/v1/forecast")) };
};
const read = (p) => (existsSync(p) ? gunzipSync(readFileSync(p)).toString().split("\n").filter(Boolean).map(JSON.parse) : []);
const go = async (opts = {}, f = fake()) => {
  const out = mkdtempSync(join(tmpdir(), "gem-")), logs = [];
  const r = await run(out, { flags: { [FLAG]: "on" }, resorts, elevations: { whistler: 1650 }, env: {}, fetchImpl: f.impl,
    hasMarker: () => false, triesSoFar: () => 0, noteTry: () => {}, log: (m) => logs.push(m), now: () => NOW, timing, ...opts });
  const rows = (m) => read(`${out}/rows/${sourceOf(m)}.ndjson.gz`);
  const manifest = existsSync(`${out}/manifest.json`) ? JSON.parse(readFileSync(`${out}/manifest.json`, "utf8")) : null;
  const marked = (m) => (existsSync(`${out}/done/${m}`) ? readdirSync(`${out}/done/${m}`) : []);
  return { ...r, out, rows, manifest, marked, logs: logs.join("\n"), f };
};
const ALL = PARTS.map((p) => p.model);

test("rows: the model's own source; same blocks and temp rows as the other forecasts, plus hourly precip ending at its stamp", () => {
  const rows = partToRows(body(), { model: "gem_regional", resort: resorts[0], elevation: 1650, fetchedAt: "2026-12-27T14:00:00.000Z", runId: "r" });
  assert.ok(rows.every((r) => r.source === "open-meteo-gem_regional" && r.model === "gem_regional" && r.tier === "mid" && r.elevation_m === 1650
    && r.resort_id === "whistler" && r.issued_at === "2026-12-27T14:00:00.000Z" && r.lat === 50.05));
  const of = (v) => rows.filter((r) => r.variable === v);
  assert.equal(of("temp").length, 27);
  assert.equal(of("precip_1h").length, 27);
  // the value stamped 03:00 is the hour 02:00 -> 03:00; a forecast zero is kept as zero, a missing hour is no row
  assert.deepEqual(of("precip_1h").filter((r) => r.value === 0).map((r) => [r.valid_start, r.valid_end]), [["2026-12-27T02:00:00.000Z", "2026-12-27T03:00:00.000Z"]]);
  assert.equal(of("precip_1h").at(-1).valid_end, "2026-12-28T02:00:00.000Z");
  // whole 6 h blocks only (stamps 01-24); the part-block 25-26 is in the hourly rows alone
  assert.deepEqual(of("precip").map((r) => r.value), [2.5, 3, 3, 3]);
  assert.equal(of("temp_min").length, 4);
  assert.ok(!of("temp").some((r) => r.value == null));
});

test("a reply with suffixed, renamed or empty series is refused", () => {
  const ctx = { model: "gem_global", resort: resorts[0], fetchedAt: "2026-12-27T14:00:00.000Z" };
  assert.throws(() => partToRows(body({ hourly_units: { precipitation: "inch", temperature_2m: "°C" } }), ctx), /precipitation/);
  const b = body(); b.hourly.precipitation_gem_global = b.hourly.precipitation; delete b.hourly.precipitation;
  assert.throws(() => partToRows(b, ctx), /precipitation/);
  const e = body(); e.hourly.temperature_2m = e.hourly.time.map(() => null);
  assert.throws(() => partToRows(e, ctx), /every hour is empty/);
});

test("a whole pass: one model per request, app resorts only, outside the domain is not a failure, markers per model", async () => {
  const r = await go();
  assert.equal(r.code, 0);
  assert.equal(r.f.asked().length, 6);                                   // 3 models x 2 app resorts
  assert.ok(r.f.asked().every((u) => ALL.includes(modelOf(u)) && !u.includes("gem_seamless")));
  assert.equal(new URL(r.f.asked().find((u) => u.includes("50.06"))).searchParams.get("elevation"), "1650");
  for (const m of ALL) {
    assert.deepEqual(r.marked(m), ["2026122706.json"]);
    assert.ok(r.rows(m).every((x) => x.model === m && x.period_label === "latest_run=2026-12-27T06Z"));
  }
  assert.deepEqual([...new Set(r.rows("gem_global").map((x) => x.resort_id))], ["whistler", "chamonix"]);
  assert.deepEqual([...new Set(r.rows("gem_regional").map((x) => x.resort_id))], ["whistler"]);
  assert.deepEqual(r.manifest.sources["open-meteo-gem_regional"].outsideDomain, ["chamonix"]);
  assert.equal(r.outputs.collected, "true");
});

test("skip: a model whose run is already marked is not asked, and the log says so; the others are", async () => {
  const have = markerKey("gem_global", "2026122706");
  const r = await go({ hasMarker: (k) => k === have });
  assert.ok(!r.f.asked().some((u) => modelOf(u) === "gem_global"));
  assert.equal(r.f.asked().length, 4);
  assert.match(r.logs, /open-meteo-gem_global: skip: run 2026122706 is already archived/);
  const all = await go({ hasMarker: () => true });
  assert.equal(all.f.asked().length, 0);
  assert.equal(all.manifest, null);
  assert.deepEqual([all.outputs.collected, all.outputs.record, all.code], ["false", "false", 0]);
});

test("switch off: nothing at all is requested; a run that just became available waits", async () => {
  const off = await go({ flags: {} });
  assert.equal(off.f.seen.length, 0);
  const soon = await go({}, fake({ metas: () => meta("2026-12-27T06:00:00Z", "2026-12-27T13:55:00Z") }));
  assert.equal(soon.f.asked().length, 0);
  assert.equal(soon.code, 0);
});

test("one failing model is loud, named, unmarked, and does not stop the other two", async () => {
  const r = await go({}, fake({ over: (u) => (modelOf(u) === "gem_hrdps_continental" ? { status: 500, text: "boom" } : null) }));
  assert.equal(r.code, 1);
  assert.equal(r.manifest.sources["open-meteo-gem_hrdps_continental"].ok, false);
  assert.match(r.manifest.sources["open-meteo-gem_hrdps_continental"].failures.join(), /whistler: HTTP 500/);
  assert.deepEqual(r.marked("gem_hrdps_continental"), []);
  assert.deepEqual(r.marked("gem_regional"), ["2026122706.json"]);
  assert.ok(r.rows("gem_global").length);
  const stale = await go({}, fake({ metas: (u) => (u.includes("cmc_gem_rdps") ? meta("2026-12-20T00:00:00Z", "2026-12-20T05:00:00Z") : meta()) }));
  assert.equal(stale.code, 1);
  assert.match(stale.manifest.sources["open-meteo-gem_regional"].failures[0], /stalled feed/);
  assert.ok(stale.rows("gem_global").length);
});

test("'outside the domain' is a failure for the global model, and when it is every resort's answer", async () => {
  const g = await go({}, fake({ over: (u) => (modelOf(u) === "gem_global" ? OUTSIDE : null) }));
  assert.equal(g.code, 1);
  assert.deepEqual(g.marked("gem_global"), []);
  const none = await go({}, fake({ over: (u) => (modelOf(u) === "gem_regional" ? OUTSIDE : null) }));
  assert.equal(none.code, 1);
  assert.deepEqual(none.marked("gem_regional"), []);
  const other400 = await go({}, fake({ over: (u) => (modelOf(u) === "gem_regional" ? { status: 400, text: '{"reason":"Cannot initialize model"}' } : null) }));
  assert.equal(other400.code, 1);
});

test("a rate limit stops the whole pass without retrying", async () => {
  const over = (u) => { if (modelOf(u) !== "gem_hrdps_continental") return null; throw Object.assign(new Error("HTTP 429 (rate limited)"), { rateLimited: true }); };
  const r = await go({}, fake({ over }));
  assert.equal(r.code, 1);
  assert.equal(r.f.asked().length, 1);
  for (const m of ALL) assert.deepEqual(r.marked(m), []);
  assert.match(r.manifest.sources["open-meteo-gem_global"].failures[0], /rate limited/);
});

test("the model run changing during the pass: rows kept without a run label, no marker", async () => {
  const count = {};
  const r = await go({}, fake({ metas: (u) => { count[u] = (count[u] ?? 0) + 1; return count[u] > 1 ? meta("2026-12-27T12:00:00Z") : meta(); } }));
  assert.equal(r.code, 0);
  assert.ok(r.rows("gem_global").length && r.rows("gem_global").every((x) => x.period_label === null));
  for (const m of ALL) assert.deepEqual(r.marked(m), []);
});

test("a marker check that fails is never read as present or absent", () => {
  const env = { R2_BUCKET: "b", R2_ACCOUNT_ID: "a" };
  const key = markerKey("gem_global", "2026122706");
  assert.equal(markerExists(key, { env, exec: () => "2026-12-27 10:00:00  12 2026122706.json\n" }), true);
  assert.equal(markerExists(key, { env, exec: () => { throw Object.assign(new Error("x"), { status: 1, stdout: "", stderr: "" }); } }), false);
  assert.throws(() => markerExists(key, { env, exec: () => { throw Object.assign(new Error("x"), { status: 255, stderr: "denied" }); } }), /denied/);
});

test("a model run is asked for at most MAX_TRIES times, and each try is written before the first request", async () => {
  const store = [], f = fake({ over: (u) => (modelOf(u) === "gem_global" ? { status: 500, text: "boom" } : null) });
  const opts = { triesSoFar: (p) => store.filter((k) => k.startsWith(p)).length,
    noteTry: (k) => { if (!store.length) assert.equal(f.asked().length, 0, "written before any request"); store.push(k); },
    hasMarker: (k) => !k.includes("/gem_global/") };
  const asked = [];
  for (let i = 0; i < MAX_TRIES + 2; i++) {
    const before = f.asked().length;
    const r = await go({ ...opts, env: { GITHUB_RUN_ID: String(i) } }, f);
    asked.push(f.asked().length - before);
    if (i >= MAX_TRIES) assert.match(r.logs, /open-meteo-gem_global: skip: run 2026122706 was asked for 3 times/);
  }
  assert.equal(store.length, MAX_TRIES);
  assert.ok(asked.slice(0, MAX_TRIES).every((n) => n > 0));
  assert.deepEqual(asked.slice(MAX_TRIES), [0, 0]);
  const unwritable = await go({ noteTry: () => { throw new Error("denied"); } });
  assert.equal(unwritable.code, 1);
  assert.equal(unwritable.f.asked().length, 0);
});

test("one resort that keeps failing: green while tries remain, red on the last one", async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, latlon: [50 + i / 100, -122.95] }));
  const over = (u) => (new URL(u).searchParams.get("latitude") === "50" ? { status: 500, text: "boom" } : null);
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    const r = await go({ resorts: many, triesSoFar: () => tries }, fake({ over }));
    assert.equal(r.code, tries === MAX_TRIES - 1 ? 1 : 0, `try ${tries + 1}`);
    assert.deepEqual(r.marked("gem_global"), []);
  }
});

test("a slow model cannot spend the others' turns, and a try is charged only when requests can follow", async () => {
  let clock = NOW;
  const charged = [];
  const slow = fake({ over: (u) => { if (modelOf(u) !== "gem_hrdps_continental") return null; clock += 30 * 60e3; return { status: 500, text: "slow" }; } });
  const shared = await go({ now: () => clock, noteTry: (k) => charged.push(k), timing: { ...timing, budgetMs: 90 * 60e3 } }, slow);
  assert.deepEqual(shared.marked("gem_regional"), ["2026122706.json"]);
  assert.deepEqual(shared.marked("gem_global"), ["2026122706.json"]);
  assert.equal(charged.length, 3);

  clock = NOW; charged.length = 0;
  const overrun = fake({ over: (u) => { if (modelOf(u) !== "gem_hrdps_continental") return null; clock += 60 * 60e3; return { status: 500, text: "slow" }; } });
  const spent = await go({ now: () => clock, noteTry: (k) => charged.push(k), timing: { ...timing, budgetMs: 20 * 60e3 } }, overrun);
  assert.equal(charged.length, 1);
  assert.ok(!overrun.asked().some((u) => modelOf(u) !== "gem_hrdps_continental"));
  assert.equal(spent.code, 1);
  assert.match(spent.manifest.sources["open-meteo-gem_global"].failures[0], /not asked/);
});

test("a resort the regional model must cover is never accepted as outside its area", async () => {
  const r = await go({}, fake({ over: (u) => (modelOf(u) !== "gem_global" && !isChamonix(u) ? OUTSIDE : null) }));
  assert.equal(r.code, 1);
  for (const m of ["gem_regional", "gem_hrdps_continental"]) assert.deepEqual(r.marked(m), []);
  assert.equal(mustCover("gem_regional", { id: "palisades" }, [39.2, -120.2]), true);
  assert.equal(mustCover("gem_hrdps_continental", { id: "palisades" }, [39.2, -120.2]), false);
  assert.equal(mustCover("gem_hrdps_continental", { id: "sun-valley" }, [43.7, -114.4]), true);
  assert.equal(mustCover("gem_hrdps_continental", { id: "whistler" }, [50.1, -123]), true);
  assert.equal(mustCover("gem_regional", { id: "chamonix" }, [45.9, 6.9]), false);
  // every named resort exists, and the app resorts HRDPS may leave out are the 28 to the south
  const app = JSON.parse(text("src/data/resorts.json")).resorts.filter((x) => !x.archiveOnly);
  for (const id of HRDPS_SOUTH_OF_45) assert.ok(app.some((x) => x.id === id), id);
  const free = app.filter((x) => !mustCover("gem_hrdps_continental", x, coordsOf(x)));
  assert.equal(free.length, 28);
  assert.ok(free.every((x) => coordsOf(x)[0] < 41.5), free.map((x) => x.id).join(" "));
});

test("a try count that cannot be read is never read as zero", () => {
  const env = { R2_BUCKET: "b", R2_ACCOUNT_ID: "a" };
  const p = triesPrefix("gem_global", "2026122706");
  assert.equal(countTries(p, { env, exec: () => "2026-12-27 10:00:00  2 a.json\n2026-12-27 11:00:00  2 b.json\n" }), 2);
  assert.equal(countTries(p, { env, exec: () => { throw Object.assign(new Error("x"), { status: 1, stdout: "", stderr: "" }); } }), 0);
  assert.throws(() => countTries(p, { env, exec: () => { throw Object.assign(new Error("x"), { status: 255, stderr: "denied" }); } }), /denied/);
});

/* ---------------- existing readers and the live pull are unaffected */
const root = new URL("..", import.meta.url).pathname;
const text = (p) => readFileSync(join(root, p), "utf8");

test("the blend's pull is unchanged: still the three seamless/0.25 models, the same variables and endpoint", () => {
  assert.deepEqual(MODELS, ["ecmwf_ifs025", "gfs_seamless", "gem_seamless"]);
  assert.deepEqual(HOURLY, ["precipitation", "temperature_2m"]);
  assert.equal(URL_BASE, "https://api.open-meteo.com/v1/forecast");
  assert.doesNotMatch(text("scripts/archive/collect.js"), /om-gem-parts/);
});

test("no reader (blend, scoring, verify, issued export, gap ledger, publish gate, app) asks for the component sources", () => {
  const walk = (d) => readdirSync(join(root, d), { withFileTypes: true }).flatMap((e) => (e.name === "__pycache__" || e.name === "diag" ? [] :
    e.isDirectory() ? walk(join(d, e.name)) : /\.(js|jsx|mjs|py|sh|json)$/.test(e.name) ? [join(d, e.name)] : []));
  const writers = ["scripts/archive/om-gem-parts.js", "src/lib/flags.js", "scripts/ops/health-registry.mjs"];   // the health check lists file names and sizes, never rows
  const bad = ["scripts", "src", "workers"].flatMap(walk).filter((f) => !writers.includes(f))
    .filter((f) => /open-meteo-gem_|gem_regional|gem_hrdps_continental|gem-parts|precip_1h/.test(text(f)));
  assert.deepEqual(bad, []);
  // verify picks forecasts and temperatures by an explicit list of source names
  const lists = text("scripts/verify/build.py").match(/^(FORECAST_SOURCES|TEMP_SOURCES) = \([\s\S]*?\)$/gm);
  assert.equal(lists.length, 2);
  assert.doesNotMatch(lists.join(), /gem_/);
});

test("blend.yml starts the archive only after its own upload, and cannot be failed or held by it", () => {
  const blend = parse(text(".github/workflows/blend.yml"));
  const steps = blend.jobs.blend.steps, names = steps.map((s) => s.name);
  const at = names.indexOf("Start the GEM component archive");
  assert.ok(at > names.indexOf("Upload to R2") && at > names.indexOf("Commit our forecast"));
  assert.equal(steps[at]["continue-on-error"], true);
  assert.match(steps[at].run, /gh workflow run om-gem-parts\.yml --ref main/);
  const own = parse(text(".github/workflows/om-gem-parts.yml"));
  assert.notEqual(own.concurrency.group, blend.concurrency.group);
  const up = own.jobs.collect.steps.find((s) => s.name === "Package and upload to R2").run;
  assert.ok(up.indexOf("om-gem-parts/done/") > up.indexOf('aws s3 cp up "s3://$R2_BUCKET/"'), "markers are uploaded after the data");
});
