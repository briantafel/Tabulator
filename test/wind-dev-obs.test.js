import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, cpSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { run, pyIo, windowFor } from "../scripts/archive/wind-dev-obs.js";

const NOW = new Date("2027-01-05T12:00:00Z");
const at = (sid, lat, lon) => ({ [sid]: { pool: "past", name: sid, lat, lon, elev_m: 2500 } });
const STATIONS = { ...at("hads:TADC1", 39.43, -120.29), ...at("hads:HVSC1", 38.78, -119.9), ...at("rwis:UTMON", 40.6, -111.2), ...at("hads:HDP", 40.579031, -111.631525) };
const track = (hads, rwis = []) => ({ readings: { source_this_winter: { "iem-hads": hads, "iem-rwis": rwis } } });
const LISTED = [{ id: "TADC1", name: "T", elev: 2500, iem: "TADC1" }, { id: "HVSC1", name: "H", elev: 2400 }, { id: "UTMON", name: "M", elev: 2800, iem: "UTMON" }];

/** A made-up IEM and NWS. Readings every hour of the 3 days before `now`: 10 mph, gust 20 mph, NWS saying the same in km/h. */
function fakeWeb(asked, { down = [] } = {}) {
  const hours = [...Array(72)].map((_, i) => new Date(NOW.getTime() - (72 - i) * 3600e3).toISOString().slice(0, 19));
  return async (url) => {
    asked.push(String(url));
    const u = new URL(url), id = u.searchParams.get("stations") ?? u.pathname.split("/").at(-1).replace(".json", "");
    const reply = (status, text) => ({ ok: status === 200, status, text: async () => text });
    const pos = STATIONS[`hads:${id}`] ?? STATIONS[`rwis:${id}`];
    if (u.host === "api.weather.gov") {
      const st = u.pathname.split("/")[2];
      if (u.pathname.endsWith("/observations")) return reply(200, JSON.stringify({ features: hours.map((h) => ({ properties: { timestamp: `${h}Z`, windSpeed: { value: 16.09344, unitCode: "wmoUnit:km_h-1" } } })) }));
      const m = STATIONS[`hads:${st}`] ?? STATIONS[`rwis:${st}`];
      return reply(200, JSON.stringify({ geometry: { coordinates: [m.lon, m.lat] } }));
    }
    if (u.pathname.startsWith("/api/1/station/")) return reply(200, JSON.stringify({ data: [{ network: id === "UTMON" ? "UT_RWIS" : "CA_DCP", latitude: pos.lat, longitude: pos.lon, elevation: pos.elev_m }] }));
    if (down.includes(id)) return reply(403, "no");
    if (u.pathname.endsWith("hads.py")) return reply(200, `station,utc_valid,USIRGZ,UPHRGZ\n${hours.map((h) => `${id},${h.replace("T", " ")},10,20`).join("\n")}\n`);
    return reply(200, `station,obtime,sknt,gust,drct\n${hours.map((h) => `${id},${h.replace("T", " ")},10,20,180`).join("\n")}\n`);
  };
}
const csv = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.(json|gz|parquet)$/.test(f)).sort() : []);
/** The real guard and folder bucket; the parquet step (duckdb) stands in as a copy of the rows. */
async function go(t, opts = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "wdo-")), asked = [], said = [];
  const real = globalThis.fetch;
  globalThis.fetch = fakeWeb(asked, opts);
  t.after(() => { globalThis.fetch = real; });
  const parquet = (rowsDir, outDir, runId) => { mkdirSync(outDir, { recursive: true }); const to = join(outDir, `${runId}.parquet`); cpSync(join(rowsDir, "wind-obs.ndjson.gz"), to); return to; };
  const code = await run({ work: join(dir, "w"), io: pyIo(join(dir, "b"), join(dir, "w")), now: opts.now ?? NOW, track: opts.track ?? track(["hads:TADC1", "hads:HVSC1"], ["rwis:UTMON"]),
    stations: STATIONS, listed: LISTED, parquet, say: (x) => said.push(x) });
  return { dir, code, asked, said, obs: join(dir, "b", "wind/dev/obs") };
}

test("the first fetch starts on 1 December, writes only under wind/dev/obs, and a second one the same day asks nothing", async (t) => {
  const a = await go(t);
  assert.equal(a.code, 0, a.said.join("\n"));
  assert.ok(a.asked.some((u) => u.includes("hads.py?stations=TADC1&sts=2026-12-01T00:00Z&ets=2027-01-06T00:00Z")));
  assert.deepEqual(readdirSync(join(a.dir, "b")), ["wind"]);
  assert.deepEqual(readdirSync(join(a.dir, "b/wind/dev")), ["obs"]);
  const files = csv(a.obs);
  assert.equal(files.filter((f) => f.startsWith("month=2027-01")).length, 3);
  const month = files.find((f) => f.startsWith("month=2027-01") && f.includes("hads-TADC1"));
  const rows = gunzipSync(readFileSync(join(a.obs, month))).toString().trim().split("\n").map((l) => JSON.parse(l));
  const gust = rows.find((r) => r.variable === "wind_gust_max");
  assert.deepEqual([gust.station_id, gust.model, gust.period_label, gust.value, gust.source], ["hads:TADC1", "iem-hads", "1h", 32.19, "wind-obs"]);
  const marker = JSON.parse(readFileSync(join(a.obs, files.find((f) => f.startsWith("done") && f.includes("hads-TADC1"))), "utf8"));
  assert.deepEqual([marker.column, marker.asked_on, marker.newest], ["UPHRGZ", "2027-01-05", "2027-01-05T11:00:00.000Z"]);
  const b = await go(t, { dir: a.dir });
  assert.equal(b.code, 0);
  assert.deepEqual(b.asked, []);
  assert.ok(b.said.some((x) => x.includes("3 already fetched today (skipped), 0 to fetch")));
  const c = await go(t, { dir: a.dir, now: new Date("2027-01-12T12:00:00Z") });
  assert.ok(c.asked.some((u) => u.includes("stations=TADC1&sts=2027-01-02T00:00Z")), "from the newest held day minus 3");
});

test("a station that fails is named, leaves no marker, and the others stay uploaded", async (t) => {
  const a = await go(t, { down: ["UTMON"] });
  assert.equal(a.code, 1);
  assert.ok(a.said.some((x) => x.startsWith("FAILED rwis:UTMON:") && x.includes("403")));
  const files = csv(a.obs);
  assert.ok(files.some((f) => f.includes("hads-TADC1")) && !files.some((f) => f.includes("UTMON")));
});

test("a locked station in the list stops the run before anything is asked", async (t) => {
  await assert.rejects(go(t, { track: track(["hads:TADC1", "hads:HDP"]) }), /locked or held stations: hads:HDP/);
});

test("the guard's command writes nothing outside wind/dev/obs", () => {
  const dir = mkdtempSync(join(tmpdir(), "wdo-")), io = pyIo(join(dir, "b"), dir);
  for (const key of ["wind/dev/week/x", "archive/source=wind-obs/x", "wind/dev/obs/../week/x"]) assert.throws(() => io.put(key, import.meta.filename));
  assert.ok(!existsSync(join(dir, "b")));
});

test("the window never starts before 1 December and a station with nothing held is asked again", () => {
  assert.deepEqual(windowFor("a", [], NOW), { from: "2026-12-01", to: "2027-01-06", month: "2026-12" });
  assert.equal(windowFor("a", [{ station_id: "a", newest: "2026-12-02T00:00:00Z", asked_on: "2027-01-04" }], NOW).from, "2026-12-01");
  assert.equal(windowFor("a", [{ station_id: "a", newest: null, asked_on: "2027-01-05" }], NOW).from, "2026-12-01");
});
