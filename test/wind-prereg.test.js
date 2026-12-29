import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// The past-winter wind test's rules, fixed before any score. A new hash here needs a dated line in `amendments`,
// written before the freeze in change_rule. From then on neither may change.
const FIRST = "2476ea9774243f297dd96e22b43ba5ddf64f3e73112d296fe2e61a2a1f59118c";   // as first written, 2026-12-24
const SHA256 = "45509d6242b2ad7836f46b746fe64310a577a1a6db83de0bbf7c182e49fad020";
const raw = readFileSync(new URL("../scripts/wind/prereg.json", import.meta.url));
const p = JSON.parse(raw);
const HOUR = 3600e3;
const localHour = (ms) => {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: p.time_zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
  const [h, m] = f.split(":").map(Number);
  return h + m / 60;
};
const days = (w) => {
  const out = [];
  for (let t = Date.parse(`${w.first_valid_day}T00:00Z`); t <= Date.parse(`${w.last_valid_day}T00:00Z`); t += 24 * HOUR) out.push(t);
  return out;
};
/** Forecast hours of the 18z run, `lead` days before the lift day, whose instants are 08:00 to 16:00 local. */
const liftHours = (day, lead, cycle) => {
  const run = day - lead * 24 * HOUR + cycle * HOUR, out = [];
  for (let t = day + 8 * HOUR; t <= day + 30 * HOUR; t += HOUR) { const h = localHour(t); if (h >= 8 && h <= 16) out.push((t - run) / HOUR); }
  return out;
};

test("the wind rules are the ones that were fixed", () => {
  assert.equal(createHash("sha256").update(raw).digest("hex"), SHA256);
});

test("any version but the first carries dated amendments, each naming the hash it replaced", () => {
  const hash = createHash("sha256").update(raw).digest("hex");
  if (hash !== FIRST) assert.ok(p.amendments.length > 0, "the rules changed without an amendment");
  if (p.amendments.length) assert.equal(p.amendments[0].previous_sha256, FIRST);
  const replaced = p.amendments.map((a) => a.previous_sha256);
  assert.equal(new Set([...replaced, hash]).size, replaced.length + 1);
  p.amendments.forEach((a, i) => {
    assert.equal(a.number, i + 1);
    assert.match(a.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(a.previous_sha256, /^[0-9a-f]{64}$/);
    assert.ok(a.why && a.seen && a.changes.length);
  });
});

test("Brian's five answers are recorded, and any other point still open blocks the pull, counts and judge", () => {
  const items = p.pending_brian.items;
  for (const id of ["add_KMYP", "add_KC99", "under_covered_station_leaves", "hrrr_three_judging_winters", "positions_K0CO_KMYP"]) {
    const x = items.find((y) => y.id === id);
    assert.equal(x?.status, "approved", id);
    assert.equal(x.date, "2026-12-29");
  }
  for (const x of items) assert.ok(["pending", "approved", "refused"].includes(x.status), x.id);
  assert.match(p.pending_brian.rule, /refuse to run while any status is 'pending'/);
});

test("thresholds are 45 and 30 mph in km/h; no margin and no live-season rule is filled in", () => {
  assert.equal(p.event.threshold_kmh, Number((45 * 1.609344).toFixed(5)));
  assert.equal(p.diagnostic_threshold.threshold_kmh, Number((30 * 1.609344).toFixed(5)));
  assert.equal(p.margins.not_worse, null);
  assert.equal(p.margins.close, null);
  assert.equal(p.live_season.rules, null);
  assert.equal(p.public_data_only, true);
});

const winters = (s) => [...s.winters.fit, ...s.winters.judge];

test("HRRR is fitted on two winters and judged on the next three, NBM one and one; every winter is 1 Nov to 30 Apr", () => {
  const names = (k, m) => p.sources[m].winters[k].map((w) => w.winter);
  assert.deepEqual([names("fit", "hrrr"), names("judge", "hrrr")], [["2021-22", "2022-23"], ["2023-24", "2024-25", "2025-26"]]);
  assert.deepEqual([names("fit", "nbm"), names("judge", "nbm")], [["2024-25"], ["2025-26"]]);
  for (const s of Object.values(p.sources)) {
    for (const w of winters(s)) {
      const y = Number(w.winter.slice(0, 4));
      assert.deepEqual([w.first_valid_day, w.last_valid_day], [`${y}-11-01`, `${y + 1}-04-30`]);
      assert.equal(days(w).length, w.days);
    }
    assert.ok(s.winters.fit.at(-1).last_valid_day < s.winters.judge[0].first_valid_day);
  }
});

test("the run dates cover every lift day of every winter at every lead, and nothing more", () => {
  const d = (t) => new Date(t).toISOString().slice(0, 10);
  for (const s of Object.values(p.sources)) assert.deepEqual(s.run_dates, winters(s).map((w) => [
    d(Date.parse(w.first_valid_day) - Math.max(...s.leads) * 24 * HOUR), d(Date.parse(w.last_valid_day) - Math.min(...s.leads) * 24 * HOUR)]));
});

test("forecast rows have their own key: model, run and hour are all in it", () => {
  assert.deepEqual(p.forecast_key.key, ["source", "model", "station_id", "issued_at", "valid_end", "period_label"]);
});

test("on every day of every winter the listed forecast hours give the full set of lift-hour instants", () => {
  for (const s of Object.values(p.sources)) for (const w of winters(s)) for (const day of days(w)) for (const lead of s.leads) {
    const got = liftHours(day, lead, s.cycle_utc).filter((h) => s.forecast_hours.includes(h));
    assert.equal(got.length, s.instants_per_day, `${s.model} lead ${lead} ${new Date(day).toISOString()}`);
    if (s.model === "hrrr") assert.equal(liftHours(day, lead, s.cycle_utc).length, 9);
  }
});

test("HRRR cannot cover lead 2, and the 18z run is ready before 18:00 local while the 00z run is not", () => {
  for (const w of winters(p.sources.hrrr)) for (const day of days(w)) {
    assert.ok(Math.max(...liftHours(day, 2, 18)) > 48);
    assert.ok(localHour(day + 21 * HOUR) < 18);
    assert.ok(localHour(day + 27 * HOUR) > 18);   // 00z + 3 h
  }
});

test("four stations in, Monarch held out, none also excluded; Wolf Creek and Berthoud stand where the height rules put them", () => {
  const pool = p.station_pool.stations, held = p.station_pool.held_out;
  const ids = [...pool, ...held].map((s) => s.station_id);
  assert.deepEqual(held.map((s) => s.station_id), ["iem:KMYP"]);
  assert.deepEqual([...ids].sort(), ["iem:K0CO", "iem:KC99", "iem:KCCU", "iem:KCPW", "iem:KMYP"]);
  for (const id of ids) assert.ok(!Object.keys(p.station_pool.excluded).join().includes(id));
  for (const s of held) assert.ok(Math.abs(s.ground_m - s.elevation_m) > 15, s.station_id);
  const h = p.station_pool.position_rule.heights_m["iem:KCPW"];
  const fits = Object.entries(h).filter(([k, v]) => k !== "listed" && Math.abs(v - h.listed) <= 15).map(([k]) => k);
  const kcpw = pool.find((s) => s.station_id === "iem:KCPW");
  assert.equal(fits.length, 1);
  assert.ok(fits[0].includes(`${kcpw.lat.toFixed(4)}, ${kcpw.lon.toFixed(4)}`));
  const t = p.station_pool.terrain_search.results, k0co = pool.find((s) => s.station_id === "iem:K0CO");
  assert.deepEqual([k0co.lat, k0co.lon], t["iem:K0CO"].position);
  assert.ok(Math.abs(t["iem:K0CO"].ground_m - k0co.elevation_m) <= 15);
  assert.equal(t["iem:KMYP"].matching_points, 0);
});

test("the freeze covers listed, held-out and excluded stations and any single reading, and a dry pull starts it", () => {
  for (const words of ["station_pool.held_out", "station_pool.excluded", "any single gust or mean wind value", "a dry run included"])
    assert.ok(p.change_rule.includes(words), words);
});
