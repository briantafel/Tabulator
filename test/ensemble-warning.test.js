/* forecast.ensembleWarning (2026-12-23): our snow against every ensemble member. Every number here is invented. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { ensCheck, ENS_MODELS } from "../scripts/blend/ens-check.js";
import { FLAGS, parseFlags, resolveFlags } from "../src/lib/flags.js";
import { MODELS } from "../scripts/archive/om-forecast.js";
import { ensDay, ensNotes, runLine } from "../src/lib/ensemble.js";
import { applySnowfall } from "../src/lib/ours.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const FLAG = "forecast.ensembleWarning";
const NOW = Date.parse("2026-12-23T18:00:00Z");
const INIT = "2026-12-23T00:00:00Z";

const extent = (max, extra = {}) => ({ min: 0, max, n: 82, models: [...ENS_MODELS], ...extra });
const dyn = (byDate, inits = { ecmwf_ifs_ens: INIT, gefs: INIT }) => ({ inits, resorts: { alpha: { extent: byDate } } });
const sheet = (...dates) => ({ resorts: [{ id: "alpha", days: dates.map((date) => ({ date })) }] });
const ours = (...days) => ({ resorts: { alpha: { days: days.map(([date, snow]) => ({ date, snow })) } } });

test("above the highest member is over; equal and below are not; days past the sheet get nothing", () => {
  const out = ours(["2026-12-23", 10.1], ["2026-12-24", 10], ["2026-12-25", 9.9], ["2026-12-26", 50]);
  const doc = dyn(Object.fromEntries(out.resorts.alpha.days.map((d) => [d.date, extent(10)])));
  const res = ensCheck(out, doc, sheet("2026-12-23", "2026-12-24", "2026-12-25"), NOW);
  assert.deepEqual(out.resorts.alpha.days.map((d) => d.ens?.over), [true, false, false, undefined]);
  assert.deepEqual(out.resorts.alpha.days[0].ens, { min: 0, max: 10, n: 82, over: true });
  assert.ok(!("ens" in out.resorts.alpha.days[3]));
  assert.deepEqual(res.ensCheck, { status: "ok", init: INIT, checked: 3, over: 1, missing: 0 });
  assert.deepEqual(out.resorts.alpha.days.map((d) => d.snow), [10.1, 10, 9.9, 50]);
});

test("unchecked is missing with a reason, never 0 and never passed", () => {
  const D = "2026-12-23";
  const one = (doc, forecast = sheet(D), snow = 99) => {
    const out = ours([D, snow]);
    const res = ensCheck(out, doc, forecast, NOW);
    const e = out.resorts.alpha.days[0].ens;
    assert.deepEqual(Object.keys(e), ["missing"], JSON.stringify(e));
    assert.deepEqual([res.ensCheck.status, res.ensCheck.checked, res.ensCheck.over, res.ensCheck.missing], ["unchecked", 0, 0, 1]);
    return e.missing;
  };
  const good = { [D]: extent(1) };
  assert.match(one(null), /missing or unreadable/);
  assert.match(one(dyn(good, { ecmwf_ifs_ens: INIT })), /gefs not in the ensemble run/);
  assert.match(one(dyn(good, { gefs: INIT })), /ecmwf_ifs_ens not in the ensemble run/);
  assert.match(one(dyn({ [D]: extent(1, { models: ["gefs"], n: 31 }) })), /ecmwf_ifs_ens missing for this day/);
  assert.match(one(dyn({ "2026-12-24": extent(1) })), /day not complete/);
  assert.match(one({ inits: { ecmwf_ifs_ens: INIT, gefs: INIT }, resorts: { beta: { extent: good } } }), /resort not in/);
  assert.match(one({ inits: { ecmwf_ifs_ens: INIT, gefs: INIT }, resorts: { alpha: { days: [] } } }), /no member extremes yet/);
  assert.match(one(dyn(good), sheet(D), null), /no snow number/);
  assert.match(one(dyn(good), null), /sheet's days are unknown/);
  // 36 h on the OLDER of the two runs: 00z of the day before is 42 h old at 18 UTC.
  assert.match(one(dyn(good, { ecmwf_ifs_ens: INIT, gefs: "2026-12-22T00:00:00Z" })), /over 36 h old/);
  const edge = ours([D, 0]);
  assert.equal(ensCheck(edge, dyn(good, { ecmwf_ifs_ens: "2026-12-22T06:00:00Z", gefs: INIT }), sheet(D), NOW).ensCheck.status, "ok");
});

test("the switch: a Settings row under forecast.snowfall, default preview", () => {
  const f = FLAGS.find((x) => x.key === FLAG);
  assert.deepEqual([f.kind, f.parent, f.storage], ["row", "forecast.snowfall", "ensembleWarning"]);
  const m = parseFlags({ "forecast.snowfall": "on", [FLAG]: "preview" });
  assert.equal(resolveFlags(m)[FLAG], false);
  assert.equal(resolveFlags(m, { [FLAG]: true })[FLAG], true);
  assert.equal(resolveFlags(m, { [FLAG]: true, "forecast.snowfall": false })[FLAG], false);
});

/** The real build on made-up model water. dynDoc: projections-dyn.json; null = no file. */
function build(mode, dynDoc, forecastDoc) {
  const dir = mkdtempSync(join(tmpdir(), "ens-")), pub = join(dir, "pub"), rawDir = join(dir, "raw/open-meteo-forecast");
  mkdirSync(pub); mkdirSync(rawDir, { recursive: true });
  for (const f of ["blend.json", "slr.json", "blend-factor-overrides.json"]) copyFileSync(join(ROOT, "public", f), join(pub, f));
  const flags = { ...read("public/flags.json"), "forecast.snowfall": "on", [FLAG]: mode, "forecast.nbmSnowLine": "off" };
  if (mode === undefined) delete flags[FLAG];
  writeFileSync(join(pub, "flags.json"), JSON.stringify(flags));
  const fetchedAt = new Date(NOW).toISOString();
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ fetchedAt }));
  writeFileSync(join(pub, "forecast.json"), JSON.stringify(forecastDoc ?? { resorts: [{ id: "alta", days: [{ date: "2026-12-24" }, { date: "2026-12-25" }] }] }));
  if (dynDoc) writeFileSync(join(pub, "projections-dyn.json"), JSON.stringify(dynDoc));
  const time = Array.from({ length: 24 * 12 }, (_, i) => new Date(Date.parse("2026-12-22T00:00:00Z") + i * 3600e3).toISOString().slice(0, 16));
  const hourly = { time };
  for (const m of MODELS) {
    hourly[`precipitation_${m}`] = time.map(() => 0.5);
    hourly[`temperature_2m_${m}`] = time.map(() => -8);
  }
  const gz = gzipSync(JSON.stringify({ hourly }));
  for (const r of read("src/data/resorts.json").resorts) writeFileSync(join(rawDir, `${r.id}.json.gz`), gz);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/blend/build.js"), dir, pub], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(readFileSync(join(pub, "blend-forecast.json"), "utf8"));
  delete doc.generatedAt;
  return { doc, log: run.stderr };
}

test("whole build: off is the file without the check; on only adds ens fields; no file still publishes and warns", () => {
  const doc = { inits: { ecmwf_ifs_ens: INIT, gefs: INIT }, resorts: { alta: { extent: { "2026-12-24": extent(0.1), "2026-12-25": extent(500) } } } };
  const off = build("off", doc), none = build(undefined, doc), on = build("preview", doc), gone = build("on", null);
  assert.equal(JSON.stringify(off.doc), JSON.stringify(none.doc));
  assert.ok(!/"ens(Check)?":/.test(JSON.stringify(off.doc)));
  assert.ok(!/ensemble/i.test(off.log));
  assert.deepEqual(on.doc.resorts.alta.days.filter((d) => d.ens && !d.ens.missing).map((d) => [d.date, d.ens.over]), [["2026-12-24", true], ["2026-12-25", false]]);
  assert.deepEqual([on.doc.ensCheck.status, on.doc.ensCheck.checked, on.doc.ensCheck.over], ["partial", 2, 1]);
  assert.ok(on.doc.resorts.alta.days.filter((d) => d.date > "2026-12-25").every((d) => !("ens" in d)));
  assert.match(on.log, /::warning title=blend: ensemble check incomplete::\d+ resort-days not checked/);
  assert.equal(gone.doc.ensCheck.status, "unchecked");
  assert.match(gone.log, /missing or unreadable/);
  // Take the added fields away and nothing differs.
  for (const b of [on, gone]) {
    delete b.doc.ensCheck;
    for (const r of Object.values(b.doc.resorts)) for (const d of r.days) delete d.ens;
    assert.equal(JSON.stringify(b.doc), JSON.stringify(off.doc));
  }
});

test("whole build: valid JSON of the wrong shape never stops the blend and leaves nothing half checked", () => {
  const inits = { ecmwf_ifs_ens: INIT, gefs: INIT };
  const fine = { "2026-12-24": extent(1), "2026-12-25": extent(1) };
  const dynOk = { inits, resorts: { alta: { extent: fine } } };
  const off = build("off", dynOk);
  const cases = [
    // The first day is good and the second throws, so there is a half-written field to take back.
    [{ inits, resorts: { alta: { extent: { ...fine, "2026-12-25": extent(1, { models: 2 }) } } } }],
    [dynOk, { resorts: {} }],
    [dynOk, { resorts: [null] }],
    [dynOk, { resorts: [{ id: "alta", days: {} }] }],
  ];
  for (const [dynDoc, forecastDoc] of cases) {
    const bad = build("on", dynDoc, forecastDoc);
    assert.deepEqual(bad.doc.ensCheck, { status: "unchecked", init: null, checked: 0, over: 0, missing: null });
    assert.match(bad.log, /::warning title=blend: ensemble check failed::/);
    delete bad.doc.ensCheck;
    assert.equal(JSON.stringify(bad.doc), JSON.stringify(off.doc));
  }
});

/* Screen half: lib/ensemble.js and the ens pass-through in applySnowfall. */
test("screen: what is marked, what is said, and missing never reads as passed", () => {
  const ens = { min: 0, max: 71.12, n: 82, over: true }; // 28"
  const day = (date, snow, e = ens) => ({ date, snow, ens: e });
  assert.equal(ensDay(day("2026-12-28", 76.2), false, true), "over");
  // 28.2" is above 28" in the file but prints as 28 on the chart and in the list.
  assert.equal(ensDay(day("2026-12-28", 71.6), false, true), null);
  assert.equal(ensDay(day("2026-12-28", 71.6), false, false), null);
  assert.equal(ensDay(day("2026-12-28", 76.2, { ...ens, over: false }), false), null);
  assert.equal(ensDay(day("2026-12-28", 76.2, { missing: "x" }), false), "unchecked");
  assert.equal(ensDay({ date: "2026-12-28", snow: 76.2 }, false), "unchecked");
  assert.equal(ensDay({ ...day("2026-12-28", 76.2), projected: true }, false), null);
  const notes = ensNotes([day("2026-12-28", 76.2), day("2026-12-29", 1, { missing: "x" })], false, true);
  assert.deepEqual(notes.over, ['Mon 28: our 30" is above all 82 ensemble runs (0 to 28"). Treat it as a high-end number.']);
  assert.equal(notes.unchecked, "Tue 29: Ensemble check unavailable for this day.");
  assert.equal(runLine("2026-12-23T00:00:00Z"), "Ensemble run: Dec 23, 00z.");
  assert.equal(runLine(null), null);
});

test("screen: applySnowfall passes ens and the run time through", () => {
  const ens = { min: 0, max: 5, n: 82, over: true };
  const feed = { resorts: [{ id: "a", days: [{ date: "2026-12-23", snow: 1 }, { date: "2026-12-24", snow: 1 }] }] };
  const blend = { fetchedAt: "2026-12-23T12:00:00Z", ensCheck: { init: INIT },
    resorts: { a: { days: [{ date: "2026-12-23", snow: 9, ens }, { date: "2026-12-24", snow: 2 }] } } };
  const r = applySnowfall(feed, blend, NOW).resorts[0];
  assert.deepEqual(r.days[0].ens, ens);
  assert.equal("ens" in r.days[1], false);
  assert.equal(r.ensInit, INIT);
});
