import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recover, windows, pickStations, LIMIT, DAYS } from "../scripts/archive/wind-nws-recover.js";

const H = 3600e3, NOW = Date.parse("2026-12-23T22:00:00Z");
const ST = { id: "AMB", name: "ALTA - MT BALDY", elev: 3373, lat: 40.57, lon: -111.63 };
const obs = (t, props = {}, at = [-111.63, 40.57]) => ({ geometry: { coordinates: at }, properties: { timestamp: new Date(t).toISOString(), windSpeed: { value: 10, unitCode: "wmoUnit:km_h-1" }, windGust: { value: null }, windDirection: { value: null }, ...props } });
async function run(handler, stations = [ST]) {
  const rawDir = await mkdtemp(join(tmpdir(), "nwsrec-")), rows = [], calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => { calls.push(String(u)); const u2 = new URL(u); const r = handler(Date.parse(u2.searchParams.get("start")), u2); return { ok: r.status === undefined, status: r.status ?? 200, text: async () => JSON.stringify(r), headers: new Headers() }; };
  try {
    const out = await recover({ stations, nowMs: NOW, sink: { write: (r) => rows.push(r) }, rawDir, runId: "r", log() {}, net: { sleep: async () => {}, rand: () => 0 }, pause: 0, clock: () => NOW + 1000 });
    return { out, rows, calls };
  } finally { globalThis.fetch = real; }
}

test("seven 24 h windows tile now-7d to now", () => {
  const w = windows(NOW);
  assert.equal(w.length, DAYS);
  assert.equal(w[0][0], NOW - 7 * 24 * H); assert.equal(w.at(-1)[1], NOW);
  for (let i = 1; i < w.length; i++) assert.equal(w[i][0], w[i - 1][1]);
});

test("the default stations are the 43 of the 2026-12-23 probe, all with positions; an unknown id is an error", async () => {
  const file = JSON.parse(await readFile(new URL("../src/data/wind-stations.json", import.meta.url), "utf8"));
  const picked = pickStations(file);
  assert.equal(picked.length, 43);
  assert.ok(picked.every((s) => s.lat != null && s.lon != null));
  assert.deepEqual(pickStations(file, ["AMB"]).map((s) => s.id), ["AMB"]);
  assert.throws(() => pickStations(file, ["NOPE"]), /NOPE/);
});

test("rows carry the real fetch time and the feature position, edges are written once, missing stays missing", async () => {
  const { out, rows, calls } = await run((t0) => ({ features: [obs(t0), obs(t0 + 24 * H), obs(t0 + H, { windSpeed: { value: null } })] }));
  assert.equal(out.failures.length, 0);
  assert.equal(calls.length, DAYS); assert.ok(calls[0].includes(`limit=${LIMIT}`));
  assert.equal(rows.length, DAYS + 1);
  assert.ok(rows.every((r) => r.variable === "wind_speed_mean" && r.value === 10 && r.fetched_at === new Date(NOW + 1000).toISOString() && r.lat === 40.57));
});

test("the oldest window is asked for every station before the next one", async () => {
  const { calls } = await run((t0) => ({ features: [obs(t0)] }), [ST, { ...ST, id: "ALT" }]);
  assert.deepEqual(calls.slice(0, 2).map((u) => u.split("/stations/")[1].split("/")[0]), ["AMB", "ALT"]);
});

test("a full response, a silent station, a wrong position and a failed request are failures", async () => {
  const full = await run((t0) => ({ features: Array.from({ length: LIMIT }, (_, i) => obs(t0 + i * 60e3)) }));
  assert.match(full.out.failures[0], /response is full/);
  const silent = await run(() => ({ features: [] }));
  assert.match(silent.out.failures.at(-1), /no wind rows at all/); assert.equal(silent.out.warnings.length, DAYS);
  const far = await run((t0) => ({ features: [obs(t0, {}, [-110, 40.57])] }));
  assert.equal(far.rows.length, 0); assert.match(far.out.failures[0], /station rejected/); assert.equal(far.calls.length, 1);
  const bad = await run((t0) => (t0 === NOW - 7 * 24 * H ? { status: 404 } : { features: [obs(t0 + H)] }));
  assert.equal(bad.out.failures.length, 1); assert.equal(bad.rows.length, DAYS - 1);
});
