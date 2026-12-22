import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { skyFromOurs, skyFollowsSnow, iconFor } from "../src/lib/wx.js";
import { applySnowfall } from "../src/lib/ours.js";
import { parseFlags, resolveFlags } from "../src/lib/flags.js";

/* Sky words from our snowfall (switch weather.skyOurs). */
const D = "2026-12-23";
const sky = (short) => ({ date: D, short, icon: iconFor(short), hi: 30, lo: 20 });
const day = (snow, ourWater, ourT, extra = {}) => ({ date: D, snow, ...(ourWater === undefined ? {} : { ourWater }), ...(ourT === undefined ? {} : { ourT }), ...extra });
const run = (short, ...d) => skyFromOurs([sky(short)], [day(...d)])[0];
const same = (short, ...d) => {
  const w = sky(short);
  assert.equal(skyFromOurs([w], [day(...d)])[0], w, `${short} ${JSON.stringify(d)}`);
};

test("amount boundaries: 0.9 / 1 / 4.9 / 5 / 14.9 / 15 cm", () => {
  const at = (s) => run("Sunny", s, undefined, -6).short;
  assert.equal(at(0.9), "Sunny");
  assert.equal(at(1), "Light Snow");
  assert.equal(at(4.9), "Light Snow");
  assert.equal(at(5), "Snow");
  assert.equal(at(14.9), "Snow");
  assert.equal(at(15), "Heavy Snow");
});

test("our amount wins over the government's snow words; icon and skyFrom follow, temperatures stay", () => {
  const w = run("Heavy Snow", 2.6, 2, -4.6);
  assert.deepEqual([w.short, w.icon, w.skyFrom, w.hi, w.lo], ["Light Snow", iconFor("Light Snow"), "ours", 30, 20]);
  assert.equal(run("Slight Chance Light Snow", 22, 17, -6).short, "Heavy Snow");
  assert.equal(run("Areas Of Freezing Fog", 20).short, "Heavy Snow");
  assert.equal(run("Isolated T-storms", 30, undefined, -1).short, "Heavy Snow");
  same("Light Snow", 2, 2, -6); // already the right words
});

test("hazards anywhere in the phrase are never reworded", () => {
  for (const p of ["Snow then Blizzard", "Snow And Blowing Snow", "Freezing Rain", "Cloudy then Freezing Drizzle", "Sleet", "Ice Pellets", "Wintry Mix"]) {
    same(p, 0, 0, -5);
    same(p, 30, 20, -5);
  }
});

test("rain or mix: warm, heavy wet snow, or rain in the words when not cold", () => {
  assert.equal(run("Sunny", 3, 2, 1).short, "Rain And Snow");
  assert.equal(run("Sunny", 3, 6, -4).short, "Rain And Snow"); // 5:1
  assert.equal(run("Sunny", 3, 5, -4).short, "Light Snow"); // 6:1 exactly
  assert.equal(run("Snow then Rain", 8, undefined, -1).short, "Rain And Snow");
  assert.equal(run("Snow then Rain", 8).short, "Rain And Snow"); // no temperature
  assert.equal(run("Snow then Rain", 8, undefined, -1.1).short, "Snow");
  assert.equal(run("Chance Showers", 8, undefined, 0).short, "Rain And Snow");
  assert.equal(run("Snow Showers", 8, undefined, 0).short, "Snow");
});

test("under 1 cm: only a snowy sky changes", () => {
  same("Sunny", 0, 0, -5);
  same("Sunny then Chance Snow Showers", 0.5);
  assert.equal(run("Snow", 0.9, 2.5, -1).short, "Rain And Snow");
  assert.equal(run("Snow", 0, 0, -5).short, "Chance Flurries");
  assert.equal(run("Heavy Snow", 0.4).short, "Chance Flurries"); // no water or temperature
  same("Rain And Snow Showers", 0.2, 1, 0); // the first words already say rain
});

test("missing is never zero: no day, projected, null or missing amount leave the sky alone", () => {
  const w = sky("Heavy Snow");
  assert.equal(skyFromOurs([w], [])[0], w);
  assert.equal(skyFromOurs([w], [day(20, 1, -5, { date: "2026-12-30" })])[0], w);
  same("Heavy Snow", null);
  same("Heavy Snow", undefined);
  same("Heavy Snow", NaN);
  same("Sunny", 30, 20, -5, { projected: true });
});

/* The whole path, as Detail.jsx runs it. */
const now = Date.parse("2026-12-22T18:00:00Z");
const feed = { resorts: [{ id: "a", days: [{ date: D, snow: 40, periods: [{ name: "AM", phrase: "heavy snow" }] }] }] };
const blend = (d = {}) => ({ fetchedAt: "2026-12-22T17:00:00Z", resorts: { a: { days: [{ date: D, snow: 2.6, water: 2, t: -4.6, ...d }] } } });
const gov = [sky("Sunny")];
const strip = (r, on) => (on && r.snowfall === "tabulator" ? skyFromOurs(gov, r.days) : skyFollowsSnow(gov, r.days));

test("applySnowfall carries our water and temperature, only when finite", () => {
  const d = applySnowfall(feed, blend(), now).resorts[0].days[0];
  assert.deepEqual([d.snow, d.sfSnow, d.ourWater, d.ourT], [2.6, 40, 2, -4.6]);
  const bare = applySnowfall(feed, blend({ water: null, t: undefined }), now).resorts[0].days[0];
  assert.ok(!("ourWater" in bare) && !("ourT" in bare));
});

test("Snow-Forecast's amount and words never reach the row: ours 2.6 cm with 40 cm planted reads Light Snow", () => {
  const r = applySnowfall(feed, blend(), now).resorts[0];
  assert.equal(strip(r, true)[0].short, "Light Snow");
  assert.equal(strip(r, false)[0].short, "Heavy Snow"); // switch off: today's override
  assert.equal(strip(r, false)[0].skyFrom, "sf");
});

test("snowfall off, blend stale or resort uncovered: today's behaviour", () => {
  const uncovered = { fetchedAt: "2026-12-22T17:00:00Z", resorts: {} };
  for (const f of [feed, applySnowfall(feed, blend(), now + 40 * 3600e3), applySnowfall(feed, uncovered, now)])
    assert.deepEqual(strip(f.resorts[0], true), skyFollowsSnow(gov, feed.resorts[0].days));
});

test("the switch: preview in flags.json, off unless this phone turns it on, never without our snowfall", () => {
  const raw = JSON.parse(readFileSync(new URL("../public/flags.json", import.meta.url), "utf8"));
  assert.ok(["off", "preview", "on"].includes(raw["weather.skyOurs"]));
  const k = "weather.skyOurs";
  const m = parseFlags({ "forecast.snowfall": "on", [k]: "preview" });
  assert.equal(resolveFlags(m)[k], false);
  assert.equal(resolveFlags(m, { [k]: true })[k], true);
  assert.equal(resolveFlags(m, { [k]: true, "forecast.snowfall": false })[k], false);
  assert.equal(resolveFlags(parseFlags({ "forecast.snowfall": "on" }), { [k]: true })[k], false);
});
