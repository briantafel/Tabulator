import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { observedFor, withObserved, NO_OBSERVED } from "../src/lib/observed.js";
import { score } from "../src/lib/scoring.js";
import { rankParts } from "../src/lib/rank.js";
import { parseFlags, resolveFlags } from "../src/lib/flags.js";
import { collectBcDepth, bcDepths, readDaily } from "../scripts/season/bc.js";

const T = "2026-12-22";
const station = (depthCm, then, asOf = "2026-12-21") => ({ asOf, depthCm, station: { name: "S" }, depthSeries: [["2026-12-18", then], ["2026-12-19", then], ["2026-12-20", then], [asOf, depthCm]] });

test("the gain adds each day's rise, so settling does not cancel it; a missing middle day is blank", () => {
  const s = (series) => ({ resorts: { a: { asOf: "2026-12-21", depthCm: 100, depthSeries: series } } });
  assert.equal(observedFor(s([["2026-12-18", 100], ["2026-12-19", 130], ["2026-12-20", 110], ["2026-12-21", 100]]), "a", T).gainCm, 30);
  assert.equal(observedFor(s([["2026-12-18", 80], ["2026-12-20", 90], ["2026-12-21", 100]]), "a", T).gainCm, null);
});

test("station depth and 3 day gain; settling is 0 gained, an unknown day is blank", () => {
  assert.deepEqual(observedFor({ resorts: { a: station(107, 69) } }, "a", T), { ...NO_OBSERVED, source: "snotel", depthCm: 107, gainCm: 38, asOf: "2026-12-21", station: "S" });
  assert.equal(observedFor({ resorts: { a: station(81, 89) } }, "a", T).gainCm, 0);
  assert.equal(observedFor({ resorts: { a: station(81, null) } }, "a", T).gainCm, null);
  assert.equal(observedFor({ bcDepth: { a: station(50, 40) } }, "a", T).source, "bc");
});

test("old, missing or unpaired is blank, never 0", () => {
  assert.equal(observedFor({ resorts: { a: station(107, 69, "2026-12-19") } }, "a", T), NO_OBSERVED);
  assert.equal(observedFor({ resorts: { a: station(null, 69) } }, "a", T), NO_OBSERVED);
  assert.equal(observedFor(null, "a", T), NO_OBSERVED);
});

test("no station depth: a fresh resort report, never a carried one; a printed 0 is not reported", () => {
  const reported = { baseCm: 0, summitCm: 90, days: [["2026-12-19", 5], ["2026-12-20", 0], ["2026-12-21", 7]] };
  const s = (extra) => ({ resorts: { a: { asOf: "2026-12-21", depthCm: null, reported: { ...reported, ...extra } } } });
  assert.deepEqual(observedFor(s(), "a", T), { ...NO_OBSERVED, source: "resort", asOf: "2026-12-21", topCm: 90, gainCm: 12 });
  assert.equal(observedFor(s({ stale: true }), "a", T), NO_OBSERVED);
});

test("ranking: blank drops the term, Snow-Forecast's history is never used; switch off keeps it", () => {
  const resort = { id: "a", days: [{ snow: 10, tempMax: -5, tempMin: -10, windMax: 10 }] };
  const history = { "2026-12-19": { a: 5 }, "2026-12-20": { a: 5 }, "2026-12-21": { a: 5 } };
  assert.equal(score(resort, 0, 0, history, T).before, 15);
  const on = score(withObserved({ resorts: [resort], season: null }, T).resorts[0], 0, 0, history, T);
  assert.equal(on.before, null);
  assert.equal(rankParts(on).base, undefined);
});

test("the switch: a Settings row, preview in flags.json (each phone opts in until Brian rules on the ranking change)", async () => {
  const modes = parseFlags(JSON.parse(await readFile(new URL("../public/flags.json", import.meta.url), "utf8")));
  assert.equal(resolveFlags(modes, {})["season.observedDepth"], false);
  assert.equal(resolveFlags(modes, { "season.observedDepth": true })["season.observedDepth"], true);
});

test("bc pillows: 08:00 UTC reading, blank and negative are missing, highest current station speaks", async () => {
  const wanted = new Map([["1A", { lat: 1, lon: 1 }], ["2B", { lat: 1, lon: 1 }]]);
  const lines = ["DATE(UTC),1A Low,2B High", "2026-12-18 08:00,40,", "2026-12-21 08:00,55,-3", "2026-12-21 09:00,99,99"];
  const readings = await readDaily(lines, wanted, { from: "2026-12-01", fetchedAt: "f" });
  const pick = (id, elevation_m) => ({ resort: "r", km: 1, station: { id, name: id, elevation_m } });
  const out = bcDepths([pick("1A", 1000), pick("2B", 2000)], readings, { today: T });
  assert.equal(out.r.station.id, "1A");
  assert.deepEqual(out.r.depthSeries, [["2026-12-18", 40], ["2026-12-21", 55]]);
});

test("bc pillows: skips a current copy, and fails loudly on a bad answer", async () => {
  const prev = { bcDepth: { r: {} }, bcDepthFetchedAt: "2026-12-22T10:00:00.000Z" };
  const logs = [];
  const got = await collectBcDepth([], prev, { now: new Date("2026-12-22T14:00:00Z"), log: (m) => logs.push(m), fetchImpl: () => assert.fail("fetched") });
  assert.deepEqual(got.bcDepth, prev.bcDepth);
  assert.match(logs[0], /skipped/);
  await assert.rejects(collectBcDepth([], null, { fetchImpl: async () => ({ ok: false, status: 503 }) }), /HTTP 503/);
});
