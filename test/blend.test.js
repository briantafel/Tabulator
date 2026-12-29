import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dailyFromHourly, blendDay, snowFrom, resortDays, chooseParams, negativeTally } from "../scripts/blend/lib.js";
import { splitModels, forecastToRows, trimToFetchDay, collect as omCollect } from "../scripts/archive/om-forecast.js";
import { applyOurs, applySnowfall } from "../src/lib/ours.js";
import { dropPast } from "../src/lib/forecast.js";
import { parseFlags } from "../src/lib/flags.js";

const hours = (n, start = "2026-11-17T01:00") =>
  Array.from({ length: n }, (_, i) => new Date(Date.parse(`${start}Z`) + i * 3600e3).toISOString().slice(0, 16));

test("daily water sums hours dated by their start; temperature is precipitation-weighted", () => {
  const time = hours(48);   // hours ending 01:00 … → starts 00:00 Nov 17 … 23:00 Nov 18 UTC
  const p = time.map((_, i) => (i < 12 ? 1 : 0));               // 12 mm in the first 12 hours of Nov 17
  const t = time.map((_, i) => (i < 12 ? -4 : 10));
  const d = dailyFromHourly(time, { precipitation: p, temperature_2m: t }, "UTC");
  assert.deepEqual([...d.keys()], ["2026-11-17", "2026-11-18"]);
  assert.equal(d.get("2026-11-17").water, 12);
  assert.equal(d.get("2026-11-17").t, -4);                      // wet hours only, not the warm dry ones
  assert.equal(d.get("2026-11-18").t, 10);                      // dry day: plain mean
  // A missing hour drops the day; it is never counted as zero.
  const holes = dailyFromHourly(time, { precipitation: p.map((v, i) => (i === 3 ? null : v)), temperature_2m: t }, "UTC");
  assert.equal(holes.has("2026-11-17"), false);
});

test("blend: region factor, else pooled; weights re-normalised over the models present; nearest fitted lead", () => {
  const params = { weights: { 1: { a: 0.75, b: 0.25 }, 7: { a: 0.5, b: 0.5 } },
    factors: { "a|1|Utah": 2 }, pooled_factors: { "b|1": 0.5, "a|1": 1 } };
  // a: 10 × 2 (Utah) = 20; b: 8 × 0.5 = 4 → (0.75·20 + 0.25·4) / 1 = 16
  assert.equal(blendDay({ a: { water: 10, t: -6 }, b: { water: 8, t: -2 } }, { lead: 1, region: "Utah", params }).water, 16);
  // b missing → a alone, not a zero for b
  assert.equal(blendDay({ a: { water: 10, t: -6 } }, { lead: 1, region: "Utah", params }).water, 20);
  // lead 0 uses lead 1; lead 9 uses lead 7
  assert.equal(blendDay({ a: { water: 10, t: -6 } }, { lead: 0, region: "Utah", params }).water, 20);
  assert.equal(blendDay({ a: { water: 10, t: -6 }, b: { water: 10, t: -6 } }, { lead: 9, region: "X", params }).water, 10);
});

test("snow = water × SLR(T) ÷ 10; warm days are rain", () => {
  const line = { a: 11.558, b: -0.368, clamp: [5, 25] };
  assert.ok(Math.abs(snowFrom(10, -5, line) - 10 * (11.558 + 1.84) / 10) < 1e-9);
  assert.equal(snowFrom(10, 3, line), 0);
});

test("Open-Meteo multi-model response: split by suffix, rows per model, loud on a changed shape", () => {
  const time = hours(24, "2026-11-17T01:00");
  const json = { latitude: 40, longitude: -111, elevation: 2600,
    hourly_units: { precipitation_ecmwf_ifs025: "mm", temperature_2m_ecmwf_ifs025: "°C", precipitation_gem_seamless: "undefined" },
    hourly: { time, precipitation_ecmwf_ifs025: time.map(() => 0.5), temperature_2m_ecmwf_ifs025: time.map(() => -3),
      precipitation_gem_seamless: time.map(() => null) } };
  const s = splitModels(json);
  assert.deepEqual(Object.keys(s), ["ecmwf_ifs025"]);
  const rows = forecastToRows(json, { resort: { id: "alta" }, elevation: 2600, fetchedAt: "2026-11-17T07:10:00Z", runId: "r" });
  assert.ok(rows.some((r) => r.variable === "precip" && r.model === "ecmwf_ifs025" && r.value === 3));
  assert.equal(rows.filter((r) => r.variable === "temp").length, 24);
  assert.ok(rows.every((r) => r.source === "open-meteo-forecast" && r.issued_at === "2026-11-17T07:10:00Z"));
  assert.throws(() => splitModels({ hourly: { time, precipitation: time.map(() => 1) } }), /shape/);
});

test("resortDays: lead from the issue date, snow with the resort's SLR line", () => {
  const time = hours(72, "2026-11-17T01:00");
  const series = { precipitation: time.map(() => 0.5), temperature_2m: time.map(() => -5) };
  const params = { weights: { 1: { ecmwf_ifs025: 1 } }, factors: {}, pooled_factors: {} };
  const slr = { a: 11.558, b: -0.368, clamp: [5, 25] };
  const days = resortDays({ time, byModel: { ecmwf_ifs025: series }, tz: "UTC", region: "Utah",
    issueDate: "2026-11-17", params, slr, resortId: "alta" });
  assert.deepEqual(days.map((d) => [d.date, d.lead, d.water]), [["2026-11-17", 0, 12], ["2026-11-18", 1, 12], ["2026-11-19", 2, 12]]);
  assert.equal(days[0].snow, 16.1);   // 12 × 13.398 / 10
});

test("applyOurs: our snow on Snow-Forecast's days only, and never from a stale file", () => {
  const feed = { resorts: [{ id: "alta", days: [{ date: "2026-11-17", snow: 10 }, { date: "2026-11-23", snow: 6, projected: true }] }] };
  const blend = { fetchedAt: "2026-11-17T07:10:00Z", resorts: { alta: { days: [{ date: "2026-11-17", snow: 14 }, { date: "2026-11-23", snow: 9 }] } } };
  const now = Date.parse("2026-11-17T12:00:00Z");
  const out = applyOurs(feed, blend, now).resorts[0].days;
  assert.equal(out[0].ours, 14);
  assert.equal("ours" in out[1], false);
  assert.equal("ours" in applyOurs(feed, blend, now + 40 * 3600e3).resorts[0].days[0], false);
  assert.equal(applyOurs(feed, null), feed);
});

test("applySnowfall: our number replaces Snow-Forecast's, whole resorts only", () => {
  const now = Date.parse("2026-11-18T12:00:00Z");
  const feed = { resorts: [
    { id: "alta", days: [{ date: "2026-11-18", snow: 0, ours: 2 }, { date: "2026-11-19", snow: 7 }, { date: "2026-11-25", snow: 6, projected: true }] },
    { id: "park-city", days: [{ date: "2026-11-18", snow: 3 }, { date: "2026-11-19", snow: 5 }] },
    { id: "brighton", days: [{ date: "2026-11-18", snow: 1 }, { date: "2026-11-19", snow: 4 }] },
  ] };
  const blend = { fetchedAt: "2026-11-18T07:20:00Z", resorts: {
    alta: { days: [{ date: "2026-11-18", snow: 2 }, { date: "2026-11-19", snow: 21 }, { date: "2026-11-25", snow: 30 }] },
    brighton: { days: [{ date: "2026-11-18", snow: 3 }] },  // misses 11-19 → stays Snow-Forecast
  } };
  const out = applySnowfall(feed, blend, now);
  assert.equal(out.snowfall, "tabulator");
  const [alta, pc, brighton] = out.resorts;
  assert.deepEqual(alta.days.map((d) => d.snow), [2, 21, 6]);   // projected day untouched
  assert.deepEqual(alta.days.map((d) => d.sfSnow), [0, 7, undefined]);
  assert.equal("ours" in alta.days[0], false);
  assert.equal(alta.snowfall, "tabulator");
  assert.equal(pc, feed.resorts[1]);                              // not in the blend
  assert.equal(brighton, feed.resorts[2]);                        // partial coverage
  assert.equal(applySnowfall(feed, blend, now + 40 * 3600e3), feed); // stale → unchanged
  assert.equal(applySnowfall(feed, null, now), feed);
});

test("applySnowfall keeps the snow line the blend used (nbmLine, snowSrc) for the resorts NBM's line covers, and adds nothing for the rest", () => {
  const now = Date.parse("2026-11-18T12:00:00Z");
  const feed = { resorts: [{ id: "crystal", days: [{ date: "2026-11-18", snow: 1 }, { date: "2026-11-19", snow: 2 }] },
    { id: "alta", days: [{ date: "2026-11-18", snow: 1 }, { date: "2026-11-19", snow: 2 }] }] };
  const blend = { fetchedAt: "2026-11-18T07:20:00Z", resorts: {
    crystal: { days: [{ date: "2026-11-18", snow: 5, snowSrc: "nbm", nbmLine: 1200 }, { date: "2026-11-19", snow: 6, snowSrc: "2c-fallback", nbmLine: null }] },
    alta: { days: [{ date: "2026-11-18", snow: 5 }, { date: "2026-11-19", snow: 6 }] } } };
  const [c, a] = applySnowfall(feed, blend, now).resorts;
  assert.deepEqual(c.days.map((d) => [d.snowSrc, d.nbmLine]), [["nbm", 1200], ["2c-fallback", null]]);
  assert.equal("snowSrc" in a.days[0] || "nbmLine" in a.days[0], false);
});

test("applySnowfall after dropPast: a file that still begins yesterday keeps every resort on ours", () => {
  const now = new Date(2026, 10, 22, 9, 0);   // local 11-22
  const feed = { dates: ["2026-11-21", "2026-11-22", "2026-11-23"], resorts: [
    { id: "alta", days: [{ date: "2026-11-21", snow: 0 }, { date: "2026-11-22", snow: 2 }, { date: "2026-11-23", snow: 3 }] } ] };
  const blend = { fetchedAt: now.toISOString(), resorts: { alta: { days: [{ date: "2026-11-22", snow: 10 }, { date: "2026-11-23", snow: 12 }] } } };
  // The old order: yesterday has no blend day, so the whole resort stayed on Snow-Forecast.
  assert.equal(applySnowfall(feed, blend, now.getTime()).resorts[0].snowfall, undefined);
  const out = applySnowfall(dropPast(feed, now), blend, now.getTime());
  assert.equal(out.resorts[0].snowfall, "tabulator");
  assert.deepEqual(out.resorts[0].days.map((d) => d.snow), [10, 12]);
});

test("snowfall flag: known modes only, off by default", () => {
  assert.equal(parseFlags({})["forecast.snowfall"], "off");
  assert.equal(parseFlags({ snowfall: "on" })["forecast.snowfall"], "on");
  assert.equal(parseFlags({ snowfall: "yes" })["forecast.snowfall"], "off");
});

test("trace floor: a blended day under the promoted floor is dry; unpromoted leads untouched", () => {
  const params = { weights: { 1: { a: 1 }, 5: { a: 1 } }, factors: {}, pooled_factors: {},
    trace_floor_mm: { 1: 3, 5: 3 }, trace_floor_promote: { 1: true, 5: false } };
  assert.equal(blendDay({ a: { water: 2.4, t: -5 } }, { lead: 1, region: "Utah", params }).water, 0);
  assert.equal(blendDay({ a: { water: 3.2, t: -5 } }, { lead: 1, region: "Utah", params }).water, 3.2);
  assert.equal(blendDay({ a: { water: 2.4, t: -5 } }, { lead: 5, region: "Utah", params }).water, 2.4);
});

test("past_days: the archive keeps only the fetch day on, and the blend gets the whole local day (2026-11-25)", () => {
  // 48 hourly stamps from 2026-11-24T00 to 2026-11-25T23; the fetch is on the 25th at 01:17Z.
  const time = Array.from({ length: 48 }, (_, i) => new Date(Date.UTC(2026, 10, 24, i + 1)).toISOString().slice(0, 16));
  const mk = (n) => ({ latitude: 1, lon: 2, longitude: 2, hourly: { time: time.slice(0, n), precipitation_gfs_seamless: Array(n).fill(0.1), temperature_2m_gfs_seamless: Array(n).fill(-3) },
    hourly_units: { precipitation_gfs_seamless: "mm", temperature_2m_gfs_seamless: "°C" } });
  const full = mk(48);
  const opts = { resort: { id: "alta" }, elevation: 2600, fetchedAt: "2026-11-25T01:17:00Z", runId: "r" };
  const trimmed = trimToFetchDay(full, opts.fetchedAt);
  assert.ok(trimmed.hourly.time.every((t) => t >= "2026-11-25T00:00"), "no hour before the fetch day");
  assert.equal(trimmed.hourly.precipitation_gfs_seamless.length, trimmed.hourly.time.length, "every series trimmed together");
  // the archive rows from the long response equal those from a response that never had the extra day
  const old = { ...full, hourly: Object.fromEntries(Object.entries(full.hourly).map(([k, v]) => [k, v.slice(trimmed.hourly.time.length * -1)])) };
  assert.deepEqual(forecastToRows(full, opts), forecastToRows(old, opts));
  // a Pacific resort at 01:17Z on the 25th is still on Nov 24: complete in the long response, dropped (<23 h) in the trimmed one
  const la = (j) => dailyFromHourly(j.hourly.time, splitModels(j).gfs_seamless, "America/Los_Angeles");
  assert.ok(la(full).has("2026-11-24"), "the local day is whole with the extra day");
  assert.ok(!la(trimmed).has("2026-11-24"), "and was dropped without it (the bug)");
});

test("om-forecast collect: a resort that times out once is retried at the end; a repeat failure is reported", async () => {
  const realFetch = globalThis.fetch, calls = {};
  globalThis.fetch = async (url) => {
    const lat = new URL(url).searchParams.get("latitude"); calls[lat] = (calls[lat] ?? 0) + 1;
    if (lat === "1" && calls[lat] <= 4) throw Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }); // first pass (1 try + 3 retries) fails
    if (lat === "2") throw new Error("fetch failed");                                                                                     // never works
    return new Response(JSON.stringify({ latitude: +lat, longitude: 0, hourly: { time: ["2026-11-25T00:00", "2026-11-25T01:00"], precipitation_ecmwf_ifs025: [0, 1], temperature_2m_ecmwf_ifs025: [-2, -3] } }), { status: 200 });
  };
  try {
    const rows = [], logs = [];
    const res = await omCollect({ resorts: [{ id: "a", latlon: [1, 0] }, { id: "b", latlon: [2, 0] }, { id: "c", latlon: [3, 0] }], elevations: {},
      sink: { write: (r) => rows.push(r) }, rawDir: "/tmp/om-collect-test", fetchedAt: "2026-11-25T05:00:00Z", runId: "t", log: (m) => logs.push(m), timing: { retryDelayMs: 1, pauseMs: 1, gapMs: 1 } });
    assert.equal(res.requests, 2);                       // a (second pass) and c
    assert.deepEqual(res.failures.map((f) => f.split(":")[0]), ["b"]);
    assert.ok(logs.some((l) => l.includes("retrying after")));
    // no quiet retries: every failed attempt is printed, and the pass says what the requests cost (a: 4+1, b: 4+4, c: 1)
    assert.equal(logs.filter((l) => /: attempt \d failed after/.test(l)).length, 12);
    assert.ok(logs.some((l) => l.includes("a: attempt 1 failed") && l.includes("UND_ERR_CONNECT_TIMEOUT")));
    assert.ok(logs.some((l) => l.startsWith("open-meteo-forecast requests: 14 attempts, 12 failed, 0 over 5 s;")));
  } finally { globalThis.fetch = realFetch; }
});

test("chooseParams: v1 unless the switch is on and the refit is judged ok and fresh; every fallback says why", () => {
  const v1 = { version: "blend-v1", weights: { 1: { a: 1 } }, factors: {} };
  const now = Date.parse("2026-12-01T12:00Z");
  const ok = { version: "blend-v1-refit", status: "ok", generatedAt: "2026-11-30T14:00Z", weights: { 1: { a: 1 } }, factors: { "a|1|Utah": 1.2 }, cutoff: "2026-11-29" };
  const pick = (refit, refitOn = true) => chooseParams({ v1, refit, refitOn, now });
  assert.equal(pick(ok, false).params, v1);                       // switch off: v1, no note
  assert.equal(pick(ok, false).note, null);
  assert.equal(pick(ok).params, ok);                              // on, ok, fresh: the refit
  assert.equal(pick(ok).used, "blend-v1-refit");
  for (const [refit, why] of [[null, "missing"], [{ ...ok, version: "blend-v1" }, "missing or not a refit"],
    [{ ...ok, status: "reverted", reason: "CSI below" }, "auto-reverted"], [{ ...ok, status: "shadow" }, "not \"ok\""],
    [{ ...ok, generatedAt: "2026-11-01T00:00Z" }, "older than 10 days"], [{ ...ok, generatedAt: "garbage" }, "older than 10 days"]]) {
    const r = pick(refit);
    assert.equal(r.params, v1, why);
    assert.match(r.note, new RegExp(why), why);
  }
});

test("a tiny negative hour is set to 0 and counted; one past -0.5 mm drops the day and is flagged", () => {
  const time = hours(48);
  const t = time.map(() => -5);
  const day = (p) => { const neg = negativeTally(); return { d: dailyFromHourly(time, { precipitation: p, temperature_2m: t }, "UTC", neg), neg }; };
  // -0.1 beside 2 mm: the total is 2, not 1.9, and no hour keeps a negative share.
  const small = day(time.map((_, i) => (i === 0 ? 2 : i === 1 ? -0.1 : i === 30 ? -0.5 : 0)));
  assert.equal(small.d.get("2026-11-17").water, 2);
  assert.ok(small.d.get("2026-11-17").shape.every(([s]) => s >= 0));
  assert.equal(small.d.get("2026-11-18").water, 0);
  assert.deepEqual(small.neg, { floored: 2, lowest: -0.5, broken: 0 });
  const bad = day(time.map((_, i) => (i === 1 ? -0.6 : 0)));
  assert.equal(bad.d.has("2026-11-17"), false);
  assert.equal(bad.d.has("2026-11-18"), true);
  assert.deepEqual(bad.neg, { floored: 0, lowest: -0.6, broken: 1 });
  // Still flagged when that hour's temperature is missing too.
  const neg = negativeTally();
  dailyFromHourly(time, { precipitation: time.map((_, i) => (i === 1 ? -50 : 0)), temperature_2m: t.map((v, i) => (i === 1 ? null : v)) }, "UTC", neg);
  assert.equal(neg.broken, 1);
});

test("blend.yml paces the Open-Meteo pass at 2-3 s: at 10 s apart it took up to 38 of the job's 40 minutes (2026-12-27)", async () => {
  const yml = await readFile(new URL("../.github/workflows/blend.yml", import.meta.url), "utf8");
  const gap = Number(yml.match(/OM_DELAY_MS: "(\d+)"/)?.[1]);
  assert.ok(gap >= 2000 && gap <= 3000, `OM_DELAY_MS is ${gap}`);   // under 2 s Open-Meteo dropped connections (ensembles.js)
});

test("om-forecast collect: a 429 is logged with its reply, waited out twice in a pass at most, then stops the pass", async () => {
  const realFetch = globalThis.fetch;
  const good = (lat) => new Response(JSON.stringify({ latitude: +lat, longitude: 0, hourly: { time: ["2026-11-25T00:00"], precipitation_ecmwf_ifs025: [1], temperature_2m_ecmwf_ifs025: [-2] } }), { status: 200 });
  const limited = () => new Response('{"error":true,\n"reason":"Minutely API request limit exceeded."}', { status: 429, headers: { "retry-after": "60" } });
  const run = async (refuse) => {
    let calls = 0; const logs = [];
    globalThis.fetch = async (url) => (refuse(++calls) ? limited() : good(new URL(url).searchParams.get("latitude")));
    const res = await omCollect({ resorts: [{ id: "a", latlon: [1, 0] }, { id: "b", latlon: [2, 0] }], elevations: {}, sink: { write: () => {} },
      rawDir: "/tmp/om-429-test", fetchedAt: "2026-11-25T05:00:00Z", runId: "t", log: (m) => logs.push(m), timing: { retryDelayMs: 1, pauseMs: 1, gapMs: 1, rateWaitMs: 1 } });
    return { res, logs, calls };
  };
  try {
    const cleared = await run((n) => n === 1);
    assert.equal(cleared.res.requests, 2);
    assert.deepEqual(cleared.res.failures, []);
    assert.ok(cleared.logs.some((l) => l.includes('429 reply: {"error":true, "reason":"Minutely API request limit exceeded."}; Retry-After: 60')));
    assert.ok(cleared.logs.some((l) => l.includes("waiting 0.001 s")));   // the wait it was given is the wait it takes
    const stuck = await run(() => true);
    assert.equal(stuck.calls, 3);                        // the first request and two more, then nothing for b
    assert.equal(stuck.res.ok, false);
    assert.deepEqual(stuck.res.failures, ["RATE LIMITED at a: stopped"]);
    const shared = await run((n) => n !== 3);            // a uses both waits, so b's first refusal stops the pass
    assert.equal(shared.calls, 4);
    assert.equal(shared.res.requests, 1);
    assert.deepEqual(shared.res.failures, ["RATE LIMITED at b: stopped"]);
  } finally { globalThis.fetch = realFetch; }
});
