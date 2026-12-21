import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { carryReported, carryForwardReports, MAX_CARRY_MS } from "../scripts/season/carry.js";
import { reported, STALE_HIDE_MS } from "../src/lib/season.js";

const H = 3600e3;
const T0 = Date.parse("2026-12-20T14:07:00Z");
const resorts = [{ id: "alta", otsPath: "utah/alta" }, { id: "bird", otsPath: "utah/snowbird" }, { id: "nopage" }, { id: "newbie", otsPath: "x/new" }];
const rep = (cm) => ({ issued: "2026-12-20T13:00:00Z", last7Cm: cm, baseCm: 100, summitCm: 150, days: [["2026-12-19", cm]] });
const run1 = () => ({ generatedAt: new Date(T0).toISOString(), resorts: { alta: { asOf: "2026-12-20", reported: rep(40) }, bird: { reported: rep(0) }, nopage: {}, newbie: {} } });

test("first run complete, second run degraded: the reports not read are carried, stale, with their original time, values unchanged (a real 0 stays 0, never filled)", () => {
  const prev = run1();
  const out = { alta: {}, bird: {}, nopage: {}, newbie: {} };                      // this run read nothing
  const r = carryForwardReports(out, resorts, prev, { nowMs: T0 + 2 * H });
  assert.deepEqual(r.carried.sort(), ["alta", "bird"]);
  assert.deepEqual(r.dropped, []);
  assert.equal(out.alta.reported.stale, true);
  assert.equal(out.alta.reported.asOf, new Date(T0).toISOString());
  assert.equal(out.alta.reported.last7Cm, 40);
  assert.equal(out.bird.reported.last7Cm, 0, "a genuine previous 0 is carried as it was");
  assert.equal(out.nopage.reported, undefined, "no OnTheSnow page: nothing to carry");
  assert.equal(out.newbie.reported, undefined, "no previous value: stays missing, not zero");
  assert.equal(prev.resorts.alta.reported.stale, undefined, "the previous file is not mutated");
});

test("a resort read fresh this run is never replaced; partial degradation mixes fresh and stale", () => {
  const out = { alta: { reported: { ...rep(55) } }, bird: {} };
  carryForwardReports(out, resorts, run1(), { nowMs: T0 + H });
  assert.equal(out.alta.reported.last7Cm, 55); assert.equal(out.alta.reported.stale, undefined);
  assert.equal(out.bird.reported.stale, true);
});

test("a carried value keeps its ORIGINAL time on every later degraded run, and is dropped once older than 72 h", () => {
  let doc = run1(), now = T0;
  const step = (hours) => {
    now += hours * H;
    const out = { alta: {}, bird: {} };
    const r = carryForwardReports(out, resorts, doc, { nowMs: now });
    doc = { generatedAt: new Date(now).toISOString(), resorts: out };
    return r;
  };
  assert.deepEqual(step(30).carried.sort(), ["alta", "bird"]);                 // 30 h old
  assert.equal(doc.resorts.alta.reported.asOf, new Date(T0).toISOString(), "not re-stamped with the newer file's time");
  assert.deepEqual(step(30).carried.sort(), ["alta", "bird"]);                 // 60 h old
  const last = step(13);                                                        // 73 h old
  assert.deepEqual(last.carried, []); assert.deepEqual(last.dropped.sort(), ["alta", "bird"]);
  assert.equal(doc.resorts.alta.reported, undefined);
  assert.equal(MAX_CARRY_MS, 72 * H);
  // exactly at the limit still carries
  assert.ok(carryReported({ reported: rep(1) }, { prevGeneratedAt: new Date(T0).toISOString(), nowMs: T0 + 72 * H }));
  assert.equal(carryReported({ reported: rep(1) }, { prevGeneratedAt: new Date(T0).toISOString(), nowMs: T0 + 72 * H + 1 }), null);
});

test("no previous file, unreadable previous file, no timestamp or a time in the future: nothing carried, nothing thrown", () => {
  for (const prev of [null, undefined, {}, { resorts: null }, { generatedAt: "garbage", resorts: { alta: { reported: rep(5) } } }, { resorts: { alta: { reported: rep(5) } } },
    { generatedAt: new Date(T0 + 5 * H).toISOString(), resorts: { alta: { reported: rep(5) } } }]) {
    const out = { alta: {} };
    assert.doesNotThrow(() => carryForwardReports(out, resorts, prev, { nowMs: T0 }));
    assert.equal(out.alta.reported, undefined);
  }
});

test("build.js wires it: previous file read before the build, carry runs after the OnTheSnow loop and before the file is written, loud log line", () => {
  const src = readFileSync(new URL("../scripts/season/build.js", import.meta.url), "utf8");
  const at = (re) => src.search(re);
  assert.ok(at(/prevDoc = JSON\.parse/) > 0 && at(/prevDoc = JSON\.parse/) < at(/awdbBudget\(\{ totalMs/));
  assert.ok(at(/onthesnow: \$\{otsOk\}/) < at(/carryForwardReports\(out, resorts, prevDoc/) && at(/carryForwardReports\(out, resorts, prevDoc/) < at(/writeFile\(`\$\{outDir\}\/season\.json`/));
  assert.match(src, /::warning title=Season resort reports carried forward::/);
  assert.doesNotMatch(src, /reported\s*=\s*\{[^}]*last7Cm:\s*0/, "never a zero fill");
});

test("app: a stale report shows (marked) under 48 h and is hidden after; fresh ones are unchanged; no crash on odd input", () => {
  const asOf = new Date(T0).toISOString();
  const s = (extra) => ({ new7Cm: 3, reported: { last7Cm: 22, days: [["2026-12-19", 22]], ...extra } });
  const fresh = reported(s({}), T0);
  assert.equal(fresh.last7Cm, 22); assert.equal(fresh.stale, false); assert.equal(fresh.asOf, null);
  const st = reported(s({ stale: true, asOf }), T0 + 47 * H);
  assert.equal(st.last7Cm, 22); assert.equal(st.stale, true); assert.equal(st.asOf, asOf);
  assert.equal(reported(s({ stale: true, asOf }), T0 + 49 * H), null, "older than 48 h: missing, not shown");
  assert.equal(reported(s({ stale: true }), T0), null, "stale without a date: treated as too old");
  assert.equal(reported(s({ stale: true, asOf: "junk" }), T0), null);
  assert.equal(STALE_HIDE_MS, 48 * H);
  for (const bad of [undefined, null, {}, { reported: null }, { reported: { stale: true } }]) assert.doesNotThrow(() => reported(bad, T0));
});
