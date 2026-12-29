import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { coopChecks } from "../scripts/ops/health-registry.mjs";
import { judgeFiles, judgeJob } from "../scripts/ops/health-check.mjs";
import { replyToRows, readCell, suspectDay, resortsByState, requestFor, robotsForbids, monthsFrom, spanOfMonth, slotKey, markerExists, withRetries, collectSpan, run, FLAG } from "../scripts/archive/nws-coop.js";

/* The reply shape here is built from the ACIS documentation, NOT recorded from the service (this session cannot reach it).
 * The first dry run on a runner is the real check; a different shape throws. */
const resorts = JSON.parse(readFileSync(new URL("../src/data/resorts.json", import.meta.url), "utf8")).resorts;
const heavenly = resorts.filter((r) => r.id === "heavenly");
const cell = (v, f = " ", t = "7") => [v, f, t];
const reply = (days, meta = {}) => ({ data: [{ meta: { name: "DAGGETT PASS", sids: ["262078 2", "USC00262078 6"], ll: [-119.84, 38.97], elev: 7336, ...meta }, data: days }] });
const opts = { resorts: heavenly, fetchedAt: "2026-12-28T00:00:00.000Z", runId: "r", from: "2026-12-21", to: "2026-12-23" };

test("cells: missing, trace, accumulated, subsequent, and anything unexpected", () => {
  assert.equal(readCell(cell("M")).kind, "missing");
  assert.deepEqual([readCell(cell("T")).inches, readCell(cell("T")).trace], [0, true]);
  assert.equal(readCell(cell("1.20A")).flag, "A");
  assert.equal(readCell(cell("S")).kind, "subsequent");
  assert.equal(readCell(cell("2", " ", "-1")).hour, null);
  assert.throws(() => readCell("0.00"), /not \[value, flag, hour\]/);
  assert.throws(() => readCell(cell("-2")), /unreadable value/);
});

test("rows: metric, window ends at the local observation hour, suspect days marked and kept, M is no row", () => {
  const { rows, stations, suspects } = replyToRows(reply([
    [cell("9.0"), cell("0.10"), cell("M")],
    [cell("T"), cell("M"), cell("30")],
    [cell("M"), cell("M"), cell("M")],
  ]), opts);
  assert.equal(stations.length, 1);
  assert.equal(suspects.length, 1);
  const snow = rows.find((r) => r.variable === "new_snow_24h");
  assert.equal(snow.value, 22.86);
  assert.equal(snow.station_id, "coop:262078");
  assert.equal(snow.valid_end, "2026-12-21T15:00:00.000Z");
  assert.equal(snow.valid_start, "2026-12-20T15:00:00.000Z");
  assert.equal(snow.value_text, "suspect=snow_water_ratio_over_40");
  assert.equal(snow.elevation_m, 2236);
  assert.equal(rows.filter((r) => r.kind === "observation").length, 4);
  assert.deepEqual(rows.filter((r) => r.kind === "mapping").map((r) => r.resort_id), ["heavenly"]);
});

test("a reply of another shape, an error, or the wrong number of days throws", () => {
  assert.throws(() => replyToRows({ error: "bad" }, opts), /ACIS error/);
  assert.throws(() => replyToRows(reply([[cell("1"), cell("1"), cell("1")]]), opts), /3 asked for/);
  assert.throws(() => replyToRows(reply([["1", "1", "1"], ["1", "1", "1"], ["1", "1", "1"]]), opts), /not \[value/);
});

test("a station with no COOP id or out of reach is not collected", () => {
  const days = Array(3).fill([cell("1"), cell("0.1"), cell("3")]);
  assert.equal(replyToRows(reply(days, { sids: ["US1NVDG0001 10"] }), opts).rows.length, 0);
  assert.equal(replyToRows(reply(days, { ll: [-115, 38] }), opts).rows.length, 0);
});

test("suspect marks: not for small snow, other hours or multi-day totals", () => {
  const c = (v, f, t) => readCell(cell(v, f, t));
  assert.equal(suspectDay(c("9"), c("0.00")), "snow_without_water");
  assert.equal(suspectDay(c("3"), c("1.50")), "snow_water_ratio_under_3");
  assert.equal(suspectDay(c("1"), c("0.00")), null);
  assert.equal(suspectDay(c("9"), c("0.10", " ", "8")), null);
  assert.equal(suspectDay(c("9A"), c("0.10")), null);
  assert.equal(suspectDay(c("9"), c("0.70")), null);
});

test("requests: western states only, one box each, flags and hours asked for", () => {
  const by = resortsByState(resorts);
  assert.ok(by.has("CA") && by.has("NV") && !by.has("VT") && !by.has("NY"));
  const q = requestFor(by.get("CA"), "2026-12-01", "2026-12-02");
  assert.equal(q.bbox.split(",").length, 4);
  assert.deepEqual(q.elems.map((e) => [e.name, e.add]), [["snow", "f,t"], ["pcpn", "f,t"], ["snwd", "f,t"]]);
});

test("robots, months, slots, marker errors and retries", async () => {
  assert.equal(robotsForbids("User-agent: *\nDisallow: /", "/MultiStnData"), true);
  assert.equal(robotsForbids("User-agent: bot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin", "/MultiStnData"), false);
  assert.deepEqual(monthsFrom("2026-11", "2027-01-03"), ["2026-11", "2026-12", "2027-01"]);
  assert.deepEqual(spanOfMonth("2025-02", "2026-12-28"), ["2025-02-01", "2025-02-28"]);
  assert.deepEqual(spanOfMonth("2026-12", "2026-12-28"), ["2026-12-01", "2026-12-28"]);
  assert.equal(slotKey("2026-12-28T13:00:00Z"), "nws-coop/done/2026-12-28-b.json");
  assert.throws(() => markerExists("k", { env: {}, exec: () => { throw Object.assign(new Error("x"), { status: 255, stderr: "denied" }); } }), /denied/);
  let n = 0;
  assert.equal((await withRetries(async () => ({ status: ++n < 3 ? 503 : 200 }), {}, 0, () => {})).status, 200);
  n = 0;
  assert.equal((await withRetries(async () => ({ status: (n++, 403) }), {}, 0, () => {})).status, 403);
  assert.equal(n, 1, "a refusal is not retried");
});

const quiet = { log: () => {}, timing: { gapMs: 0, retryDelayMs: 0 }, robotsFetch: async () => ({ status: 404, text: "" }), env: {} };
const post = async (body) => {
  const days = (Date.parse(body.edate) - Date.parse(body.sdate)) / 86400e3 + 1;
  return { status: 200, text: JSON.stringify(reply(Array(days).fill([cell("1"), cell("0.10"), cell("3")]))) };
};
const now = () => Date.parse("2026-12-28T20:00:00Z");

test("run: switch off fetches nothing; a current slot is skipped; a failed state is loud and leaves no marker", async () => {
  const out = () => mkdtempSync(join(tmpdir(), "coop-"));
  const never = async () => { throw new Error("must not be asked"); };
  assert.equal((await run("daily", out(), { ...quiet, flags: {}, resorts: heavenly, post: never, now })).code, 0);
  const on = { [FLAG]: "on" };
  assert.match((await run("daily", out(), { ...quiet, flags: on, resorts: heavenly, post: never, hasMarker: () => true, now })).summary, /current/);
  const uploads = [], upload = (u) => uploads.push(u);
  const good = await run("daily", out(), { ...quiet, flags: on, resorts: heavenly, post, hasMarker: () => false, upload, now });
  assert.equal(good.code, 0);
  assert.equal(uploads[0].marker, "nws-coop/done/2026-12-28-b.json");
  uploads.length = 0;
  const two = [...heavenly, ...resorts.filter((r) => r.id === "alta")];
  const half = await run("daily", out(), { ...quiet, flags: on, resorts: two, hasMarker: () => false, upload, now,
    post: (b) => (b.bbox.startsWith("-112") ? Promise.resolve({ status: 500, text: "down" }) : post(b)) });
  assert.equal(half.code, 1);
  assert.match(half.summary, /UT: HTTP 500/);
  assert.equal(uploads[0].marker, null, "rows that arrived are uploaded, the slot stays open");
});

test("backfill: month by month, finished months marked, the running month not; marked months skipped", async () => {
  const uploads = [];
  const r = await run("backfill", mkdtempSync(join(tmpdir(), "coop-")), { ...quiet, flags: { [FLAG]: "on" }, resorts: heavenly, post, now,
    hasMarker: (k) => k < "nws-coop/backfill/2026-11", upload: (u) => uploads.push(u) });
  assert.equal(r.code, 0);
  assert.deepEqual(uploads.map((u) => [u.month, u.marker]), [["2026-11", "nws-coop/backfill/2026-11.json"], ["2026-12", null]]);
});

test("workflow: dispatched by archive.yml after its upload, in its own group, never failing the archive", () => {
  const text = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const archive = parse(text(".github/workflows/archive.yml"));
  const steps = Object.values(archive.jobs).flatMap((j) => j.steps ?? []);
  const names = steps.map((s) => s.name), at = names.indexOf("Start the NWS COOP collection");
  assert.ok(at > names.indexOf("Upload to R2"));
  assert.equal(steps[at]["continue-on-error"], true);
  assert.equal(parse(text(".github/workflows/nws-coop.yml")).concurrency.group, "nws-coop");
});

test("dictionary: nws-coop and snodas are two entries (a repeated key throws)", () => {
  const d = parse(readFileSync(new URL("../archive/dictionary.yaml", import.meta.url), "utf8"));
  assert.match(d.sources["nws-coop"].name, /Cooperative/);
  assert.match(d.sources.snodas.name, /SNODAS/);
});

test("a station in two state boxes is written once, mapped to resorts of both states", async () => {
  const lake = resorts.filter((r) => ["heavenly", "palisades", "mt-rose"].includes(r.id));
  const by = resortsByState(lake);
  assert.deepEqual([...by.keys()], ["CA", "NV"]);
  const both = async () => ({ status: 200, text: JSON.stringify(reply(Array(3).fill([cell("1"), cell("0.1"), cell("3")]), { ll: [-120.0, 39.1] })) });
  const got = await collectSpan({ byState: by, from: "2026-12-21", to: "2026-12-23", fetchedAt: opts.fetchedAt, runId: "r",
    rawDir: mkdtempSync(join(tmpdir(), "coop-")), log: () => {}, post: both, gapMs: 0, retryDelayMs: 0 });
  assert.deepEqual(got.failures, []);
  const obs = got.rows.filter((r) => r.kind === "observation");
  assert.equal(obs.length, 9);
  assert.equal(new Set(obs.map((r) => `${r.station_id} ${r.valid_end} ${r.variable}`)).size, 9);
  const maps = got.rows.filter((r) => r.kind === "mapping").map((r) => r.resort_id);
  assert.equal(new Set(maps).size, maps.length);
  assert.ok(maps.includes("heavenly") && maps.includes("mt-rose"), String(maps));
});

test("multi-day and unknown-hour rows have no start, so they cannot be paired as one day", () => {
  const { rows } = replyToRows(reply([
    [cell("S"), cell("1.0A"), cell("3")],
    [cell("9A"), cell("0.5", " ", "-1"), cell("3", " ", "-1")],
    [cell("1"), cell("0.1"), cell("3")],
  ]), opts);
  const obs = rows.filter((r) => r.kind === "observation");
  for (const r of obs) {
    if (["multi-day", "24h-hour-unknown"].includes(r.period_label)) assert.equal(r.valid_start, null);
    else assert.ok(r.valid_start && ["24h", "instant", "instant-hour-unknown"].includes(r.period_label), r.period_label);
  }
  assert.equal(obs.filter((r) => r.period_label === "multi-day").length, 3);
  assert.equal(obs.filter((r) => r.period_label === "24h-hour-unknown").length, 1);
});

test("newest days missing is a failure even when older days arrive; refused replies are still uploaded", async () => {
  const out = () => mkdtempSync(join(tmpdir(), "coop-"));
  const stale = async () => ({ status: 200, text: JSON.stringify(reply([...Array(7).fill([cell("1"), cell("0.1"), cell("3")]), ...Array(3).fill([cell("M"), cell("M"), cell("M")])])) });
  const uploads = [], base = { ...quiet, flags: { [FLAG]: "on" }, resorts: heavenly, hasMarker: () => false, upload: (u) => uploads.push(u), now };
  const r = await run("daily", out(), { ...base, post: stale });
  assert.equal(r.code, 1);
  assert.match(r.summary, /no snow or water reading newer than 2026-12-25/);
  assert.equal(uploads[0].marker, null);
  uploads.length = 0;
  const dir = out();
  assert.equal((await run("daily", dir, { ...base, post: async () => ({ status: 403, text: "no" }) })).code, 1);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].record.rows, 0);
  assert.ok(existsSync(join(uploads[0].dir, "raw", "CA-2026-12-19-2026-12-28.json.gz")));
});

test("the switch ships off, and an off switch cannot turn health red", () => {
  assert.equal(JSON.parse(readFileSync(new URL("../public/flags.json", import.meta.url), "utf8"))[FLAG], "off");
  const off = coopChecks(false), at = Date.parse("2027-03-01T00:00:00Z");
  const job = { file: "nws-coop.yml", maxAgeH: off.job[0], failLimit: 2, ...off.job[1] };
  const runs = [{ conclusion: "success", created_at: "2026-12-29T00:00:00Z" }];
  for (const x of [[], runs]) assert.notEqual(judgeJob(job, { state: "active", runs: x }, at).status, "red");
  const spec = { id: "s", source: "nws-coop", maxAgeH: off.files[0], maxCycleAgeH: off.files[1], windowH: 48, minRatio: 0.4, ...off.files[2] };
  const old = Array.from({ length: 12 }, (_, i) => new Date(at - (10 + i) * 86400e3).toISOString())
    .map((t) => ({ key: `a/${t.slice(0, 13)}00Z-nwscoop-1.parquet`, size: 10, modified: t }));
  for (const keys of [[], old]) assert.notEqual(judgeFiles(spec, keys, at).status, "red");
});

test("one date asked for: the reply has the day's cells with no row around them", () => {
  const one = { ...opts, from: "2026-12-21", to: "2026-12-21" };
  const day = [cell("4.0"), cell("0.30"), cell("20")];
  const flat = replyToRows(reply(day), one);
  assert.equal(flat.rows.filter((r) => r.kind === "observation").length, 3);
  assert.deepEqual(flat.rows, replyToRows(reply([day]), one).rows);
  assert.throws(() => replyToRows(reply(day), opts), /3 asked for|not \[value/);
});
