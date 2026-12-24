/* The app side of the wind chain (switch forecast.summitWind, spec claude/wind-veto-spec-2026-12-22.md). */
import { test } from "node:test";
import assert from "node:assert/strict";
import resortData from "../src/data/resorts.json" with { type: "json" };
import { applyWind, windowWind, windCurrent, TWO_PAGE } from "../src/lib/wind.js";
import { parseFlags, resolveFlags } from "../src/lib/flags.js";
import { score, flags as markers } from "../src/lib/scoring.js";
import { bestOf } from "../src/lib/rank.js";
import { tripVerdict, resortVerdict } from "../src/lib/verdict.js";
import { resortVoice } from "../src/lib/voice.js";
import { bestBetSkips, outlook } from "../src/lib/outlook.js";
import { windTxt } from "../src/lib/units.js";

const MPH = (m) => m * 1.60934;
const NOW = Date.parse("2026-12-23T15:00:00Z");
const LATER = "2026-12-24T00:00:00Z", EARLIER = "2026-12-23T14:59:00Z";
const DATES = ["2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26"];
const day = (date, windMax = 20, extra = {}) => ({ date, snow: 10, tempMax: -3, tempMin: -10, windMax,
  periods: [{ name: "am", wind: 15 }, { name: "pm", wind: 18 }, { name: "night", wind: windMax }], ...extra });
const resort = (id, days = DATES.map((d) => day(d))) => ({ id, name: id, days });
const feed = (...resorts) => ({ dates: DATES, resorts });
const file = (id, ...entries) => ({ units: { wind: "km/h" },
  resorts: { [id]: { days: entries.map(([date, windMax, until = LATER]) => ({ date, windMax, until })) } } });
const all = (id, w) => file(id, ...DATES.map((d) => [d, w]));
const run = (r, wind) => applyWind(feed(r), wind, NOW).resorts[0];
const scored = (r) => score(r, 0, r.days.length - 1, {}, DATES[0]);
const said = (segs) => (segs ?? []).map((s) => s.t).join("");

test("the switch is off unless flags.json says otherwise, and a phone cannot turn it on from off", () => {
  assert.equal(resolveFlags(parseFlags({}), { "forecast.summitWind": true })["forecast.summitWind"], false);
});

test("off: no gaps exist, so window wind, score and verdict are today's", () => {
  const r = resort("alta", [day(DATES[0], 30), day(DATES[1], null)]);
  assert.deepEqual(windowWind(r.days), { wind: 30, windHeld: false });
  assert.equal("windHeld" in scored(r), false);
});

test("a number in date is used; an expired, absent or missing file keeps today's wind", () => {
  assert.equal(run(resort("alta"), all("alta", 90)).days[0].windMax, 90);
  const today = run(resort("alta"), null).days.map((d) => d.windMax);
  assert.deepEqual(today, [20, 20, 20, 20]);
  for (const w of [file("alta", [DATES[0], 90, EARLIER]), file("alta", [DATES[0], null, EARLIER]), file("other", [DATES[0], 90]),
    { ...all("alta", 90), units: { wind: "mph" } }]) {
    assert.deepEqual(run(resort("alta"), w).days.map((d) => d.windMax), today);
  }
  assert.equal(windCurrent(all("alta", 90), NOW), true);
  assert.equal(windCurrent(file("alta", [DATES[0], 90, EARLIER]), NOW), false);
  assert.equal(windCurrent(null, NOW), false);
});

test("a gap entry falls back to the AM and PM mid-mountain wind, never night", () => {
  assert.equal(run(resort("alta"), all("alta", null)).days[0].windMax, 18);
  const bare = resort("alta", [day(DATES[0], 25, { periods: [{ name: "night", wind: 99 }] })]);
  const d = run(bare, all("alta", null)).days[0];
  assert.deepEqual([d.windMax, d.windGap], [null, true]);
  // two-page resorts: the merged windMax counts too
  assert.equal(run(resort("palisades"), all("palisades", null)).days[0].windMax, 20);
});

test("a null wind with no live entry is a gap, with and without a file, and holds the resort", () => {
  for (const w of [null, file("other", [DATES[0], 10])]) {
    const r = scored(run(resort("alta", DATES.map((d, i) => day(d, i === 1 ? null : 20))), w));
    assert.deepEqual([r.wind, r.windHeld], [null, true]);
    assert.equal(bestOf([r]), null);
    assert.equal(tripVerdict([r], false), null);
    assert.equal(windTxt(r.wind, false), "—");
    assert.equal(markers(r).wind, null);
    assert.match(said(resortVerdict(r, false)), /winds are unknown/);
    assert.match(said(resortVoice(r, false)), /unknown/);
  }
});

test("each row of the window table", () => {
  const g = { windMax: null, windGap: true };
  assert.deepEqual(windowWind([{ windMax: 30 }, { windMax: 50 }]), { wind: 50, windHeld: false });
  assert.deepEqual(windowWind([g, { windMax: MPH(46) }]), { wind: MPH(46), windHeld: false });
  assert.deepEqual(windowWind([g, { windMax: MPH(45) }]), { wind: null, windHeld: true });
  assert.deepEqual(windowWind([g]), { wind: null, windHeld: true });
});

test("shown wind, veto, marker and words agree on a summit gale", () => {
  const r = scored(run(resort("alta"), all("alta", MPH(46))));
  assert.equal(windTxt(r.wind, false), "46");
  assert.equal(markers(r).wind, "red");
  assert.equal(r.rank, 0);
  assert.match(said(resortVerdict(r, false)), /absolutely howling.*Wind is a deal breaker/);
  assert.match(said(resortVoice(r, false)), /howling|gale/i);
});

test("projected days are untouched and a null there holds nothing", () => {
  const far = day("2026-12-30", null, { projected: true, periods: [] });
  const r = run(resort("alta", [...DATES.map((d) => day(d)), far]), all("alta", 40));
  assert.equal(r.days.at(-1), far);
  const s = scored(r);
  assert.deepEqual([s.wind, s.windHeld], [40, undefined]);
});

test("the radar skips vetoed and held resorts, whatever the deal breaker", () => {
  const rs = applyWind(feed(
    resort("alta", DATES.map((d) => day(d, null))),
    resort("brighton", DATES.map((d) => day(d, 90))),
    resort("big-sky", DATES.map((d) => day(d, 20, { tempMin: -40 }))),
    resort("jackson-hole"),
  ), null, NOW).resorts;
  const skip = bestBetSkips(rs, {}, DATES[0]);
  assert.deepEqual([...skip].sort(), ["alta", "big-sky", "brighton"]);
  const text = said(outlook(rs, { now: new Date("2026-12-23T12:00:00"), namePeak: true, skip }));
  assert.match(text, /through the Wasatch|through .*Rockies/);
  assert.match(text.split("The best bet")[1], /Jackson Hole|jackson-hole/);
});

test("the two-page list matches resorts.json", () => {
  assert.deepEqual([...TWO_PAGE].sort(), resortData.resorts.filter((r) => !r.archiveOnly && r.slugs?.length > 1).map((r) => r.id).sort());
});

test("forecast.json newer than wind.json: the higher of the two, so a fresh mid-mountain gale still vetoes", () => {
  const windy = (id, extra) => resort(id, DATES.map((d) => day(d, 97, { periods: [{ name: "am", wind: 97 }, { name: "pm", wind: 50 }], ...extra })));
  const read = (r, made, got) => applyWind({ ...feed(r), generatedAt: got }, { ...all(r.id, 60), generatedAt: "2026-12-23T23:00:00Z", forecastGeneratedAt: made }, NOW).resorts[0];
  const newer = scored(read(windy("alta"), "2026-12-23T06:00:00Z", "2026-12-23T12:00:00Z"));
  assert.equal(newer.win[0].windMax, 97);
  assert.equal(newer.wind, 97);
  assert.equal(newer.rank, 0);
  assert.equal(markers(newer).wind, "red");
  // the build ran a minute after the new scrape was stamped but read the old one: still vetoed
  assert.equal(read(windy("alta"), "2026-12-22T21:08:00Z", "2026-12-23T06:08:00Z").days[0].windMax, 97);
  // no stamp: counts as unseen
  assert.equal(read(windy("alta"), undefined, "2026-12-23T12:00:00Z").days[0].windMax, 97);
  // the build read this forecast.json or a newer one: its number stands
  assert.equal(read(windy("alta"), "2026-12-23T12:00:00Z", "2026-12-23T12:00:00Z").days[0].windMax, 60);
  // never lowered, and night alone does not raise it
  assert.equal(read(resort("alta"), "2026-12-23T06:00:00Z", "2026-12-23T12:00:00Z").days[0].windMax, 60);
  // two-page resorts: the merged windMax counts
  assert.equal(read(windy("park-city", { periods: [] }), "2026-12-23T06:00:00Z", "2026-12-23T12:00:00Z").days[0].windMax, 97);
  // 73 km/h is 45.4 mph: vetoed, so it reads 46
  const edge = resort("alta", DATES.map((d) => day(d, 73, { periods: [{ name: "am", wind: 73 }] })));
  assert.equal(windTxt(scored(read(edge, "2026-12-23T06:00:00Z", "2026-12-23T12:00:00Z")).wind, false), "46");
});
