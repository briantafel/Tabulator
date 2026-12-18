import { test } from "node:test";
import assert from "node:assert/strict";
import { windDays, localToUtcMs, NBM_WIND } from "../scripts/blend/nbm-wind.js";

const blocks = (day, vals) => ["00", "06", "12", "18"].map((h, i) => [`${day}T${h}:00:00Z`, vals[i]]);
const NOW = Date.parse("2026-12-18T14:00:00Z");

test("localToUtcMs handles standard time and the DST change", () => {
  assert.equal(new Date(localToUtcMs("2026-12-18", 8, "America/Denver")).toISOString(), "2026-12-18T15:00:00.000Z");
  assert.equal(new Date(localToUtcMs("2026-03-08", 16, "America/Denver")).toISOString(), "2026-03-08T22:00:00.000Z");
  assert.equal(new Date(localToUtcMs("2026-12-18", 8, "America/Los_Angeles")).toISOString(), "2026-12-18T16:00:00.000Z");   // PST, UTC-8
});

test("a Denver day uses the 12z and 18z blocks (08:00-16:00 MST = 15:00-23:00Z) and takes their max", () => {
  const cyc = { "2026-12-18T06:00:00Z": [...blocks("2026-12-18", [99, 99, 30, 50]), ...blocks("2026-12-19", [99, 99, 99, 99])] };
  const m = windDays(cyc, "America/Denver", NOW);
  // lift hours 15:00-23:00Z overlap the 12z block (12-18Z) and the 18z block (18-24Z)
  assert.equal(m.get("2026-12-18").kmh, 50);
  assert.equal(m.get("2026-12-18").cycle, "2026-12-18T06:00:00Z");
});

test("a missing block is never zero: the day needs every overlapping block, else an older complete cycle, else nothing", () => {
  const newer = { "2026-12-18T06:00:00Z": [["2026-12-18T12:00:00Z", 30], ["2026-12-18T18:00:00Z", null]] };
  const older = { "2026-12-18T00:00:00Z": [["2026-12-18T12:00:00Z", 10], ["2026-12-18T18:00:00Z", 25]] };
  assert.equal(windDays(newer, "America/Denver", NOW).has("2026-12-18"), false);
  const both = windDays({ ...newer, ...older }, "America/Denver", NOW);
  assert.deepEqual(both.get("2026-12-18"), { kmh: 25, cycle: "2026-12-18T00:00:00Z" });
  assert.equal(windDays({ "2026-12-18T00:00:00Z": [["2026-12-18T12:00:00Z", 10]] }, "America/Denver", NOW).has("2026-12-18"), false);
  assert.equal(windDays(null, "America/Denver", NOW).size, 0);
});

test("a real zero wind is kept as zero; a cycle older than the age limit is ignored", () => {
  const calm = { "2026-12-18T06:00:00Z": [["2026-12-18T12:00:00Z", 0], ["2026-12-18T18:00:00Z", 0]] };
  assert.equal(windDays(calm, "America/Denver", NOW).get("2026-12-18").kmh, 0);
  const old = { "2026-12-15T06:00:00Z": [["2026-12-15T12:00:00Z", 40], ["2026-12-15T18:00:00Z", 40]] };
  assert.equal(windDays(old, "America/Denver", NOW).size, 0);
  assert.equal(NBM_WIND.maxAgeH, 36);
});

test("Los Angeles lift hours (16:00-00:00Z) overlap the 12z and 18z blocks", () => {
  const v = { "2026-12-18T06:00:00Z": [["2026-12-18T12:00:00Z", 10], ["2026-12-18T18:00:00Z", 40]] };
  assert.equal(windDays(v, "America/Los_Angeles", NOW).get("2026-12-18").kmh, 40);
});
