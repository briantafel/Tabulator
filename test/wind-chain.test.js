/* scripts/wind/chain.js, section 3 of claude/wind-veto-spec-2026-12-22.md. Every wind number here is made up. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MPH_KMH, SOURCES, VETO_KMH, median, runChain, windDoc } from "../scripts/wind/chain.js";
import { zonedToUtc } from "../scripts/archive/common.js";
import { VETO_WIND, WIND_RED } from "../src/lib/constants.js";

const DEN = "America/Denver";
const ALTA = { id: "alta", tz: DEN, slugs: ["Alta"] };
const PAL = { id: "palisades", tz: "America/Los_Angeles", slugs: ["Squaw-Valley", "Alpine-Meadows"] };
const NOW = Date.parse("2026-12-22T13:00:00Z"); // 06:00 in Denver
const D1 = "2026-12-23";
const H = 3600e3;
const sec = (ms) => Math.floor(ms / 1000);
const at = (date, hour, tz = DEN) => Date.parse(zonedToUtc(date, hour, tz));
const ago = (h, now = NOW) => sec(now - h * H);

const row = (source, variable, blocks, extra = {}) => ({
  source, tier: null, model: null, variable, station: null, resort: "alta", member: null, period: null, unit: "km/h",
  issued: ago(4), fetched: ago(3), blocks: blocks.map(([a, b, v]) => [sec(a), sec(b), v]), ...extra,
});
/* One Snow-Forecast period row: AM 06-12, PM 12-18, night 18-06 local. */
const HOURS = { am: [6, 12], pm: [12, 18], night: [18, 23] };
const sf = (tier, period, v, { date = D1, fetched = ago(3), resort = "alta", station = "Alta", tz = DEN } = {}) =>
  row("snow-forecast", "wind_speed", [[at(date, HOURS[period][0], tz), at(date, HOURS[period][1], tz), v]], { tier, period, station, resort, fetched, issued: null });
const nws = (v, { date = D1, from = 8, to = 16, variable = "wind_speed", ...extra } = {}) =>
  row("nws", variable, [[at(date, from), at(date, to), v]], extra);
const nbm = (blocks, extra = {}) => row("nbm", "wind_speed_max", blocks, { model: "nbm", ...extra });

const day = (series, { resorts = [ALTA], date = D1, now = NOW, forecast = null, paidOff = false, id = resorts[0].id } = {}) =>
  runChain({ resorts, series, forecast, now, paidOff }).resorts[id].find((d) => d.date === date);

test("the app's own thresholds", () => {
  assert.equal(VETO_KMH, VETO_WIND);
  assert.equal(31 * MPH_KMH, WIND_RED);
});

test("step 1 wins even when an alternate is higher, and takes the higher of AM and PM", () => {
  const d = day([sf("top", "am", 40), sf("top", "pm", 52), nws(90)]);
  assert.deepEqual([d.step, d.code, d.windMax], [1, "paid-top", 52]);
  assert.equal(d.until, new Date(NOW - 3 * H + 26 * H).toISOString());
});

test("a newer mid scrape raises step 1; a lower one and an older one do not", () => {
  const top = [sf("top", "am", 40, { fetched: ago(10) }), sf("top", "pm", 40, { fetched: ago(10) })];
  const mid = (v, h) => [sf("mid", "am", v, { fetched: ago(h) }), sf("mid", "pm", 1, { fetched: ago(h) })];
  const up = day([...top, ...mid(50, 2)]);
  assert.deepEqual([up.windMax, up.raised, up.step], [50, true, 1]);
  assert.equal(up.until, new Date(NOW - 2 * H + 26 * H).toISOString());
  assert.equal(day([...top, ...mid(30, 2)]).windMax, 40);
  assert.equal(day([...top, ...mid(50, 12)]).windMax, 40);
});

test("forecast.json counts as paid-mid when newer than the archive's mid, never on night wind", () => {
  const top = [sf("top", "am", 40, { fetched: ago(10) }), sf("top", "pm", 40, { fetched: ago(10) })];
  const doc = (h, am) => ({ generatedAt: new Date(NOW - h * H).toISOString(), units: { wind: "km/h" },
    resorts: [{ id: "alta", days: [{ date: D1, windMax: 99, periods: [{ name: "am", wind: am }, { name: "pm", wind: 20 }, { name: "night", wind: 99 }] }] }] });
  assert.equal(day(top, { forecast: doc(1, 55) }).windMax, 55);
  assert.equal(day(top, { forecast: doc(12, 55) }).windMax, 40);
  assert.equal(day([], { forecast: doc(1, 30) }).code, "paid-mid");
  assert.equal(day([], { forecast: doc(1, 30) }).windMax, 30);
  assert.equal(day([], { forecast: doc(27, 30) }).windMax, null);
});

test("night is ignored", () => {
  assert.equal(day([sf("top", "am", 30), sf("top", "pm", 30), sf("top", "night", 120)]).windMax, 30);
  assert.equal(day([sf("top", "night", 120)]).windMax, null);
});

test("a snapshot 26 h old counts; at 26 h 01 min it is dropped", () => {
  const snap = (h) => [sf("top", "am", 30, { fetched: ago(h) }), sf("top", "pm", 30, { fetched: ago(h) })];
  assert.equal(day(snap(26)).windMax, 30);
  assert.equal(day(snap(26 + 1 / 60)).windMax, null);
  assert.equal(runChain({ resorts: [ALTA], series: snap(27), now: NOW }).stats.tooOld["paid-top"], 1);
});

test("an older snapshot with both periods beats a newer one with PM only", () => {
  const d = day([sf("top", "am", 30, { fetched: ago(10) }), sf("top", "pm", 35, { fetched: ago(10) }), sf("top", "pm", 80, { fetched: ago(1) })]);
  assert.equal(d.windMax, 35);
});

test("today PM alone counts; other days it does not; after 16:00 with nothing there is no entry", () => {
  const today = "2026-12-22";
  assert.equal(day([sf("top", "pm", 33, { date: today })], { date: today }).windMax, 33);
  assert.equal(day([sf("top", "pm", 33)]).windMax, null);
  const evening = Date.parse("2026-12-23T00:30:00Z"); // 17:30 in Denver on the 22nd
  const r = runChain({ resorts: [ALTA], series: [], now: evening });
  assert.equal(r.resorts.alta.length, 6);
  assert.equal(r.resorts.alta[0].date, D1);
  assert.equal(r.stats.omitted, 1);
});

test("a block with one lift hour counts; one ending at 08:00 does not; 5 h of cover is missing", () => {
  const b = (from, to, v) => [at(D1, from), at(D1, to), v];
  assert.equal(day([nbm([b(7, 9, 70), b(9, 15, 10)])]).windMax, 70);
  assert.equal(day([nbm([b(2, 8, 70), b(8, 16, 10)])]).windMax, 10);
  assert.equal(day([nbm([b(8, 13, 70)])]).windMax, null);
  assert.equal(day([nbm([b(8, 14, 70)])]).windMax, 70);
});

test("today needs only the hours left before 16:00", () => {
  const now = at("2026-12-22", 13);
  const s = [nbm([[at("2026-12-22", 13), at("2026-12-22", 16), 44]], { issued: ago(2, now) })];
  assert.equal(day(s, { date: "2026-12-22", now }).windMax, 44);
});

test("Pacific, Mountain and Eastern lift windows, and both clock-change days", () => {
  for (const tz of ["America/Los_Angeles", DEN, "America/New_York"]) {
    for (const [date, today] of [[D1, "2026-12-22"], ["2027-03-14", "2027-03-13"], ["2027-11-07", "2027-11-06"]]) {
      const now = at(today, 6, tz);
      const resort = { id: "x", tz, slugs: ["x"] };
      const block = (from, to, v) => row("nbm", "wind_speed_max", [[at(date, from, tz), at(date, to, tz), v]], { model: "nbm", resort: "x", issued: ago(1, now) });
      assert.equal(day([block(8, 16, 20)], { resorts: [resort], date, now }).windMax, 20, `${tz} ${date}`);
      assert.equal(day([block(16, 22, 90)], { resorts: [resort], date, now }).windMax, null, `${tz} ${date} after lifts`);
      assert.equal(at(date, 16, tz) - at(date, 8, tz), 8 * H);
    }
  }
});

const members = (n, valueOf, extra = {}) => Array.from({ length: n }, (_, m) =>
  row("dynamical-ens", "gust_max", [[at(D1, 8), at(D1, 16), valueOf(m)]], { model: "ecmwf_ifs_ens", member: m, ...extra }));

test("an ensemble gives its median member, not the highest", () => {
  assert.equal(day(members(51, (m) => (m === 50 ? 200 : m))).windMax, 25);
  assert.equal(median([1, 2, 3, 10]), 2.5);
});

test("under 80% of members is missing", () => {
  assert.equal(day(members(41, () => 30)).windMax, 30); // 80.4%
  assert.equal(day(members(40, () => 30)).windMax, null); // 78.4%
});

test("two runs of one source are never mixed: the newest one that covers the day", () => {
  const old = nbm([[at(D1, 8), at(D1, 16), 60]], { issued: ago(12) });
  const fresh = nbm([[at(D1, 8), at(D1, 11), 90]], { issued: ago(2) });
  assert.equal(day([old, fresh]).windMax, 60);
});

test("step 2 is the highest source: steady 50 beats gust 40", () => {
  const d = day([nws(40, { variable: "wind_gust" }), nws(50)]);
  assert.deepEqual([d.step, d.code, d.windMax], [2, "nws-steady", 50]);
});

test("45.0 mph is not over; 45.3 is over and is stored as 46", () => {
  const line = day([nws(45 * MPH_KMH)]).windMax;
  assert.ok(!(line > VETO_KMH));
  assert.equal(day([nws(45.3 * MPH_KMH)]).windMax, 46 * MPH_KMH);
  assert.equal(day([nws(47 * MPH_KMH)]).windMax, 47 * MPH_KMH);
});

const pal = (tier, period, v, station, fetched = ago(3)) => sf(tier, period, v, { resort: "palisades", station, tz: PAL.tz, fetched });

test("two-page resorts: the higher of the two from one snapshot, and one page alone is flagged", () => {
  const both = [pal("top", "am", 30, "Squaw-Valley"), pal("top", "pm", 30, "Squaw-Valley"), pal("top", "am", 48, "Alpine-Meadows"), pal("top", "pm", 20, "Alpine-Meadows")];
  const d = day(both, { resorts: [PAL] });
  assert.deepEqual([d.windMax, d.onePage], [48, false]);
  const one = day(both.slice(0, 2), { resorts: [PAL] });
  assert.deepEqual([one.windMax, one.onePage], [30, true]);
});

test("two-page resorts in forecast.json take the higher of periods and windMax", () => {
  const doc = (id) => ({ generatedAt: new Date(NOW - H).toISOString(), units: { wind: "km/h" },
    resorts: [{ id, days: [{ date: D1, windMax: 66, periods: [{ name: "am", wind: 20 }, { name: "pm", wind: 25 }] }] }] });
  assert.equal(day([], { resorts: [PAL], forecast: doc("palisades") }).windMax, 66);
  assert.equal(day([], { forecast: doc("alta") }).windMax, 25);
});

test("a wrong unit throws; out of range is dropped and counted; nothing at all is null, never 0", () => {
  assert.throws(() => day([nws(20, { unit: "mph" })]), /wrong unit/);
  assert.throws(() => day([], { forecast: { units: { wind: "mph" }, resorts: [] } }), /wrong unit/);
  const r = runChain({ resorts: [ALTA], series: [nws(301), nws(-1, { variable: "wind_gust" }), nbm([[at(D1, 8), at(D1, 16), null]])], now: NOW });
  const d = r.resorts.alta.find((x) => x.date === D1);
  assert.equal(d.windMax, null);
  assert.equal(d.until, new Date(NOW + 6 * H).toISOString());
  assert.deepEqual(r.stats.outOfRange, { "nws-steady": 1, "nws-gust": 1 });
});

test("paid off uses no paid row and no forecast.json", () => {
  const forecast = { generatedAt: new Date(NOW).toISOString(), units: { wind: "km/h" }, resorts: [{ id: "alta", days: [{ date: D1, periods: [{ name: "am", wind: 99 }, { name: "pm", wind: 99 }] }] }] };
  const d = day([sf("top", "am", 90), sf("top", "pm", 90), sf("mid", "am", 80), sf("mid", "pm", 80), nws(22)], { forecast, paidOff: true });
  assert.deepEqual([d.step, d.code, d.windMax], [2, "nws-steady", 22]);
  assert.deepEqual(Object.keys(d.alts), ["nws-steady"]);
});

test("seven days, and the published file carries no source, step or label", () => {
  const r = runChain({ resorts: [ALTA], series: [sf("top", "am", 30), sf("top", "pm", 30)], now: NOW });
  const doc = windDoc(r, NOW);
  assert.equal(doc.resorts.alta.days.length, 7);
  assert.equal(doc.resorts.alta.days[6].date, "2026-12-28");
  assert.deepEqual(doc.units, { wind: "km/h" });
  for (const d of doc.resorts.alta.days) assert.deepEqual(Object.keys(d), ["date", "windMax", "until"]);
  const text = JSON.stringify(doc);
  for (const s of SOURCES) assert.ok(!text.includes(s.code) && !text.includes(s.source), s.code);
});

test("chain_read.py reads every source and model the table names", () => {
  const py = readFileSync(new URL("../scripts/wind/chain_read.py", import.meta.url), "utf8");
  for (const s of SOURCES) for (const word of [s.source, s.variable, s.model, s.tier]) if (word) assert.ok(py.includes(`"${word}"`), `${s.code}: ${word}`);
});
