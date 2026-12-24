import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// The past-winter wind test's rules, fixed before any score. A new hash here needs a dated line in `amendments`,
// written before the first counts run and before any KMYP gust reading is loaded. From then on neither may change.
const FIRST = "2476ea9774243f297dd96e22b43ba5ddf64f3e73112d296fe2e61a2a1f59118c";   // as first written, 2026-12-24
const SHA256 = "07410fdaa42fbd27e184979e22db17da50248b8efc606811346f7e76b342e254";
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

test("Brian's three open points are listed, and an answer needs its own amendment", () => {
  const items = p.pending_brian.items;
  assert.deepEqual(items.map((x) => x.id), ["add_KMYP", "add_KC99", "under_covered_station_leaves"]);
  for (const x of items) assert.ok(["pending", "approved", "refused"].includes(x.status), x.id);
  if (items.some((x) => x.status !== "pending")) assert.ok(p.amendments.length > 1);
});

test("thresholds are 45 and 30 mph in km/h; no margin and no live-season rule is filled in", () => {
  assert.equal(p.event.threshold_kmh, Number((45 * 1.609344).toFixed(5)));
  assert.equal(p.diagnostic_threshold.threshold_kmh, Number((30 * 1.609344).toFixed(5)));
  assert.equal(p.margins.not_worse, null);
  assert.equal(p.margins.close, null);
  assert.equal(p.live_season.rules, null);
  assert.equal(p.public_data_only, true);
});

test("both winters have the stated days, and the fit winter ends before the judging winter starts", () => {
  for (const k of ["fit", "judge"]) assert.equal(days(p.winters[k]).length, p.winters[k].days);
  assert.ok(p.winters.fit.last_valid_day < p.winters.judge.first_valid_day);
});

test("on every day of both winters the listed forecast hours give the full set of lift-hour instants", () => {
  for (const w of [p.winters.fit, p.winters.judge]) for (const day of days(w)) for (const s of Object.values(p.sources)) for (const lead of s.leads) {
    const got = liftHours(day, lead, s.cycle_utc).filter((h) => s.forecast_hours.includes(h));
    assert.equal(got.length, s.instants_per_day, `${s.model} lead ${lead} ${new Date(day).toISOString()}`);
    if (s.model === "hrrr") assert.equal(liftHours(day, lead, s.cycle_utc).length, 9);
  }
});

test("HRRR cannot cover lead 2, and the 18z run is ready before 18:00 local while the 00z run is not", () => {
  for (const w of [p.winters.fit, p.winters.judge]) for (const day of days(w)) {
    assert.ok(Math.max(...liftHours(day, 2, 18)) > 48);
    assert.ok(localHour(day + 21 * HOUR) < 18);
    assert.ok(localHour(day + 27 * HOUR) > 18);   // 00z + 3 h
  }
});

test("distinct stations, none also excluded, and a refused one is gone", () => {
  const ids = p.station_pool.stations.map((s) => s.station_id);
  assert.equal(new Set(ids).size, ids.length);
  for (const x of p.pending_brian.items) if (x.id.startsWith("add_")) assert.equal(ids.includes(`iem:${x.id.slice(4)}`), x.status !== "refused", x.id);
  for (const id of ids) assert.ok(!Object.keys(p.station_pool.excluded).join().includes(id));
});
