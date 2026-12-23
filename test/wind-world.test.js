import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NETWORKS, PRIORITY, Refused, bzRows, bzTime, frostRows, gsaRows, jmaDir, jmaRows, lombRows, makeHttp, parseGhcnh, parseJmaCsv, parseMchCsv, parseMfCsv,
  parseSlfCsv, parseSmhiCsv, selectStations, slfApiRows, smhiRows, stationId, worldResorts,
} from "../scripts/archive/wind-world.js";
import { chooseNets, covered, liveFrom, markerKey, runBackfill, runLive, winters } from "../scripts/archive/wind-world-run.js";

const ctx = { fetchedAt: "f", runId: "r" };
const st = { id: "X", station_id: "net:X", name: "Test", lat: 46, lon: 7, elev: 3000.4 };
const short = (rows) => rows.map((r) => [r.variable, r.value, r.valid_end]);

test("51 archive-only resorts are in scope", () => assert.equal(worldResorts().length, 51));

test("SLF: m/s to km/h, UTC, window respected, missing is no row", () => {
  const csv = "station_code,measure_date,hyear,TA_30MIN_MEAN,VW_30MIN_MEAN,VW_30MIN_MAX,DW_30MIN_MEAN\nX,2021-01-01 00:30:00+00:00,2021,-5,10,20,270\nX,2021-01-01 01:00:00+00:00,2021,-5,,0,90\n";
  const { rows } = parseSlfCsv(csv, st, ctx);
  assert.deepEqual(short(rows), [["wind_speed_mean", 36, "2021-01-01T00:30:00.000Z"], ["wind_gust_max", 72, "2021-01-01T00:30:00.000Z"], ["wind_dir_mean", 270, "2021-01-01T00:30:00.000Z"]]);
  assert.equal(rows[0].valid_start, "2021-01-01T00:00:00.000Z");
  assert.equal(rows[0].elevation_m, 3000);
  assert.equal(parseSlfCsv(csv, st, { ...ctx, fromMs: Date.parse("2022-01-01"), toMs: Date.parse("2022-02-01") }).rows.length, 0);
  assert.deepEqual(short(slfApiRows([{ measure_date: "2021-01-01T00:30:00Z", VW_30MIN_MEAN: 1, VW_30MIN_MAX: null, DW_30MIN_MEAN: 0 }], st, ctx).rows).map((r) => r.slice(0, 2)), [["wind_speed_mean", 3.6], ["wind_dir_mean", 360]]);
});

test("MeteoSwiss: timestamp is the end of the hour in UTC; 3 s gust is wind_gust_max, 1 s gust its own variable", () => {
  const csv = "station_abbr;reference_timestamp;fkl010h0;fkl010h1;fkl010h3;dkl010h0\nGOR;05.01.2025 13:00;10.0;25.0;20.0;180\nGOR;05.01.2025 14:00;;;;\n";
  const { rows } = parseMchCsv(csv, st, ctx);
  assert.deepEqual(short(rows), [["wind_speed_mean", 36, "2025-01-05T13:00:00.000Z"], ["wind_gust_max", 72, "2025-01-05T13:00:00.000Z"], ["wind_dir_mean", 180, "2025-01-05T13:00:00.000Z"], ["wind_gust_1s", 90, "2025-01-05T13:00:00.000Z"]]);
  assert.equal(rows[0].valid_start, "2025-01-05T12:00:00.000Z");
  assert.throws(() => parseMchCsv("a;b\n1;2\n", st, ctx), /header unexpected/);
});

test("GeoSphere: unit is checked, an unasked station is an error", () => {
  const j = (unit, station = "7") => ({ timestamps: ["2025-01-10T01:00+00:00"], features: [{ properties: { station, parameters: { ff: { unit, data: [2] }, ffx: { unit, data: [5] }, dd: { unit: "°", data: [null] } } } }] });
  assert.deepEqual(short(gsaRows(j("m/s"), [{ ...st, id: "7" }], ctx).rows).map((r) => r.slice(0, 2)), [["wind_speed_mean", 7.2], ["wind_gust_max", 18]]);
  assert.throws(() => gsaRows(j("km/h"), [{ ...st, id: "7" }], ctx), /unit/);
  assert.throws(() => gsaRows(j("m/s", "8"), [{ ...st, id: "7" }], ctx), /not asked for/);
});

test("Météo-France: UTC hour, doubtful values dropped, only our station, kept lines are the raw copy", async () => {
  const lines = ["NUM_POSTE;NOM_USUEL;LAT;LON;ALTI;AAAAMMJJHH;FF;QFF;DD;QDD;FXI;QFXI", "73000001;A;45;6;2800;2025010112;5.0;1;90;1;12.0;2", "99999999;B;45;6;100;2025010112;5.0;1;90;1;12.0;1"];
  const kept = [];
  const { rows } = await parseMfCsv(lines, [{ ...st, id: "73000001" }], { ...ctx, fromMs: 0, toMs: Date.parse("2026-01-01") }, kept);
  assert.deepEqual(short(rows), [["wind_speed_mean", 18, "2025-01-01T12:00:00.000Z"], ["wind_dir_mean", 90, "2025-01-01T12:00:00.000Z"]]);
  assert.equal(kept.length, 2);
});

test("South Tyrol: CET and CEST become UTC", () => {
  assert.equal(new Date(bzTime("2025-01-01T01:00:00CET")).toISOString(), "2025-01-01T00:00:00.000Z");
  assert.equal(new Date(bzTime("2025-07-01T02:00:00CEST")).toISOString(), "2025-07-01T00:00:00.000Z");
  const { rows } = bzRows({ WG: [{ DATE: "2025-01-01T01:00:00CET", VALUE: 2 }], "WG.BOE": [{ DATE: "2025-01-01T01:00:00CET", VALUE: 4 }], WR: [] }, st, ctx);
  assert.deepEqual(short(rows).map((r) => r.slice(0, 2)), [["wind_speed_mean", 7.2], ["wind_gust_max", 14.4]]);
  assert.throws(() => bzTime("2025-01-01T01:00:00"), /timestamp/);
});

test("Lombardy: fixed UTC+1, operator 1 mean and 3 gust, -9999 and NA are no row", () => {
  const s = { ...st, speedSensor: "1", dirSensor: "2" };
  const x = (idsensore, idoperatore, valore, stato = "VA") => ({ idsensore, idoperatore, valore, stato, data: "2026-12-23T01:00:00.000" });
  const { rows } = lombRows([x("1", "1", "5"), x("1", "3", "-9999"), x("2", "1", "45"), x("1", "4", "9")], s, ctx);
  assert.deepEqual(short(rows), [["wind_speed_mean", 18, "2026-12-23T00:00:00.000Z"], ["wind_dir_mean", 45, "2026-12-23T00:00:00.000Z"]]);
  assert.equal(lombRows([x("1", "1", "5", "NA")], s, ctx).rows.length, 0);
});

test("JMA snapshot and download CSV", () => {
  assert.equal(jmaDir(16), 360); assert.equal(jmaDir(4), 90); assert.equal(jmaDir(0), null);
  const at = Date.parse("2026-12-23T00:00:00Z");
  assert.deepEqual(short(jmaRows({ X: { wind: [3, 0], windDirection: [8, 0] } }, [st], at, ctx).rows).map((r) => r.slice(0, 2)), [["wind_speed_mean", 10.8], ["wind_dir_mean", 180]]);
  assert.equal(jmaRows({ X: { wind: [3, 1] } }, [st], at, ctx).rows.length, 0);
  const csv = ["ダウンロードした時刻：x", "", ",甲,甲,甲,甲,甲,乙,乙,乙,乙,乙",
    "年月日時,風速(m/s),風速(m/s),風速(m/s),風速(m/s),風速(m/s),風速(m/s),風速(m/s),風速(m/s),風速(m/s),風速(m/s)",
    ",,,風向,風向,,,,風向,風向,", ",,品質情報,,品質情報,均質番号,,品質情報,,品質情報,均質番号",
    "2021/1/10 1:00:00,2.0,8,西,8,1,3.0,5,静穏,8,1", "2021/1/10 2:00:00,1.0,4,西,8,1,,1,,1,1"].join("\r\n");
  const two = [{ ...st, jaName: "甲" }, { ...st, id: "Y", station_id: "net:Y", jaName: "乙" }];
  const { rows } = parseJmaCsv(csv, two, ctx);
  assert.deepEqual(rows.map((r) => [r.station_id, r.variable, r.value, r.valid_end]), [
    ["net:X", "wind_speed_mean", 7.2, "2021-01-09T16:00:00.000Z"], ["net:X", "wind_dir_mean", 270, "2021-01-09T16:00:00.000Z"],
    ["net:Y", "wind_speed_mean", 10.8, "2021-01-09T16:00:00.000Z"]]);
  assert.throws(() => parseJmaCsv(csv, two.slice(0, 1), ctx), /blocks/);
  assert.throws(() => parseJmaCsv(csv, [two[1], two[0]], ctx), /expected/);
});

test("SMHI and GHCNh", () => {
  const m = parseSmhiCsv("Stationsnamn;x\nDatum;Tid (UTC);Vindhastighet;Kvalitet\n2025-01-01;00:00:00;4.0;G\n2025-01-01;01:00:00;;Y\n");
  assert.equal(m.size, 1);
  assert.deepEqual(short(smhiRows({ speed: m, dir: new Map(), gust: new Map() }, st, ctx).rows), [["wind_speed_mean", 14.4, "2025-01-01T00:00:00.000Z"]]);
  const psv = "STATION|DATE|wind_speed|wind_speed_Quality_Code|wind_gust|wind_gust_Quality_Code|wind_direction|wind_direction_Quality_Code\n" +
    "X|2025-01-01T00:00:00|5|1|9|3|999|1\nX|2025-01-01T00:00:00|6|1||||\nX|2025-01-01T01:00:00|||||180|1\n";
  assert.deepEqual(short(parseGhcnh(psv, st, ctx).rows), [["wind_speed_mean", 18, "2025-01-01T00:00:00.000Z"]]);
  const f = frostRows({ data: [{ referenceTime: "2025-01-01T00:00:00.000Z", observations: [{ elementId: "wind_speed", value: 2, unit: "m/s" }, { elementId: "max(wind_speed_of_gust PT1H)", value: 6, unit: "m/s" }] }] }, st, ctx);
  assert.deepEqual(short(f.rows).map((r) => r.slice(0, 2)), [["wind_speed_mean", 7.2], ["wind_gust_max", 21.6]]);
});

test("station choice: height match first, near stations kept, METAR twin of a national station dropped", () => {
  const resorts = [{ id: "a", latlon: [46, 7] }];
  const mk = (net, id, dlat, elev) => ({ net, id, name: id, lat: 46 + dlat, lon: 7, elev });
  const chosen = selectStations([mk("slf", "ridge", 0.2, 3000), mk("slf", "valley", 0.1, 500), mk("slf", "base", 0.01, 400), mk("iem", "twin", 0.201, 3000), mk("slf", "far", 1, 3000)], resorts, { a: 3100 }, { perResort: 1 });
  assert.deepEqual(chosen.map((s) => [s.id, s.resorts[0][2]]), [["base", -2700], ["ridge", -100]]);
  assert.equal(stationId({ net: "slf", id: "ZER1" }), "imis:ZER1");
});

test("HTTP: 403 is not retried, 500 is retried visibly then fails", async () => {
  let n = 0; const logs = [];
  const res = (status) => async () => { n++; return { status, ok: false, headers: new Headers() }; };
  await assert.rejects(makeHttp({ fetchImpl: res(403), sleepFn: async () => {} }).get("https://x/y"), Refused);
  assert.equal(n, 1);
  n = 0;
  await assert.rejects(makeHttp({ fetchImpl: res(500), sleepFn: async () => {}, log: (s) => logs.push(s) }).get("https://x/y"), /HTTP 500/);
  assert.equal(n, 4); assert.equal(logs.length, 3);
  assert.equal(await makeHttp({ fetchImpl: res(404), sleepFn: async () => {} }).get("https://x/y"), null);
});

test("winters run newest first; a marker covers only what it says", () => {
  const w = winters(Date.parse("2020-10-01"), Date.parse("2026-12-23"));
  assert.equal(w.length, 7);
  assert.equal(new Date(w[0].from).toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(new Date(w.at(-1).from).toISOString(), "2020-10-01T00:00:00.000Z");
  assert.ok(covered({ from: "2020-10-01T00:00:00Z", to: "2021-10-01T00:00:00Z" }, w.at(-1)));
  assert.ok(!covered({ from: "2021-01-01T00:00:00Z", to: "2021-10-01T00:00:00Z" }, w.at(-1)));
  assert.equal(markerKey({ net: "slf", id: "ZER1" }, "2020-21"), "windworld-slf-ZER1-2020-21");
});

function fake(name, fetch) { NETWORKS[name] = { history: true, live: true, groups: (l) => l.map((s) => [s]), fetch }; }
const sink = () => { const got = { rows: [], markers: [] }; return { got, add: async (rows, m) => { got.rows.push(...rows); if (m) got.markers.push(m); } }; };

test("backfill: a failed unit gets no marker and is reported; refusal stops the network; done units are skipped", async () => {
  const day = (ms) => new Date(ms).toISOString();
  fake("t1", async ([s], c) => { if (s.id === "bad") throw new Error("boom"); return { rows: [{ station_id: s.station_id, variable: "wind_speed_mean", value: 1, valid_end: day(c.fromMs + 3600e3) }], rejected: [] }; });
  fake("t2", async () => { throw new Refused("403"); });
  const mk = (net, id) => ({ net, id, station_id: `${net}:${id}` });
  const args = { nets: ["t1", "t2"], stations: [mk("t1", "ok"), mk("t1", "bad"), mk("t2", "a"), mk("t2", "b")], from: Date.parse("2023-10-01"), to: Date.parse("2025-10-01"), deadline: Infinity, ctx, say: () => {}, clock: () => Date.parse("2026-12-23") };
  const w = sink();
  const r = await runBackfill({ ...args, done: {}, writer: w });
  assert.deepEqual(w.got.markers.map((m) => m.key), ["windworld-t1-ok-2024-25", "windworld-t1-ok-2023-24"]);
  assert.equal(r.failures.filter((f) => f.startsWith("t2")).length, 1);
  assert.equal(r.unrun.length, 3);
  assert.equal(r.failures.filter((f) => f.startsWith("t1")).length, 2);
  const again = await runBackfill({ ...args, nets: ["t1"], done: Object.fromEntries(w.got.markers.map((m) => [`${m.key}.json`, m])), writer: sink() });
  assert.equal(again.skipped, 2);
});

test("live: overlap window, current stations skipped, state moves only for stations that succeeded", async () => {
  const now = Date.parse("2026-12-23T12:00:00Z");
  const asked = [];
  fake("t3", async ([s], c) => { asked.push([s.id, new Date(c.fromMs).toISOString()]); if (s.id === "bad") throw new Error("boom"); return { rows: [{ station_id: s.station_id, valid_end: "2026-12-23T11:30:00.000Z" }], rejected: [] }; });
  const mk = (id) => ({ net: "t3", id, station_id: `t3:${id}` });
  const state = { stations: { "t3:old": "2026-12-23T06:00:00.000Z", "t3:fresh": "2026-12-23T11:30:00.000Z", "t3:bad": "2026-12-23T06:00:00.000Z" } };
  const r = await runLive({ nets: ["t3"], stations: [mk("old"), mk("fresh"), mk("bad"), mk("new")], state, now, ctx, writer: sink(), say: () => {} });
  assert.deepEqual(asked, [["old", "2026-12-23T03:00:00.000Z"], ["bad", "2026-12-23T03:00:00.000Z"], ["new", "2026-12-21T12:00:00.000Z"]]);
  assert.equal(r.state.stations["t3:old"], "2026-12-23T11:30:00.000Z");
  assert.equal(r.state.stations["t3:bad"], "2026-12-23T06:00:00.000Z");
  assert.equal(r.failures.length, 1);
  assert.equal(liveFrom({ retentionH: 24 }, "2026-12-01T00:00:00Z", now), now - 24 * 3600e3);
});

test("a network that needs a key is skipped with a note when asked for all, and fails when asked for by name", () => {
  assert.ok(chooseNets("all", {}).skipped[0].includes("FROST_CLIENT_ID"));
  assert.ok(!chooseNets("all", {}).nets.includes("frost"));
  assert.throws(() => chooseNets("frost", {}), /FROST_CLIENT_ID/);
  assert.ok(PRIORITY.every((n) => NETWORKS[n]));
});
