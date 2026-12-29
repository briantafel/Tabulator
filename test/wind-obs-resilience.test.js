import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, eccWindows, judgeGap, badStation, GRACE_H, CATCHUP_MAX_H } from "../scripts/archive/wind-obs.js";

const NOW = "2026-12-18T10:08:00.000Z", NOWMS = Date.parse(NOW), H = 3600e3;
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
const ago = (h) => iso(NOWMS - h * H);
const RESORTS = ["revelstoke", "whistler", "lake-louise", "fernie"].map((id, i) => ({ id, region: "Canada", nws: [51 - i * 0.01, -118 - i * 0.01] }));
let seq = 0;
const feature = (lat, lon, n = seq++) => ({ id: `f${n}`, geometry: { coordinates: [lon, lat, 445] }, properties: { "msc_id-value": `s${n}`, "stn_nam-value": "REVELSTOKE", "date_tm-value": "2026-12-18T09:50:00.000Z",
  avg_wnd_spd_10m_pst10mts: 12, "avg_wnd_spd_10m_pst10mts-uom": "km/h", max_wnd_spd_10m_pst10mts: 31, "max_wnd_spd_10m_pst10mts-uom": "km/h" } });
const okRes = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body), headers: new Headers() });
const badRes = (status) => ({ ok: false, status, text: async () => "", headers: new Headers() });
const NO_WAIT = { sleep: async () => {}, rand: () => 0 };

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "wind-")) + "/";
  await mkdir(`${root}src/data`, { recursive: true });
  await writeFile(`${root}src/data/wind-stations.json`, JSON.stringify({ nws: { "mt-rose": [{ id: "KSLD", name: "Slide", elev: 2941, km: 1.5 }] } }));
  return { root, rawDir: join(root, "raw") };
}
/** handler(url) → response | Error, for SWOB; NWS always answers with one empty observation list. */
async function run(handler, { state = null, resorts = RESORTS } = {}) {
  const { root, rawDir } = await setup();
  const calls = [], rows = [], logs = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); if (String(url).includes("api.weather.gov")) return okRes({ features: [{ geometry: { coordinates: [-119.9, 39.3] }, properties: { timestamp: "2026-12-18T10:00:00+00:00", windSpeed: { value: 18, unitCode: "wmoUnit:km_h-1" } } }] }); const r = handler(String(url), calls.length); if (r instanceof Error) throw r; return r; };
  try {
    const result = await collect({ resorts, sink: { write: (r) => rows.push(r) }, rawDir, fetchedAt: NOW, runId: "r", log: (l) => logs.push(l), state, root, net: NO_WAIT });
    return { result, calls: calls.filter((u) => u.includes("swob")), rows, logs };
  } finally { globalThis.fetch = realFetch; }
}
const good = () => okRes({ features: [feature(51, -118)] });
const dead = () => new TypeError("fetch failed");

test("timeout then success: collected, nothing failed, retry counted", async () => {
  let n = 0;
  const { result, rows } = await run(() => (n++ === 0 ? Object.assign(new Error("timeout"), { name: "TimeoutError" }) : good()), { resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []); assert.deepEqual(result.warnings, []);
  assert.equal(result.netStats.recovered, 1);
  assert.ok(rows.some((r) => r.variable === "wind_speed_mean"));
});

test("the 2026-12-18 shape: ECCC down for one run, last archived 1 h ago -> warning, green, state NOT advanced, nothing written as zero", async () => {
  const state = { version: 1, eccc: Object.fromEntries(RESORTS.map((r) => [r.id, ago(1)])) };
  const { result, rows, calls } = await run(dead, { state });
  assert.equal(result.ok, true);
  assert.equal(result.failures.length, 0);
  assert.equal(result.warnings.length, RESORTS.length);
  assert.match(result.warnings[0], /revelstoke: network; 1\.0 h uncovered since .* re-taken by the next run/);
  assert.deepEqual(result.state.eccc, state.eccc);                       // unchanged: the catch-up window stays open
  assert.equal(rows.filter((r) => r.station_id?.startsWith("eccc:")).length, 0);   // missing is no row, never 0
  assert.ok(calls.length <= 3 * 3 + 1);                                  // breaker: 3 resorts x 3 tries, the 4th not tried
});

test("ECCC down for longer than the grace period -> hard failure naming the resort, the gap and the recovery deadline", async () => {
  const state = { version: 1, eccc: Object.fromEntries(RESORTS.map((r) => [r.id, ago(GRACE_H + 2)])) };
  const { result } = await run(dead, { state });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /eccc revelstoke: 5\.\d h uncovered since 2026-12-18T05:08:00Z \(network\); still recoverable by the next successful run until 2026-12-19T05:08:00Z/);
});

test("no catch-up state: a failed query cannot be shown to be short, so it fails the run", async () => {
  const { result } = await run(dead, { state: null, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /no record of when revelstoke was last archived/);
});

test("catch-up: after 8 missed hours the next successful run re-takes them in 6 h chunks and advances the state", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(8) } };
  const { result, calls } = await run(good, { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  const ranges = calls.map((u) => decodeURIComponent(u.match(/datetime=([^&]+)/)[1]).split("/"));
  assert.equal(ranges[0][0], iso(NOWMS - 9 * H));   // starts 1 h before the last covered point
  assert.equal(ranges[0][1], ranges[1][0]);                                  // contiguous chunks
  assert.equal(ranges[1][1], iso(NOWMS));
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS));
  assert.match(result.recovered[0], /revelstoke \(re-took 12 h/);
});

test("catch-up that fails half way keeps the part that landed and measures the gap from there", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(8) } };
  let n = 0;
  const { result } = await run(() => (n++ === 0 ? good() : dead()), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS - 9 * H + 6 * H));    // end of the first chunk
  assert.equal(result.ok, true);                                             // 3.0 h uncovered is inside the grace
  assert.match(result.warnings[0], /3\.0 h uncovered/);
});

test("5xx that persists is a transient gap; a 403 is a hard failure after ONE attempt", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(1) } };
  let r = await run(() => badRes(503), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(r.result.ok, true); assert.match(r.result.warnings[0], /5xx/); assert.equal(r.calls.length, 3);
  r = await run(() => badRes(403), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(r.result.ok, false); assert.match(r.result.failures[0], /4xx \(not a network blip\)/); assert.equal(r.calls.length, 1);
});

test("a response as full as the limit is truncated: loud, nothing archived from it", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(1) } };
  const { result, rows } = await run(() => okRes({ features: Array.from({ length: 2000 }, () => feature(51, -118)) }), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /truncated.*even for/);
  assert.equal(rows.filter((x) => x.station_id?.startsWith("eccc:")).length, 0);
});

test("a window that comes back full is halved until it fits: every sub-window is archived, boundary duplicates dropped", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(1) } };
  const span = (u) => { const [a, b] = decodeURIComponent(u.match(/datetime=([^&]+)/)[1]).split("/").map(Date.parse); return b - a; };
  const shared = feature(51, -118);   // sits on a sub-window boundary: returned by both halves
  const { result, rows, calls } = await run((u) => okRes({ features: span(u) > 3 * H ? Array.from({ length: 2000 }, () => feature(51, -118)) : [shared, feature(51, -118)] }), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, true, result.failures.join("|"));
  assert.equal(calls.length, 3);                                              // 6 h full -> two 3 h halves
  assert.equal(result.netStats.window_splits, 1);
  assert.equal(rows.filter((x) => x.variable === "wind_speed_mean" && x.station_id.startsWith("eccc:")).length, 3);   // shared counted once + 2 distinct
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS));
});

test("a server that states numberMatched is believed over the page size", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(1) } };
  let n = 0;
  const { result, calls } = await run(() => (n++ === 0 ? okRes({ numberMatched: 40, features: [feature(51, -118), feature(51, -118)] }) : okRes({ numberMatched: 1, features: [feature(51, -118)] })), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, true); assert.equal(calls.length, 3);   // 2 of 40 returned -> halved, though far below 2000
});

test("one station seen from two resorts' boxes is written once per run", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(1), whistler: ago(1) } };
  const f = feature(51, -118, 7);
  const { rows } = await run(() => okRes({ features: [f] }), { state, resorts: RESORTS.slice(0, 2) });
  assert.equal(rows.filter((x) => x.variable === "wind_speed_mean" && x.station_id.startsWith("eccc:")).length, 1);
  assert.equal(rows.filter((x) => x.kind === "mapping" && x.station_id === "eccc:s7").length, 2);   // mapping per resort is kept
});

test("api.weather.gov down: the NWS loop stops after a few stations instead of burning the timeout", async () => {
  const { root, rawDir } = await setup();
  await writeFile(`${root}src/data/wind-stations.json`, JSON.stringify({ nws: { x: Array.from({ length: 30 }, (_, i) => ({ id: `K${i}`, name: "n", elev: 1, km: 1 })) } }));
  let nws = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => { if (String(u).includes("api.weather.gov")) { nws++; throw new TypeError("fetch failed"); } return okRes({ features: [feature(51, -118)] }); };
  try {
    const r = await collect({ resorts: RESORTS.slice(0, 1), sink: { write() {} }, rawDir, fetchedAt: NOW, runId: "r", log() {}, state: { version: 1, eccc: { revelstoke: ago(1) } }, root, net: NO_WAIT });
    assert.equal(r.ok, false);
    assert.ok(nws <= 5 * 3, `${nws} requests`);
    assert.ok(r.failures.some((f) => /not tried/.test(f)));
  } finally { globalThis.fetch = real; }
});

test("nothing archived for more than the catch-up reach is reported as lost for good", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(CATCHUP_MAX_H + 5) } };
  const { result } = await run(good, { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /LOST for good/);
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS));                      // reported once, then the state moves on
});

test("eccWindows / judgeGap: normal run is the last 6 h; grace boundary", () => {
  const w = eccWindows(NOWMS, ago(0.5));
  assert.equal(w.windows.length, 1); assert.equal(w.windows[0][0], NOWMS - 6 * H); assert.equal(w.lost, null);
  const e = Object.assign(new Error("x"), { transient: true, kind: "network" });
  const args = { id: "x", err: e, nowMs: NOWMS, windowFrom: NOWMS - 6 * H, windowTo: NOWMS };
  assert.equal(judgeGap({ ...args, coveredUntil: ago(GRACE_H) }).hard, false);
  assert.equal(judgeGap({ ...args, coveredUntil: ago(GRACE_H + 0.1) }).hard, true);
});

test("a listed station NWS puts over 5 km from the listed position is rejected loudly and writes nothing", async () => {
  const { root, rawDir } = await setup();
  await writeFile(`${root}src/data/wind-stations.json`, JSON.stringify({ nws: { "mt-rose": [{ id: "GOOD", name: "g", elev: 1, km: 1, lat: 39.31, lon: -119.9 }, { id: "FAR", name: "f", elev: 1, km: 1, lat: 43.57, lon: -111.22 }] } }));
  const realFetch = globalThis.fetch, rows = [];
  globalThis.fetch = async () => okRes({ features: [{ geometry: { coordinates: [-119.9, 39.3] }, properties: { timestamp: "2026-12-18T10:00:00+00:00", windSpeed: { value: 18, unitCode: "wmoUnit:km_h-1" } } }] });
  try {
    const r = await collect({ resorts: [], sink: { write: (x) => rows.push(x) }, rawDir, fetchedAt: NOW, runId: "r", log() {}, root, net: NO_WAIT });
    assert.equal(r.ok, false);
    assert.match(r.failures.join(), /nws FAR: NWS position is \d+\.\d km from the listed/);
    assert.ok(rows.some((x) => x.station_id === "nws:GOOD"));
    assert.ok(!rows.some((x) => x.station_id === "nws:FAR"));
  } finally { globalThis.fetch = realFetch; }
});

test("one impossible reading (-0.1, Revelstoke 2026-12-26): that value is dropped and reported, the rest is kept and the state advances", async () => {
  const state = { version: 1, eccc: { revelstoke: ago(8) } };
  const f = feature(51, -118); f.properties.avg_wnd_spd_10m_pst10mts = -0.1;
  const { result, rows } = await run(() => okRes({ features: [f] }), { state, resorts: RESORTS.slice(0, 1) });
  assert.equal(result.ok, true);
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS));
  const mine = rows.filter((r) => r.station_id === `eccc:${f.properties["msc_id-value"]}` && r.kind === "observation");
  assert.deepEqual(mine.map((r) => r.variable), ["wind_gust_max"]);        // missing, never 0
  assert.equal(result.rejected.length, 1);                                 // both chunks see it, counted once
  assert.match(result.rejected[0], /eccc:s\d+ \(near revelstoke\): 1 impossible speed value\(s\) dropped, e\.g\. implausible wind_speed_mean -0\.1/);
});

/** `n` hourly-style readings of one station; `bad(i)` names the fields that are impossible in reading i. */
const readings = (station, n, bad = () => [], lon = -118) => Array.from({ length: n }, (_, i) => {
  const f = feature(51, lon);
  f.properties["msc_id-value"] = station;
  f.properties["date_tm-value"] = iso(NOWMS - (i + 1) * 600e3);
  for (const k of bad(i)) f.properties[k] = -99;
  return f;
});
const MEAN = "avg_wnd_spd_10m_pst10mts", GUST = "max_wnd_spd_10m_pst10mts";
const once = (features, state = { version: 1, eccc: { revelstoke: ago(1) } }) => run(() => okRes({ features }), { state, resorts: RESORTS.slice(0, 1) });

test("an hourly station that is entirely broken (14 values) fails the run, although it can never reach BAD_MIN", async () => {
  const { result, rows } = await once([...readings("dead", 7, () => [MEAN, GUST]), ...readings("fine", 40)]);
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /^eccc-bad-values eccc:dead \(near revelstoke\): 14 of 14 speed values dropped, most of them/);
  assert.equal(rows.filter((r) => r.station_id === "eccc:fine" && r.variable === "wind_speed_mean").length, 40);   // good stations kept
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS));
});

test("one dead sensor (every mean bad, every gust good) fails; a busy neighbour does not mask it", async () => {
  const { result } = await once([...readings("half", 6, () => [MEAN]), ...readings("busy", 200)]);
  assert.equal(result.ok, false);
  assert.match(result.failures[0], /eccc:half .*6 of 6 wind_speed_mean values dropped/);
});

test("below the small minimum, or not mostly bad, stays a warning", async () => {
  for (const features of [readings("few", 2, () => [MEAN, GUST]), readings("some", 14, (i) => (i < 5 ? [MEAN] : [])), readings("glitch", 7, (i) => (i ? [] : [MEAN]))]) {
    const { result } = await once([...features, ...readings("fine", 3)]);
    assert.equal(result.ok, true, result.failures.join());
    assert.equal(result.rejected.length, 1);
  }
});

test("badStation: the large share rule still applies per station", () => {
  const tally = (bad, good) => new Map([["wind_speed_mean", { bad: { size: bad }, good: { size: good } }]]);
  assert.equal(badStation(tally(20, 380)), null);            // exactly 5 %
  assert.match(badStation(tally(21, 200)), /over 5 %/);
  assert.equal(badStation(tally(19, 100)), null);
  assert.equal(badStation(tally(4, 0)), null);
  assert.match(badStation(tally(5, 0)), /most of them/);
});

test("the same broken station seen from two resort boxes is counted once", async () => {
  const features = readings("shared", 3, () => [MEAN]);
  const state = { version: 1, eccc: { revelstoke: ago(1), whistler: ago(1) } };
  const { result } = await run(() => okRes({ features }), { state, resorts: RESORTS.slice(0, 2) });
  assert.equal(result.ok, true);                              // 3 bad readings, not 6
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0], /3 impossible speed value/);
});

/* ---- network-wide: stations too quiet to fail one by one ---- */
const bothBad = () => [MEAN, GUST];

test("every ECCC station sending at most 4 speeds, all impossible, fails the run; good directions are kept and the state advances", async () => {
  const { result, rows } = await once(["a", "b", "c"].flatMap((id) => readings(id, 2, bothBad)));   // same times at each station: all count
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ["eccc-bad-values all stations together: 12 of 12 speed values dropped, most of them: check the feed or units"]);
  assert.equal(result.rejected.length, 3);
  assert.ok(!rows.some((r) => r.kind === "observation" && r.station_id.startsWith("eccc:") && r.unit === "km/h"));   // missing, never 0
  assert.equal(result.state.eccc.revelstoke, iso(NOWMS));
});

test("every NWS station sending at most 4 speeds, all impossible, fails although ECCC is healthy", async () => {
  const { root, rawDir } = await setup();
  await writeFile(`${root}src/data/wind-stations.json`, JSON.stringify({ nws: { x: ["KA", "KB"].map((id) => ({ id, name: id, elev: 1, km: 1 })) } }));
  const real = globalThis.fetch, rows = [];
  globalThis.fetch = async (u) => okRes({ features: String(u).includes("api.weather.gov")
    ? [0, 1, 2].map((i) => ({ geometry: { coordinates: [-119.9, 39.3] }, properties: { timestamp: iso(NOWMS - i * H), windSpeed: { value: -99, unitCode: "wmoUnit:km_h-1" }, windDirection: { value: 90 } } }))
    : readings("fine", 40) });
  try {
    const r = await collect({ resorts: RESORTS.slice(0, 1), sink: { write: (x) => rows.push(x) }, rawDir, fetchedAt: NOW, runId: "r", log() {}, root, net: NO_WAIT });
    assert.equal(r.ok, false);
    assert.deepEqual(r.failures, ["nws-bad-values all stations together: 6 of 6 speed values dropped, most of them: check the feed or units"]);
    assert.ok(rows.some((x) => x.station_id === "eccc:fine" && x.variable === "wind_speed_mean"));
    assert.ok(rows.some((x) => x.station_id === "nws:KA" && x.variable === "wind_dir_mean"));
  } finally { globalThis.fetch = real; }
});
