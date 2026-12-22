import { test } from "node:test";
import assert from "node:assert/strict";
import { circMean, combineModels, buildDay } from "../scripts/terrain3d/lib.js";

const times = [];
for (const d of ["2026-12-19", "2026-12-20", "2026-12-21"]) for (let h = 0; h < 24; h++) times.push(`${d}T${String(h).padStart(2, "0")}:00`);
const col = (f) => times.map((t, i) => f(t, i));
const resp = (snowA, snowB) => ({ hourly: { time: times,
  temperature_2m_ecmwf_ifs025: col(() => 10), temperature_2m_gem_seamless: col(() => 20), temperature_2m_gfs_seamless: col(() => null),
  cloud_cover_ecmwf_ifs025: col(() => 50), cloud_cover_gem_seamless: col(() => 70),
  wind_speed_10m_ecmwf_ifs025: col(() => 10), wind_speed_10m_gem_seamless: col(() => 20),
  wind_direction_10m_ecmwf_ifs025: col(() => 350), wind_direction_10m_gem_seamless: col(() => 10),
  snowfall_ecmwf_ifs025: col(snowA), snowfall_gem_seamless: col(snowB) } });

test("circular mean wraps around north", () => { assert.ok(Math.abs(circMean([350, 10]) % 360) < 1e-6 || Math.abs(circMean([350, 10]) - 360) < 1e-6); assert.equal(circMean([]), null); });

test("models are averaged, a model without data is dropped (never counted as 0)", () => {
  const s = combineModels(resp(() => 0, () => 0));
  assert.equal(s.temperature_2m[0], 15);
  assert.deepEqual(s.used.temperature_2m, ["ecmwf_ifs025", "gem_seamless"]);
});

test("day total comes from the blend, timing from the models", () => {
  const s = combineModels(resp((t) => (t.startsWith("2026-12-21T1") ? 0.5 : 0), (t) => (t.startsWith("2026-12-21T1") ? 0.5 : 0)));
  const d = buildDay(s, "2026-12-21", 6);
  assert.equal(d.snowCm, 6); assert.equal(d.timingKnown, true);
  assert.ok(Math.abs(d.hourly.snowTodayCm[23] - 6) < 0.05);
  assert.equal(d.hourly.snowTodayCm[9], 0); assert.equal(d.snowStartHour, 10);
  assert.equal(d.hourly.tempF.length, 24);
});

test("models show no snow but the blend does: timing unknown, spread over the day, and it says so", () => {
  const d = buildDay(combineModels(resp(() => 0, () => 0)), "2026-12-21", 4.8);
  assert.equal(d.timingKnown, false); assert.equal(d.snowStartHour, null);
  assert.ok(Math.abs(d.hourly.snowTodayCm[11] - 2.4) < 0.01);
});

test("no snow value anywhere is an error, not zero", () => {
  const r = resp(() => null, () => null);
  assert.throws(() => buildDay(combineModels(r), "2026-12-21", null), /no snow value/);
});

test("48 h rolling snow includes the days before", () => {
  const d = buildDay(combineModels(resp((t) => (t.startsWith("2026-12-20") ? 0.2 : 0), (t) => (t.startsWith("2026-12-20") ? 0.2 : 0))), "2026-12-21", 0);
  assert.ok(Math.abs(d.hourly.snow48Cm[0] - 4.8) < 0.05);
});

test("no wind from any model is null, not 0 mph from the north; a real calm stays 0", () => {
  const none = resp(() => 0, () => 0);
  for (const k of Object.keys(none.hourly)) if (k.startsWith("wind_")) delete none.hourly[k];
  const d = buildDay(combineModels(none), "2026-12-21", 0);
  assert.equal(d.windMph, null); assert.equal(d.windFromDeg, null);
  assert.equal(d.hourly.windMph[12], null);
  const still = resp(() => 0, () => 0);
  for (const k of Object.keys(still.hourly)) if (k.startsWith("wind_speed")) still.hourly[k] = col(() => 0);
  assert.equal(buildDay(combineModels(still), "2026-12-21", 0).windMph, 0);
});
