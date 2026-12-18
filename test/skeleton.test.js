import { test } from "node:test";
import assert from "node:assert/strict";
import { needsSkeleton, buildSkeleton, SKELETON_AFTER_H } from "../src/lib/skeleton.js";
import { loadForecast } from "../src/lib/forecast.js";

const NOW = Date.parse("2026-12-18T13:00:00Z");
const META = [
  { id: "a", name: "Alpha", region: "Utah", slugs: ["A"] },
  { id: "b", name: "Beta", region: "Utah", slugs: ["B"] },
];
const DATES = ["2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"];
const bday = (date, i, snow = i) => ({ date, lead: i, snow, water: 0 });
const blend = (over = {}) => ({
  generatedAt: "2026-12-18T12:37:00Z", fetchedAt: "2026-12-18T12:37:00Z",
  resorts: { a: { days: DATES.map((d, i) => bday(d, i)) }, b: { days: DATES.map((d, i) => bday(d, i, i + 1)) } }, ...over,
});
const temps = { resorts: { a: { elevation: 2300, days: DATES.map((date) => ({ date, hi: 3, lo: -4 })) } } };

test("needsSkeleton: missing, empty, old and bad timestamps need it; a recent scrape does not", () => {
  assert.equal(needsSkeleton(null, NOW), true);
  assert.equal(needsSkeleton({ resorts: [] }, NOW), true);
  assert.equal(needsSkeleton({ resorts: [{}], generatedAt: "nonsense" }, NOW), true);
  assert.equal(needsSkeleton({ resorts: [{}] }, NOW), true);
  assert.equal(needsSkeleton({ resorts: [{}], generatedAt: new Date(NOW - (SKELETON_AFTER_H + 1) * 3600e3).toISOString() }, NOW), true);
  assert.equal(needsSkeleton({ resorts: [{}], generatedAt: new Date(NOW - 20 * 3600e3).toISOString() }, NOW), false);
});

test("buildSkeleton: six days per resort, ours snow and temps, wind null (never zero)", () => {
  const f = buildSkeleton({ blend: blend(), temps, now: NOW, meta: META });
  assert.equal(f.resorts.length, 2);
  assert.equal(f.horizonDays, 6);
  const a = f.resorts[0];
  assert.equal(a.days.length, 6);
  assert.equal(a.days[0].label, "Friday18");
  assert.deepEqual(a.days.map((d) => d.snow), [0, 1, 2, 3, 4, 5]);
  assert.equal(a.days[0].tempMax, 3);
  assert.equal(a.days[0].tempMin, -4);
  assert.deepEqual(a.elevation, { mid: 2300 });
  for (const r of f.resorts) for (const d of r.days) assert.equal(d.windMax, null);   // no model wind in this blend: null, not calm
  // a resort with no temps gets null temps, not zeros
  assert.equal(f.resorts[1].days[0].tempMax, null);
  assert.deepEqual(f.skeleton, { noWind: true, windModel: null, windDays: 0, totalDays: 12, dropped: [], built: 2 });
  assert.equal(f.generatedAt, "2026-12-18T12:37:00Z");
});

test("buildSkeleton: a resort with any missing snow day is dropped and listed, never zero-filled", () => {
  const b = blend();
  b.resorts.b.days[3].snow = null;
  const f = buildSkeleton({ blend: b, temps, now: NOW, meta: META });
  assert.deepEqual(f.resorts.map((r) => r.id), ["a"]);
  assert.deepEqual(f.skeleton.dropped, ["b"]);
  const short = blend(); short.resorts.b.days = short.resorts.b.days.slice(0, 4);
  assert.deepEqual(buildSkeleton({ blend: short, temps, now: NOW, meta: META }).skeleton.dropped, ["b"]);
});

test("buildSkeleton: resorts on a different date axis are dropped; a stale or missing blend gives null", () => {
  const b = blend();
  b.resorts.b.days = b.resorts.b.days.map((d, i) => ({ ...d, date: `2026-12-${19 + i}` }));
  assert.deepEqual(buildSkeleton({ blend: b, temps, now: NOW, meta: META }).skeleton.dropped, ["b"]);
  assert.equal(buildSkeleton({ blend: blend({ fetchedAt: "2026-12-16T00:00:00Z" }), temps, now: NOW, meta: META }), null);
  assert.equal(buildSkeleton({ blend: null, temps, now: NOW, meta: META }), null);
  assert.equal(buildSkeleton({ blend: blend({ resorts: {} }), temps, now: NOW, meta: META }), null);
});

/* ---- loadForecast wiring: fetch is stubbed, the flag decides ---- */
const oldFetch = globalThis.fetch;
function serve(files) {
  globalThis.fetch = async (url) => {
    const name = String(url).split("/").pop();
    if (!(name in files)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => files[name] };
  };
}
const fresh = () => new Date().toISOString();
const liveBlend = () => {
  const today = new Date(); const ds = Array.from({ length: 7 }, (_, i) => { const d = new Date(today); d.setDate(d.getDate() + i); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
  const days = ds.map((date, i) => ({ date, lead: i, snow: 1 }));
  return { generatedAt: fresh(), fetchedAt: fresh(), resorts: Object.fromEntries(["palisades", "alta"].map((id) => [id, { days }])) };
};
const sfFile = (ageH) => ({ generatedAt: new Date(Date.now() - ageH * 3600e3).toISOString(), resorts: [{ id: "palisades", days: [{ date: "2026-12-01", snow: 9, windMax: 20 }] }] });

test("loadForecast: flag off + missing forecast.json throws exactly as before", async () => {
  serve({ "blend-forecast.json": liveBlend(), "flags.json": { "forecast.skeleton": "off" } });
  try { await assert.rejects(() => loadForecast(), /forecast\.json/); } finally { globalThis.fetch = oldFetch; }
});

test("loadForecast: flag on + missing forecast.json builds the skeleton, wind null, banner data present", async () => {
  serve({ "blend-forecast.json": liveBlend(), "flags.json": { "forecast.skeleton": "on" } });
  try {
    const f = await loadForecast();
    assert.ok(f.skeleton?.noWind);
    assert.ok(f.resorts.length >= 1);
    assert.equal(f.resorts[0].days.length, 6);
    assert.equal(f.resorts[0].days[0].windMax, null);
    assert.equal(f.stale, false);
  } finally { globalThis.fetch = oldFetch; }
});

test("loadForecast: a recent scrape is left alone even with the flag on", async () => {
  serve({ "forecast.json": sfFile(5), "blend-forecast.json": liveBlend(), "flags.json": { "forecast.skeleton": "on" } });
  try {
    const f = await loadForecast();
    assert.equal(f.skeleton, null);
    assert.equal(f.resorts[0].days[0].windMax, 20);
  } finally { globalThis.fetch = oldFetch; }
});

test("loadForecast: an old scrape is replaced only when the blend is fresh; with a stale blend the scrape stands (stale banner)", async () => {
  serve({ "forecast.json": sfFile(40), "blend-forecast.json": liveBlend(), "flags.json": { "forecast.skeleton": "on" } });
  try { assert.ok((await loadForecast()).skeleton); } finally { globalThis.fetch = oldFetch; }
  const old = liveBlend(); old.fetchedAt = old.generatedAt = new Date(Date.now() - 50 * 3600e3).toISOString();
  serve({ "forecast.json": sfFile(40), "blend-forecast.json": old, "flags.json": { "forecast.skeleton": "on" } });
  try {
    const f = await loadForecast();
    assert.equal(f.skeleton, null);
    assert.equal(f.stale, true);
  } finally { globalThis.fetch = oldFetch; }
});

test("loadForecast: flag off + old scrape is untouched (today's behaviour)", async () => {
  serve({ "forecast.json": sfFile(40), "blend-forecast.json": liveBlend(), "flags.json": { "forecast.skeleton": "off" } });
  try {
    const f = await loadForecast();
    assert.equal(f.skeleton, null);
    assert.equal(f.stale, true);
  } finally { globalThis.fetch = oldFetch; }
});

test("buildSkeleton: model wind from the blend becomes windMax, a day without it stays null (never zero), and the veto reads it", async () => {
  const b = blend();
  b.resorts.a.days.forEach((d, i) => { if (i !== 2) { d.windMax = 20 + i; d.windSrc = "nbm-10m"; } });
  b.resorts.a.days[4].windMax = 80;   // km/h, over the 45 mph deal-breaker
  const f = buildSkeleton({ blend: b, temps, now: NOW, meta: META });
  const a = f.resorts[0].days;
  assert.equal(a[0].windMax, 20);
  assert.equal(a[2].windMax, null);
  assert.equal(a[4].windMax, 80);
  assert.equal(f.resorts[1].days[0].windMax, null);
  assert.equal(f.skeleton.noWind, false);
  assert.equal(f.skeleton.windModel, "nbm-10m");
  assert.equal(f.skeleton.windDays, 5);
  assert.equal(f.skeleton.totalDays, 12);
  const { vetoOf } = await import("../src/lib/rank.js");
  assert.equal(vetoOf({ wind: Math.max(...a.map((d) => d.windMax).filter((x) => x != null)) }), "wind");
  assert.equal(vetoOf({ wind: 60 }), null);   // 60 km/h is 37 mph: no veto
});
