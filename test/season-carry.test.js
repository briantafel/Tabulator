import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { carryReported, carryForwardReports, describeCarry, CARRY_PHASE, MAX_CARRY_MS } from "../scripts/season/carry.js";
import { writeDegraded } from "../scripts/season/phase.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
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
  assert.match(src, /describeCarry\(out, resorts, cf/);
  assert.match(src, /degraded\.push\(\.\.\.cd\.names\)/, "any carried, dropped or missing report sets the degraded output");
  assert.ok(at(/describeCarry\(out, resorts, cf/) < at(/writeFile\(`\$\{outDir\}\/season\.json`/));
  assert.ok(at(/writeDegraded\(degraded, undefined, undefined, degradedDetail/) > at(/writeFile\(`\$\{outDir\}\/season\.json`/), "output written after the file is saved");
  assert.doesNotMatch(src, /reported\s*=\s*\{[^}]*last7Cm:\s*0/, "never a zero fill");
});

test("app: a stale report is a dash with the switch OFF (pre-carry behaviour); ON it shows marked under 48 h and is hidden after; fresh ones unchanged; no crash on odd input", () => {
  const asOf = new Date(T0).toISOString();
  const s = (extra) => ({ new7Cm: 3, reported: { last7Cm: 22, days: [["2026-12-19", 22]], ...extra } });
  const fresh = reported(s({}), T0);
  assert.equal(fresh.last7Cm, 22); assert.equal(fresh.stale, false); assert.equal(fresh.asOf, null);
  assert.deepEqual(reported(s({}), T0, { stale: true }), fresh, "a fresh report is identical with the switch on or off");
  assert.equal(reported(s({ stale: true, asOf }), T0 + H), null, "switch OFF: stale = null, the old dash");
  assert.equal(reported(s({ stale: true, asOf }), T0 + H, { stale: false }), null);
  const st = reported(s({ stale: true, asOf }), T0 + 47 * H, { stale: true });
  assert.equal(st.last7Cm, 22); assert.equal(st.stale, true); assert.equal(st.asOf, asOf);
  assert.deepEqual([st.lastBigDay, st.daysSinceBig, st.lastDay, st.through], [null, null, null, null], "a stale report carries no big-day figures");
  assert.equal(reported(s({ stale: true, asOf }), T0 + 49 * H, { stale: true }), null, "older than 48 h: missing, not shown");
  assert.equal(reported(s({ stale: true }), T0, { stale: true }), null, "stale without a date: treated as too old");
  assert.equal(reported(s({ stale: true, asOf: "junk" }), T0, { stale: true }), null);
  assert.equal(STALE_HIDE_MS, 48 * H);
  for (const bad of [undefined, null, {}, { reported: null }, { reported: { stale: true } }]) for (const o of [{}, { stale: true }]) assert.doesNotThrow(() => reported(bad, T0, o));
});

test("item 5: a previous report that says stale but has no asOf is dropped, never re-stamped with the file's generatedAt as if fresh", () => {
  const prevGeneratedAt = new Date(T0).toISOString();
  assert.equal(carryReported({ reported: { ...rep(9), stale: true } }, { prevGeneratedAt, nowMs: T0 + H }), null);
  const out = { alta: {} };
  const r = carryForwardReports(out, resorts, { generatedAt: prevGeneratedAt, resorts: { alta: { reported: { ...rep(9), stale: true } } } }, { nowMs: T0 + H });
  assert.deepEqual(r.carried, []); assert.deepEqual(r.dropped, ["alta"]); assert.equal(out.alta.reported, undefined);
  // a genuine previous fresh report (no stale flag, no asOf) still carries with the file's own time
  assert.equal(carryReported({ reported: rep(9) }, { prevGeneratedAt, nowMs: T0 + H }).asOf, prevGeneratedAt);
});

test("item 3: carried, dropped or missing reports ALL set the degraded output (any cause, not only timeouts); a clean run sets nothing", () => {
  const cases = [
    ["all pages refused (no timeout), previous values carried", () => { const out = { alta: {}, bird: {} }; return [out, carryForwardReports(out, resorts, run1(), { nowMs: T0 + 2 * H })]; }],
    ["too old: dropped", () => { const out = { alta: {}, bird: {} }; return [out, carryForwardReports(out, resorts, run1(), { nowMs: T0 + 80 * H })]; }],
    ["first run, nothing to carry: missing", () => { const out = { alta: {}, bird: {} }; return [out, carryForwardReports(out, resorts, null, { nowMs: T0 })]; }],
    ["one read, one missing", () => { const out = { alta: { reported: rep(5) }, bird: {} }; return [out, carryForwardReports(out, resorts, null, { nowMs: T0 })]; }],
  ];
  for (const [label, mk] of cases) {
    const [out, cf] = mk();
    const d = describeCarry(out, resorts, cf, { nowMs: T0 + 2 * H });
    assert.deepEqual(d.names, [CARRY_PHASE], label);
    assert.match(d.text, /not read fresh/, label);
  }
  const clean = { alta: { reported: rep(1) }, bird: { reported: rep(2) } };
  assert.deepEqual(describeCarry(clean, resorts, { carried: [], dropped: [] }, { nowMs: T0 }).names, []);
  // resorts without an OnTheSnow page, or not in the file, never count as missing
  assert.deepEqual(describeCarry({ nopage: {} }, resorts, { carried: [], dropped: [] }, { nowMs: T0 }).names, []);
});

test("item 3: the text is accurate: counts, oldest age, the 48 h / 72 h rules; it no longer says the app shows no data for them", () => {
  const out = { alta: {}, bird: {}, newbie: {} };
  const cf = carryForwardReports(out, resorts, run1(), { nowMs: T0 + 30 * H });
  const d = describeCarry(out, resorts, cf, { nowMs: T0 + 30 * H });
  assert.match(d.text, /2 carried forward from the previous run \(stale: a visitor sees a dash for these unless they turned on the older-reports setting, which shows them marked "older" for up to 48 h; oldest 30 h\) \(alta, bird\)/);
  assert.match(d.text, /0 dropped because older than 72 h/); assert.match(d.text, /1 with no previous report to carry \(newbie\)/);
  assert.equal(d.oldestMs, 30 * H);
  const wf = parse(readFileSync(new URL("../.github/workflows/season.yml", import.meta.url), "utf8")).jobs.season;
  const issue = wf.steps.find((x) => /Open an issue/.test(x.name));
  assert.doesNotMatch(issue.with.script, /The app shows no data for them \(never zero\)\. Avalanche/, "the old, wrong sentence is gone for resort reports");
  assert.match(issue.with.script, /previous values were carried forward \(stale, never zero\)\. A visitor sees a dash for them unless they turned on the older-reports setting \(the default is off\), which shows them marked "older" for up to 48 h/);
  assert.doesNotMatch(issue.with.script + d.text, /hidden (in the app )?after 48 h/, "the old wording (hidden after 48 h, true only with the switch on) is gone");
  assert.equal(issue.env.DETAIL, "${{ steps.build.outputs.degraded_detail }}");
});

test("item 3: writeDegraded writes the one-line detail beside the names (the issue quotes it); the issue text built from a real decision", async () => {
  const f = join(mkdtempSync(join(tmpdir(), "go-")), "out"); writeFileSync(f, "");
  const out = { alta: {} }; const cf = carryForwardReports(out, resorts, run1(), { nowMs: T0 + 2 * H });
  const d = describeCarry(out, resorts, cf, { nowMs: T0 + 2 * H });
  assert.equal(writeDegraded(d.names, f, undefined, d.text), true);
  const lines = readFileSync(f, "utf8").trim().split("\n");
  assert.equal(lines.length, 2); assert.equal(lines[0], "degraded=onthesnow-carried"); assert.match(lines[1], /^degraded_detail=OnTheSnow resort reports not read fresh/);
  const wf = parse(readFileSync(new URL("../.github/workflows/season.yml", import.meta.url), "utf8")).jobs.season;
  const issue = wf.steps.find((x) => /Open an issue/.test(x.name));
  let captured; const github = { rest: { issues: { listForRepo: async () => ({ data: [] }), create: async (x) => { captured = x; }, createComment: async () => {} } } };
  await new Function("github", "context", "process", `return (async () => { ${issue.with.script} })();`)(github, { serverUrl: "https://g", repo: { owner: "o", repo: "r" }, runId: 1, eventName: "push", sha: "abc" },
    { env: { DEGRADED: "onthesnow-carried", DETAIL: lines[1].slice("degraded_detail=".length), BUILD: "success", COMMIT: "success", REDEPLOY: "success" } });
  assert.match(captured.body, /onthesnow-carried/); assert.match(captured.body, /1 carried forward from the previous run \(stale: a visitor sees a dash for these unless they turned on the older-reports setting, which shows them marked "older" for up to 48 h; oldest 2 h\)/);
  assert.match(captured.body, /previous values were carried forward/); assert.deepEqual(captured.labels, ["season-failure"]);
});

test("item 3: a resort that was dropped (too old) is named once, not also as 'no report at all'", () => {
  const out = { alta: {}, bird: {}, newbie: {} };
  const cf = carryForwardReports(out, resorts, run1(), { nowMs: T0 + 80 * H });
  const d = describeCarry(out, resorts, cf, { nowMs: T0 + 80 * H });
  assert.deepEqual(cf.dropped.sort(), ["alta", "bird"]);
  assert.match(d.text, /2 dropped because older than 72 h \(a dash for everyone\) \(alta, bird\)/);
  assert.match(d.text, /1 with no previous report to carry \(newbie\)/, "only the resort that never had a value");
  assert.doesNotMatch(d.text, /with no (previous )?report[^;]*alta/, "alta is not counted a second time");
  assert.deepEqual(d.missing.sort(), ["alta", "bird", "newbie"], "the returned list is unchanged (every resort without a report)");
});
