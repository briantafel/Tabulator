/* scripts/wind/build.js: what is written, when, and what is never printed. Every wind number here is made up. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, parseArgs, run } from "../scripts/wind/build.js";
import { SOURCES, windDoc } from "../scripts/wind/chain.js";
import { zonedToUtc } from "../scripts/archive/common.js";

const NOW = Date.parse("2026-12-22T13:00:00Z");
const H = 3600e3;
const DATES = ["2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"];
const sec = (ms) => Math.floor(ms / 1000);
const at = (date, hour) => sec(Date.parse(zonedToUtc(date, hour, "America/Denver")));

const paid = (tier, period, v, fetchedH) => ({
  source: "snow-forecast", tier, model: null, variable: "wind_speed", station: "Alta", resort: "alta", member: null, period, unit: "km/h",
  issued: null, fetched: sec(NOW - fetchedH * H),
  blocks: DATES.map((d) => [at(d, period === "am" ? 6 : 12), at(d, period === "am" ? 12 : 18), v]),
});
const gust = (v, fetchedH = 2) => ({
  source: "nws", tier: null, model: null, variable: "wind_gust", station: "x", resort: "alta", member: null, period: null, unit: "km/h",
  issued: sec(NOW - 3 * H), fetched: sec(NOW - fetchedH * H), blocks: DATES.map((d) => [at(d, 8), at(d, 16), v]),
});
const PAID = [paid("top", "am", 137, 10), paid("top", "pm", 137, 10), paid("mid", "am", 139, 2), paid("mid", "pm", 139, 2)];
const FORECAST = { generatedAt: new Date(NOW - H).toISOString(), units: { wind: "km/h" },
  resorts: [{ id: "alta", days: DATES.map((date) => ({ date, windMax: 139, periods: [{ name: "am", wind: 139 }, { name: "pm", wind: 139 }] })) }] };

function setup({ mode = "preview", series = [...PAID, gust(50)], sources, live, forecast = FORECAST } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wind-"));
  const put = (name, v) => { const p = join(dir, name); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); return p; };
  const paths = {
    flags: put("flags.json", mode === null ? {} : { "forecast.summitWind": mode }),
    live: join(dir, "wind.json"),
    forecast: put("forecast.json", forecast),
    resorts: put("resorts.json", { resorts: [{ id: "alta", tz: "America/Denver", slugs: ["Alta"] }, { id: "far", tz: "Europe/Zurich", slugs: ["Far"], archiveOnly: true }] }),
    sources: put("wind-sources.json", sources ?? { reads: {}, series }),
  };
  if (live !== undefined) put("wind.json", live);
  return { dir, paths };
}
function go(argv, opts) {
  const { dir, paths } = setup(opts);
  const lines = [];
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  utimesSync(summary, new Date(NOW), new Date(NOW));
  const code = run(argv, { now: NOW, paths, log: (l) => lines.push(l), summary });
  const written = existsSync(paths.live) ? readFileSync(paths.live, "utf8") : null;
  return { code, paths, log: lines.join("\n"), summary: readFileSync(summary, "utf8"), written, doc: written && JSON.parse(written) };
}

test("arguments: flags, =true/=false, --paid, and anything else is refused", () => {
  assert.deepEqual(parseArgs([]), { plan: false, count: false, force: false, paidOff: false });
  assert.deepEqual(parseArgs(["--force=true", "--count=false", "--paid=off"]), { plan: false, count: false, force: true, paidOff: true });
  assert.equal(parseArgs(["--paid=on"]).paidOff, false);
  assert.throws(() => parseArgs(["--paid=no"]), /unknown argument/);
  assert.throws(() => parseArgs(["--dry"]), /unknown argument/);
  assert.equal(go(["--nope"]).code, 2);
});

test("the inputs table: every cell", () => {
  const d = (mode, o = {}) => decide({ mode, now: NOW, liveAt: NOW - H, count: false, force: false, ...o });
  const cell = (r) => `${r.go ? "go" : "skip"}${r.publish ? "+publish" : ""}`;
  assert.equal(cell(d("off")), "skip");
  assert.equal(cell(d("off", { force: true })), "skip");
  assert.equal(cell(d("off", { count: true })), "go");
  assert.equal(cell(d("off", { count: true, force: true })), "go");
  for (const mode of ["preview", "on"]) {
    assert.equal(cell(d(mode)), "skip");                                       // live file 1 h old
    assert.equal(cell(d(mode, { liveAt: NOW - 2.5 * H })), "go+publish");
    assert.equal(cell(d(mode, { liveAt: NaN })), "go+publish");
    assert.equal(cell(d(mode, { force: true })), "go+publish");
    assert.equal(cell(d(mode, { count: true })), "go");
    assert.equal(cell(d(mode, { count: true, force: true })), "go");
  }
});

test("--plan prints go or skip with the reason, and reads only the switch and the live file", () => {
  const broken = { sources: "not json", forecast: "not json" };
  assert.match(go(["--plan"], { ...broken, mode: "off" }).log, /^skip \(switch forecast\.summitWind is off/);
  assert.match(go(["--plan"], { ...broken, mode: null }).log, /^skip \(/);
  assert.match(go(["--plan"], broken).log, /^go \(switch preview/);
  const fresh = go(["--plan"], { ...broken, live: { generatedAt: new Date(NOW - H).toISOString() } });
  assert.match(fresh.log, /^skip \(public\/wind\.json is 1\.0 h old/);
  assert.match(go(["--plan", "--force"], { ...broken, live: { generatedAt: new Date(NOW - H).toISOString() } }).log, /^go \(/);
});

test("off and count write no file", () => {
  for (const argv of [[], ["--force"]]) {
    const r = go(argv, { mode: "off" });
    assert.deepEqual([r.code, r.written], [0, null]);
    assert.match(r.log, /skipped: switch forecast\.summitWind is off/);
  }
  for (const mode of ["off", "preview", "on"]) {
    const r = go(["--count"], { mode });
    assert.deepEqual([r.code, r.written], [0, null]);
    assert.match(r.log, /count only, nothing written/);
  }
});

test("a build writes app resorts only, seven days, and no source code", () => {
  const r = go([]);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.doc.resorts), ["alta"]);
  assert.equal(r.doc.resorts.alta.days.length, 7);
  for (const s of SOURCES) assert.ok(!r.written.includes(s.code) && !r.written.includes(s.source), s.code);
});

test("all gaps still publishes and exits 0, with a warning, a count and a share", () => {
  const r = go([], { series: [gust(50, 99)], forecast: { units: { wind: "km/h" }, resorts: [] } });
  assert.equal(r.code, 0);
  assert.ok(r.doc.resorts.alta.days.every((d) => d.windMax === null));
  assert.match(r.log, /::warning title=Wind missing::7 resort-days have no wind from any source: 100\.0% \(7 of 7\)/);
  assert.match(r.log, /alta 2026-12-23 gap/);
});

test("over 25% on step 2 warns", () => {
  assert.match(go([], { series: [gust(50)], forecast: { units: { wind: "km/h" }, resorts: [] } }).log, /::warning title=Wind on step 2::/);
});

test("nothing readable, a missing or garbled read, or a wrong unit writes nothing and exits 1", () => {
  for (const opts of [
    { series: [] },
    { sources: "{ \"series\": [137" },
    { series: [{ ...gust(50), unit: "mph" }] },
    { forecast: { units: { wind: "mph" }, resorts: [] } },
  ]) {
    const r = go([], opts);
    assert.deepEqual([r.code, r.written], [1, null]);
    assert.match(r.log, /::error title=wind build::/);
    assert.doesNotMatch(r.log, /137/);
  }
});

test("one unreadable source is a warning, a paid one unnamed, and the build goes on", () => {
  const r = go([], { sources: { reads: { "snow-forecast": { ok: false } }, series: [gust(50)] } });
  assert.equal(r.code, 0);
  assert.match(r.log, /::warning title=wind read failed::a paid source could not be read/);
  assert.doesNotMatch(r.log, /::warning[^\n]*paid-(top|mid)/);
});

test("--paid=off publishes and no paid row or forecast.json reaches the result", () => {
  const r = go(["--paid=off"]);
  assert.equal(r.code, 0);
  assert.ok(r.doc.resorts.alta.days.slice(0, 6).every((d) => d.windMax === 50));
  assert.equal(r.doc.resorts.alta.days[6].windMax, null);
  assert.match(r.log, /3 and 4: not computed with --paid=off/);
});

test("the change count is printed: today against new, step 2 against step 1, paid on against off", () => {
  const r = go(["--count"]);
  assert.match(r.log, /1\. Over 45 mph.*6 resort-days/);
  assert.match(r.log, /all days: today's 6, new 6, both 6/);
  assert.match(r.log, /4-day windows: today's 3, new 3/);
  assert.match(r.log, /step 2 in total: agreed 100\.0% \(6 of 6\)/);
  assert.match(r.log, /nws-gust: agreed 0\.0% \(0 of 6\), over-called 0, under-called 6/);
  assert.match(r.log, /all days: paid on 6, paid off 0, both 0, only paid on 6/);
  assert.match(r.summary, /Change count/);
});

test("no paid value, in km/h or mph, appears in the log, summary or annotations in any mode", () => {
  const shown = /(?<![\d.])(137|139|85|86)(?![\d.])/;
  for (const [argv, mode] of [[[], "preview"], [[], "on"], [[], "off"], [["--count"], "off"], [["--count"], "preview"], [["--paid=off"], "preview"], [["--plan"], "preview"]]) {
    const r = go(argv, { mode });
    for (const text of [r.log, r.summary]) {
      assert.doesNotMatch(text.replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z)?/g, ""), shown, `${argv} ${mode}`);
      assert.doesNotMatch(text, /snow-?forecast\.com|Snow-Forecast/, `${argv} ${mode}`);
    }
  }
});

test("the file carries the stamp of the forecast.json that was read", () => {
  const result = { resorts: {} };
  assert.equal(windDoc(result, NOW, FORECAST.generatedAt).forecastGeneratedAt, FORECAST.generatedAt);
  assert.equal(windDoc(result, NOW).forecastGeneratedAt, null);
});
