import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { speedToKmh, monthWindows, winterOf, parseIemAsos, parseHadsRaw, hadsRows, detectUnit, eccchourlyRows, ecccDailyRows, snotelWindRows, snotelQuery, statsOf, summaryTable, isCompleteMonth, markerCounts, spansOf, rowMonth, parseIemRwis, listStations, routes, deadSensor, badSnotelMonth, runIdFor, runStamp, settledRange, misplaced, lookups, heldForTest, HELD_FOR_WIND_TEST } from "../scripts/archive/wind-backfill.js";

const ctx = { fetchedAt: "2026-11-23T20:00:00.000Z", runId: "wind-hist-test" };

test("speedToKmh converts explicitly and refuses unknown units", () => {
  assert.equal(speedToKmh(10, "km/h"), 10);
  assert.ok(Math.abs(speedToKmh(10, "kt") - 18.52) < 1e-9);
  assert.ok(Math.abs(speedToKmh(10, "mph") - 16.09344) < 1e-9);
  assert.equal(speedToKmh(10, "m/s"), 36);
  assert.throws(() => speedToKmh(10, "furlongs"), /unknown wind unit/);
  assert.throws(() => speedToKmh(10, undefined), /unknown wind unit/);
});

test("monthWindows clips to the range, end exclusive", () => {
  const w = monthWindows("2023-10-01", "2026-11-22");
  assert.equal(w.length, 38);
  assert.deepEqual(w[0], { month: "2023-10", from: "2023-10-01", to: "2023-11-01" });
  assert.deepEqual(w.at(-1), { month: "2026-11", from: "2026-11-01", to: "2026-11-23" });
  assert.deepEqual(monthWindows("2024-01-10", "2024-01-12"), [{ month: "2024-01", from: "2024-01-10", to: "2024-01-13" }]);
  assert.throws(() => monthWindows("2024-02-01", "2024-01-01"), /bad date range/);
});

test("winterOf labels October to September", () => {
  assert.equal(winterOf("2023-10"), "2023-24");
  assert.equal(winterOf("2024-03"), "2023-24");
  assert.equal(winterOf("2026-11"), "2026-27");
});

const KTRK = { id: "KTRK", lat: 39.32, lon: -120.14, elev: 1798, name: "Truckee-Tahoe" };
test("parseIemAsos: knots to km/h; a blank METAR gust is NOT calm and writes no gust row; calm has no direction", () => {
  const csv = ["station,valid,sknt,gust,drct", "TRK,2025-01-10 00:00,10.00,M,250.00", "TRK,2025-01-10 00:20,18.00,28.00,270.00", "TRK,2025-01-10 00:40,0.00,M,0.00", "TRK,2025-01-10 01:00,M,M,M"].join("\n");
  const { rows } = parseIemAsos(csv, KTRK, ctx);
  const at = (t, v) => rows.filter((r) => r.valid_end === `${t}:00.000Z` && r.variable === v);
  assert.equal(at("2025-01-10T00:00", "wind_speed_mean")[0].value, 18.52);
  assert.equal(at("2025-01-10T00:00", "wind_gust_max").length, 0);
  assert.equal(at("2025-01-10T00:00", "wind_dir_mean")[0].value, 250);
  assert.equal(at("2025-01-10T00:20", "wind_gust_max")[0].value, 51.86);
  assert.equal(at("2025-01-10T00:40", "wind_speed_mean")[0].value, 0);      // a real calm is a real 0
  assert.equal(at("2025-01-10T00:40", "wind_dir_mean").length, 0);
  assert.equal(rows.filter((r) => r.valid_end.startsWith("2025-01-10T01:00")).length, 0); // all missing: no row, never 0
  assert.ok(rows.every((r) => r.station_id === "iem:KTRK" && r.model === "iem-asos" && r.elevation_m === 1798 && r.period_label === "obs" && r.source === "wind-obs"));
});
test("parseIemAsos: window clip and loud header error", () => {
  const csv = "station,valid,sknt,gust,drct\nTRK,2025-01-10 00:00,10,M,250\nTRK,2025-01-11 00:00,10,M,250";
  assert.equal(parseIemAsos(csv, KTRK, { ...ctx, toMs: Date.parse("2025-01-11T00:00:00Z") }).records, 1);
  assert.throws(() => parseIemAsos("Error: no such station", KTRK, ctx), /header unexpected/);
});
test("parseIemAsos: an implausible speed is rejected and counted, not written", () => {
  const { rows, rejected } = parseIemAsos("station,valid,sknt,gust,drct\nTRK,2025-01-10 00:00,500,M,250", KTRK, ctx);
  assert.equal(rows.filter((r) => r.variable === "wind_speed_mean").length, 0);
  assert.equal(rejected.length, 1);
});

test("parseHadsRaw and hadsRows: SHEF missing is dropped, UP peak becomes the gust, mph converts once the unit is known", () => {
  const csv = ["station,utc_valid,USIRGZZ,UDIRGZZ,UPHRGZZ,TAIRGZZ", "HLLC1,2025-01-10 00:00:00,5.0,200,12.0,31.0", "HLLC1,2025-01-10 00:15:00,,,, 30.0", "HLLC1,2025-01-10 01:00:00,-9999,-9999,-9999,29.0", "HLLC1,2025-01-10 02:00:00,0,0,3,28.0"].join("\n");
  const raw = parseHadsRaw(csv);
  assert.deepEqual(raw.cols, { speed: "USIRGZZ", dir: "UDIRGZZ", gust: null, peak: "UPHRGZZ" });
  const { rows } = hadsRows(raw.records, { id: "HLLC1", lat: 39.1, lon: -120.4, elev: 1597, name: "HELL HOLE" }, { ...ctx, unit: "mph", peakPeriod: "1h" });
  assert.deepEqual(rows.map((r) => [r.variable, r.value, r.valid_end.slice(11, 16)]), [["wind_speed_mean", 8.05, "00:00"], ["wind_gust_max", 19.31, "00:00"], ["wind_dir_mean", 200, "00:00"], ["wind_speed_mean", 0, "02:00"], ["wind_gust_max", 4.83, "02:00"]]);
  assert.equal(rows[0].station_id, "hads:HLLC1");
  assert.deepEqual(rows.filter((r) => r.variable === "wind_gust_max").map((r) => [r.period_label, r.valid_start.slice(11, 16)]), [["1h", "23:00"], ["1h", "01:00"]]);
  assert.equal(rows[0].period_label, "obs");
  assert.throws(() => hadsRows(raw.records, { id: "X" }, { ...ctx, unit: "bogus" }), /unknown wind unit/);
  assert.equal(parseHadsRaw("Error, no results found for query!").empty, true);
});

test("detectUnit finds the one unit the ratios sit on, and refuses otherwise", () => {
  assert.equal(detectUnit(Array(20).fill(1.61)).unit, "mph");
  assert.equal(detectUnit(Array(20).fill(1.85)).unit, "kt");
  assert.throws(() => detectUnit(Array(20).fill(2.4)), /no known unit/);
  assert.throws(() => detectUnit([1.6, 1.6]), /inconclusive/);
});

const REV = { id: "1176745", name: "REVELSTOKE A", lat: 50.99, lon: -118.2, elev: 445, tz: "PST" };
test("eccchourlyRows: km/h kept, direction tens of degrees x10, calm has no direction, flagged nonsense is loud", () => {
  const f = (p) => ({ properties: { UTC_DATE: "2025-01-10 07:00:00", ...p } });
  const a = eccchourlyRows(f({ WIND_SPEED: 14, WIND_DIRECTION: 25 }), REV, ctx);
  assert.deepEqual(a.rows.map((r) => [r.variable, r.value, r.unit]), [["wind_speed_mean", 14, "km/h"], ["wind_dir_mean", 250, "deg"]]);
  assert.equal(a.rows[0].valid_end, "2025-01-10T07:00:00.000Z");
  assert.equal(a.rows[0].model, "eccc-climate-hourly");
  const calm = eccchourlyRows(f({ WIND_SPEED: 0, WIND_DIRECTION: 0 }), REV, ctx);
  assert.deepEqual(calm.rows.map((r) => [r.variable, r.value]), [["wind_speed_mean", 0]]);
  assert.equal(eccchourlyRows(f({ WIND_SPEED: null, WIND_DIRECTION: null }), REV, ctx).rows.length, 0);
  assert.throws(() => eccchourlyRows(f({ WIND_SPEED: 10, WIND_DIRECTION: 250 }), REV, ctx), /tens of degrees/);
});

test("ecccDailyRows: SPEED_MAX_GUST (real probe values) is its own daily wind_gust_max; empty and '<' flagged values write nothing", () => {
  const d = (p) => ({ properties: { LOCAL_DATE: "2025-01-10 00:00:00", DIRECTION_MAX_GUST: 17, DIRECTION_MAX_GUST_FLAG: null, SPEED_MAX_GUST: 45, SPEED_MAX_GUST_FLAG: null, ...p } });
  const { rows } = ecccDailyRows(d({}), REV, ctx);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].variable, rows[0].value, rows[0].period_label, rows[0].model], ["wind_gust_max", 45, "daily", "eccc-climate-daily"]);
  assert.equal(rows[0].valid_start, "2025-01-10T08:00:00.000Z");   // local standard midnight, PST
  assert.equal(rows[0].valid_end, "2025-01-11T08:00:00.000Z");
  assert.equal(ecccDailyRows(d({ SPEED_MAX_GUST: null }), REV, ctx).rows.length, 0);
  assert.equal(ecccDailyRows(d({ SPEED_MAX_GUST: 31, SPEED_MAX_GUST_FLAG: "<" }), REV, ctx).rows.length, 0);
  assert.throws(() => ecccDailyRows(d({}), { ...REV, tz: "XYZ" }, ctx), /unknown time zone/);
});

test("snotelWindRows: mph from the response's own unit, local standard time to UTC, gust never below mean", () => {
  const el = (code, unit, values) => ({ stationElement: { elementCode: code, storedUnitCode: unit }, values });
  const json = [{ stationTriplet: "784:CA:SNTL", data: [
    el("WSPDV", "mph", [{ date: "2025-01-10 00:00", value: 10 }, { date: "2025-01-10 01:00", value: null }]),
    el("WSPDX", "mph", [{ date: "2025-01-10 00:00", value: 20 }]),
    el("WDIRV", "degree", [{ date: "2025-01-10 00:00", value: 270 }]) ] }];
  const st = { id: "784:CA:SNTL", lat: 39.3, lon: -120.4, elev: 2441, tzOffset: -8, name: "Independence Lake" };
  const { rows } = snotelWindRows(json, st, ctx);
  assert.deepEqual(rows.map((r) => [r.variable, r.value]), [["wind_speed_mean", 16.09], ["wind_gust_max", 32.19], ["wind_dir_mean", 270]]);
  assert.equal(rows[0].valid_end, "2025-01-10T08:00:00.000Z");
  assert.equal(rows[0].station_id, "snotel:784:CA:SNTL");
  assert.throws(() => snotelWindRows([{ data: [el("WSPDV", "furlongs", [{ date: "2025-01-10 00:00", value: 1 }])] }], st, ctx), /unknown wind unit/);
});

test("snotelQuery: asks a day wider than the UTC month on each side", () => {
  const q = snotelQuery("784:CA:SNTL", { from: "2025-01-01", to: "2025-02-01" });
  assert.equal(q.beginDate, "2024-12-31 00:00");
  assert.equal(q.endDate, "2025-02-01 23:00");
});

test("statsOf and summaryTable: gust share of speed hours", () => {
  const { rows } = parseIemAsos("station,valid,sknt,gust,drct\nTRK,2025-01-10 00:00,10,M,250\nTRK,2025-01-10 01:00,10,20,250", KTRK, ctx);
  const s = statsOf(rows);
  assert.deepEqual([s.speed_hours, s.gust_hours, s.by_var.wind_gust_max], [2, 1, 1]);
  const t = summaryTable([{ source: "iem-asos", station_id: "iem:KTRK", month: "2025-01", elev: 1798, ...s }]);
  assert.match(t, /\| iem-asos \| iem:KTRK \| 1798 \| 2024-25 \| 1 \| 5 \| 2 \| 1 \| 2 \| 50\.0% \|/);
});

test("real sample rows from the 2026-11-23 dry runs (KTRK METAR, HLLC1 HADS)", () => {
  const asos = parseIemAsos("station,valid,sknt,gust,drct\nTRK,2025-01-01 00:50,0.00,M,0.00\nTRK,2025-01-01 01:50,3.00,M,120.00\nTRK,2025-01-01 02:15,3.00,M,130.00", KTRK, ctx);
  assert.deepEqual(asos.rows.map((r) => [r.variable, r.value]), [["wind_speed_mean", 0], ["wind_speed_mean", 5.56], ["wind_dir_mean", 120], ["wind_speed_mean", 5.56], ["wind_dir_mean", 130]]);
  const hads = ["station,utc_valid,HPIRGZZ,LSIRGZZ,MMIRGZZ,MTIRGZZ,PCIRGZZ,PPDRZZZ,PPHRGZZ,PPQRZZZ,RWIRGZZ,TAIRGNZ,TAIRGXZ,TAIRGZZ,UDIRGZZ,UPHRGZZ,URHRGZZ,USIRGZZ,XRIRGZZ",
    "HLLC1,2025-01-01 00:00:00,4498.14,81.67,,,,,,0.0,,,,,,,,,", "HLLC1,2025-01-01 00:09:00,,,10.0,40.0,19.26,,0.0,,107.0,41.0,47.0,41.0,261.0,10.0,251.0,7.0,42.0"].join("\n");
  const raw = parseHadsRaw(hads);
  assert.equal(raw.cols.speed, "USIRGZZ");
  const { rows } = hadsRows(raw.records, { id: "HLLC1", elev: 1597 }, { ...ctx, unit: "mph", peakPeriod: "1h" });
  assert.deepEqual(rows.map((r) => [r.variable, r.value, r.period_label]), [["wind_speed_mean", 11.27, "obs"], ["wind_gust_max", 16.09, "1h"], ["wind_dir_mean", 261, "obs"]]);
});

test("a HADS error body is an error, not an empty answer", () => {
  assert.equal(parseHadsRaw("Error, no results found for query!").empty, true);
  assert.throws(() => parseHadsRaw("ERROR: server over capacity, please try later"), /hads error body/);
  assert.throws(() => parseHadsRaw("Error, more than one station and more than 365 days requested"), /hads error body/);
  assert.throws(() => parseHadsRaw("Oopsy, something failed on our end, but fear not."), /hads error body/);
});

test("only a whole, settled calendar month is complete", () => {
  const now = Date.parse("2026-12-23T00:00:00Z");
  assert.equal(isCompleteMonth({ month: "2026-11", from: "2026-11-01", to: "2026-12-01" }, now), true);
  assert.equal(isCompleteMonth({ month: "2026-11", from: "2026-11-01", to: "2026-11-23" }, now), false);
  assert.equal(isCompleteMonth({ month: "2026-12", from: "2026-12-01", to: "2027-01-01" }, now), false);
  assert.equal(isCompleteMonth({ month: "2026-11", from: "2026-11-01", to: "2026-12-01" }, Date.parse("2026-12-03T00:00:00Z")), false);
});

test("markers: old ones stay valid unless written mid-month or an empty HADS one; new ones always count", () => {
  assert.equal(markerCounts({ month: "2024-01", at: "2026-11-23T15:00:00Z", rows: 900 }, "iem-asos"), true);
  assert.equal(markerCounts({ month: "2024-01", at: "2026-11-23T15:00:00Z", rows: 0 }, "iem-asos"), true);
  assert.equal(markerCounts({ month: "2024-01", at: "2026-11-23T15:00:00Z", rows: 0 }, "iem-hads"), false);
  assert.equal(markerCounts({ month: "2026-12", at: "2026-12-23T18:00:00Z", rows: 900 }, "iem-asos"), false);
  assert.equal(markerCounts({ month: "2024-01", at: "2026-12-24T00:00:00Z", rows: 0, from: "2024-01-01", to: "2024-02-01" }, "iem-hads"), true);
});

test("spans join adjacent months only; rows are filed by reading month (daily by its start)", () => {
  const w = monthWindows("2024-01-01", "2024-05-31");
  const spans = spansOf([w[0], w[1], w[3], w[4]]);
  assert.deepEqual(spans.map((s) => [s.from, s.to, s.windows.length]), [["2024-01-01", "2024-03-01", 2], ["2024-04-01", "2024-06-01", 2]]);
  assert.equal(rowMonth({ period_label: "daily", valid_start: "2024-01-31T08:00:00.000Z", valid_end: "2024-02-01T08:00:00.000Z" }), "2024-01");
  assert.equal(rowMonth({ period_label: "1h", valid_start: "2024-01-31T23:00:00.000Z", valid_end: "2024-02-01T00:00:00.000Z" }), "2024-02");
});

test("parseIemRwis: knots to km/h, None is missing, a missing gust writes no gust row", () => {
  const st = { id: "OD160", lat: 45.3, lon: -121.8, elev: 1205, name: "Government Camp" };
  const csv = "station,obtime,drct,sknt,gust\nOD160,2025-01-10 00:00:00,270,10,None\nOD160,2025-01-10 01:00:00,,,\nOD160,2025-01-10 02:00:00,90,0,5";
  const r = parseIemRwis(csv, st, ctx);
  assert.deepEqual(r.rows.map((x) => [x.variable, x.value, x.valid_end.slice(11, 13)]), [["wind_speed_mean", 18.52, "00"], ["wind_dir_mean", 270, "00"], ["wind_speed_mean", 0, "02"], ["wind_gust_max", 9.26, "02"]]);
  assert.equal(parseIemRwis("Sorry,no results found for query!", st, ctx).empty, true);
  assert.throws(() => parseIemRwis("ERROR: server over capacity", st, ctx), /header unexpected/);
});

test("station list: both lists are read, a station is routed by its recorded network, else by the shape of its id", () => {
  const all = listStations({ nws: { a: [{ id: "K0CO", name: "Berthoud", km: 20, elev: 3792, iem: "0CO", net: "CO_ASOS" }, { id: "KTRK", name: "T", km: 5 }] },
    iem: { a: [{ id: "OD160", name: "G", km: 2, net: "OR_RWIS", iem: "OD160" }], b: [{ id: "KTRK", name: "T", km: 9 }] } });
  assert.deepEqual(all.map((s) => s.id), ["K0CO", "KTRK", "OD160"]);
  assert.deepEqual(all[1].resorts, [["a", 5], ["b", 9]]);
  assert.deepEqual(["ASOS", "DCP", "RWIS"].map((k) => all.filter((s) => routes(s, k)).map((s) => s.id)), [["K0CO", "KTRK"], [], ["OD160"]]);
  assert.deepEqual(["ASOS", "DCP", "RWIS"].map((k) => routes({ id: "CO100" }, k)), [false, true, true]);
});

test("the station list leaves NWAC's Mt. Hood stations out and records where each history-only station is found", async () => {
  const file = JSON.parse((await import("node:fs")).readFileSync(new URL("../src/data/wind-stations.json", import.meta.url), "utf8"));
  const all = listStations(file);
  assert.deepEqual(all.filter((s) => /^(MHM|TIM|GVT)\d/.test(s.id)).map((s) => s.id), []);
  for (const l of Object.values(file.iem)) for (const s of l) assert.ok(s.iem && /_(ASOS|DCP|RWIS)$/.test(s.net), s.id);
});

test("a month of nothing but zeros is a dead sensor, not a calm month", () => {
  const z = (value, variable = "wind_speed_mean") => ({ variable, value });
  assert.equal(deadSensor(Array(48).fill(z(0))), true);
  assert.equal(deadSensor(Array(47).fill(z(0))), false);
  assert.equal(deadSensor([...Array(48).fill(z(0)), z(3)]), false);
  assert.equal(deadSensor([...Array(48).fill(z(0)), z(9, "wind_gust_max")]), false);
});

test("run id changes when a job is re-run, so a second attempt cannot replace loaded files", () => {
  const a = { GITHUB_RUN_ID: "51", GITHUB_RUN_ATTEMPT: "1" }, b = { ...a, GITHUB_RUN_ATTEMPT: "2" };
  assert.equal(runIdFor("snotel", "2025-01", a), "wind-hist-snotel-2025-01-51-1");
  assert.notEqual(runIdFor("snotel", "2025-01", a), runIdFor("snotel", "2025-01", b));
  assert.equal(runStamp({}), "local-1");
});

test("settledRange keeps only whole months that ended 5 or more days ago", () => {
  const now = Date.parse("2026-12-23T19:00:00Z");
  assert.deepEqual(settledRange("2023-10-01", "2026-12-22", now), { start: "2023-10-01", end: "2026-11-30" });
  assert.deepEqual(settledRange("2023-10-15", "2023-12-15", now), { start: "2023-10-01", end: "2023-11-30" });
  assert.deepEqual(settledRange("2020-10-01", "2023-09-30", now), { start: "2020-10-01", end: "2023-09-30" });
  assert.deepEqual(settledRange("2025-12-01", "2026-01-31", now), { start: "2025-12-01", end: "2026-01-31" });
  assert.deepEqual(settledRange("2026-10-01", "2026-12-31", Date.parse("2026-12-03T00:00:00Z")), { start: "2026-10-01", end: "2026-10-31" });
  assert.equal(settledRange("2026-12-01", "2026-12-22", now), null);
});

test("misplaced: over 5 km between IEM and NWS is an error, an unknown position is not compared", () => {
  assert.match(misplaced({ lat: 43.57, lon: -111.22 }, { lat: 46.17, lon: -115.59 }), /km apart/);
  assert.equal(misplaced({ lat: 40, lon: -105 }, { lat: 40.04, lon: -105 }), null);
  assert.match(misplaced({ lat: 40, lon: -105 }, { lat: 40.05, lon: -105 }), /5\.6 km/);
  assert.equal(misplaced({ lat: null, lon: -105 }, { lat: 40, lon: -105 }), null);
});

test("SNOTEL months are judged one at a time: rejected share and gust below mean", () => {
  const el = (code, values) => ({ stationElement: { elementCode: code, storedUnitCode: "mph" }, values });
  const hours = (month, n, v) => Array.from({ length: n }, (_, i) => ({ date: `${month}-${String(1 + Math.floor(i / 24)).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:00`, value: v(i) }));
  const st = { id: "1:WA:SNTL", tzOffset: 0, resorts: [] };
  const run = (speed, gust) => snotelWindRows([{ data: [el("WSPDV", [...hours("2025-01", 100, speed), ...hours("2025-02", 100, () => 10)]), el("WSPDX", [...hours("2025-01", 100, gust), ...hours("2025-02", 100, () => 20)])] }], st, ctx).checks;
  const neg = run((i) => (i < 20 ? -5 : 10), () => 20);
  assert.match(badSnotelMonth(neg["2025-01"]), /20 of 200 .* rejected/);
  assert.equal(badSnotelMonth(neg["2025-02"]), null);
  assert.equal(badSnotelMonth(run((i) => (i < 10 ? -5 : 10), () => 20)["2025-01"]), null);   // exactly 5 % passes
  const inv = run(() => 10, (i) => (i < 8 ? 0 : 20));   // 8 % of January, 4 % of the two months together
  assert.match(badSnotelMonth(inv["2025-01"]), /WSPDX below WSPDV in 8\/100/);
  assert.equal(badSnotelMonth(inv["2025-02"]), null);
  assert.equal(badSnotelMonth(undefined), null);
});

test("station list: held and unconfirmed stations are out, listed positions back the live check, noIem has no IEM route", () => {
  const f = JSON.parse(readFileSync(new URL("../src/data/wind-stations.json", import.meta.url), "utf8"));
  const all = [f.nws, f.iem].flatMap((l) => Object.values(l).flat());
  for (const id of ["ITDE6", "GTGW4", "GSCN5", "CO115", "CO120", "CO124", "CO154", "CO155", "CO157", "CO159"]) { assert.ok(f.held[id]); assert.ok(!all.some((s) => s.id === id), id); }
  assert.ok(all.filter((s) => s.id === "CO057").every((s) => s.elev === 3185));
  assert.ok(all.filter((s) => s.noElev).every((s) => s.elev === null));
  assert.equal(routes({ id: "STUC1", noIem: "23.8 km" }, "DCP"), false);
  assert.ok(Object.values(f.nws).flat().some((s) => typeof s.lat === "number" && typeof s.lon === "number"));
});

test("lookups: a run limited to one station asks IEM about that station only", () => {
  const l = [{ id: "KJAC", iem: null, net: null }, { id: "KTRK", iem: "TRK", net: "CA_ASOS" }, { id: "RSMNV", iem: null, net: null }];
  assert.deepEqual(lookups(l, "ASOS", []).map((s) => s.id), ["KJAC", "KTRK"]);
  assert.deepEqual(lookups(l, "ASOS", ["KTRK"]).map((s) => s.id), ["KTRK"]);
  assert.deepEqual(lookups(l, "ASOS", ["iem:KTRK"]).map((s) => s.id), ["KTRK"]);
  assert.deepEqual(lookups(l, "DCP", ["hads:RSMNV"]).map((s) => s.id), ["RSMNV"]);
});

test("a history-only station has no resort and is outside the live collector's list", () => {
  const f = JSON.parse(readFileSync(new URL("../src/data/wind-stations.json", import.meta.url), "utf8"));
  const myp = listStations(f).find((s) => s.id === "KMYP");
  assert.deepEqual([myp.iem, myp.net, myp.resorts], ["MYP", "CO_ASOS", []]);
  assert.ok(!Object.values(f.nws).flat().some((s) => s.id === "KMYP"));
  const other = [{ id: "KXXX", onRequest: true }];
  assert.deepEqual(lookups(other, "ASOS", []), []);
  assert.deepEqual(lookups(other, "ASOS", ["KXXX"]).map((s) => s.id), ["KXXX"]);
});

test("wind test: the pool, held-out and excluded stations are held, under every name, and left out of every lookup", () => {
  const pool = JSON.parse(readFileSync(new URL("../scripts/wind/prereg.json", import.meta.url), "utf8")).station_pool;
  const named = [...pool.stations, ...pool.held_out].map((s) => s.station_id).concat(Object.keys(pool.excluded).flatMap((k) => k.split(", ")));
  // the new summits of wind-live-season (scripts/wind/live-prereg.json, on its own branch until merged)
  const live = ["HDP", "SB2", "UTPW3", "UTPWD", "JHS", "GTFM", "SIBSV", "SUMAM", "SCTAM", "MTH03", "STORM"];
  assert.deepEqual([...HELD_FOR_WIND_TEST].sort(), [...named.map((n) => n.split(":")[1]), ...live].sort());
  for (const n of ["rwis:CO057", "hads:CAPC2", "HTDC2", "LXV", "C07", "KCPW", "kccu", "iem:K0CO", "0CO", "C99", "hads:KC99", " MYP ", "nws:KMYP", "CPW"]) assert.ok(heldForTest(n), n);
  for (const n of ["KTRK", "CO100", "O057", "APC2", "", null]) assert.ok(!heldForTest(n), String(n));
  const f = JSON.parse(readFileSync(new URL("../src/data/wind-stations.json", import.meta.url), "utf8"));
  for (const kind of ["ASOS", "DCP", "RWIS"]) for (const only of [[], ["KCPW", "KCCU", "K0CO", "KC99", "KMYP"]]) assert.deepEqual(lookups(listStations(f), kind, only).filter((s) => heldForTest(s.id)), []);
});

const cli = (env, dir) => spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/archive/wind-backfill.js", import.meta.url)), join(dir, "work")], {
  encoding: "utf8", timeout: 30000, env: { PATH: process.env.PATH, WB_LOCAL_BUCKET: join(dir, "bucket"), ...env } });

test("wind test: naming a held station refuses the run, dry or real, any source, before anything is asked or written", () => {
  for (const id of ["KCPW", "KC99", "KMYP", "KTRK,iem:KMYP", "0CO", "KC07", "iem:KLXV", "rwis:CO070", "hads:CAPC2", "HTDC2"]) for (const WB_DRY of ["1", "0"]) for (const WB_SOURCE of ["iem-asos", "iem-hads", "report"]) {
    const dir = mkdtempSync(join(tmpdir(), "wb-held-"));
    const r = cli({ WB_SOURCE, WB_DRY, WB_STATION: id, WB_START: "2024-01-01", WB_END: "2024-01-31" }, dir);
    assert.notEqual(r.status, 0, id);
    assert.match(r.stderr, /REFUSED, dry or real/);
    assert.doesNotMatch(r.stderr, /stations:|note:|network:/);
    assert.ok(!existsSync(join(dir, "bucket")));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wind test: the report leaves the held stations' counts out", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-report-"));
  mkdirSync(join(dir, "bucket/backfill/done"), { recursive: true });
  for (const id of ["KCPW", "KC99", "CO057", "KTRK"]) writeFileSync(join(dir, `bucket/backfill/done/wind-iem-asos-2024-01-${id}.json`),
    JSON.stringify({ source: "iem-asos", station_id: `iem:${id}`, month: "2024-01", rows: 7, by_var: {} }));
  const r = cli({ WB_SOURCE: "report" }, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /iem:KTRK/);
  assert.doesNotMatch(r.stdout, /iem:(KCPW|KC99|CO057)/);
  assert.match(r.stdout, /Not shown, held for the wind tests/);
  rmSync(dir, { recursive: true, force: true });
});

test("wind test: the archive check skips the held stations and the history probe refuses", () => {
  const yml = (n) => readFileSync(new URL(`../.github/workflows/${n}`, import.meta.url), "utf8");
  const check = yml("wind-check.yml");
  assert.deepEqual([...check.match(/HELD = \(([^)]*)\)/)[1].matchAll(/'(\w+)'/g)].map((m) => m[1]), HELD_FOR_WIND_TEST);
  assert.equal(check.match(/read_parquet\(/g).length, 1);
  assert.match(check, /CREATE VIEW w AS .*NOT IN \{HELD\}/);
  const probe = yml("wind-hist-probe.yml");
  const stop = probe.indexOf("exit 1");
  assert.ok(stop > 0 && stop < probe.indexOf("run: node ") && !/if:|continue-on-error/.test(probe));
});
