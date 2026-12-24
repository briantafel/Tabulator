import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { RANGES } from "../src/lib/outlook.js";
import { NBM_LINE, FAR_LEADS, nbmLineResorts, dayLine, nbmDays, nbmDecision, vetoScope } from "../scripts/blend/nbm-line.js";
import { resortDays } from "../scripts/blend/lib.js";
import { parseFlags, resolveFlags } from "../src/lib/flags.js";

const root = new URL("..", import.meta.url).pathname;
const resortsJson = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8")).resorts.filter((r) => !r.archiveOnly);
const mid = JSON.parse(await readFile(`${root}src/data/sf-elevations.json`, "utf8"));
const IN_SCOPE = ["crystal", "heavenly", "homewood", "kirkwood", "mt-bachelor", "mt-baker", "mt-rose", "northstar", "palisades",
  "cypress", "sierra-at-tahoe", "stevens-pass", "sugar-bowl", "whistler", "mt-hood-meadows", "timberline", "mt-hood-skibowl"].sort();

test("scope: the Cascades, the Coast Mountains and Tahoe, from RANGES, nothing else", () => {
  assert.deepEqual(nbmLineResorts(), IN_SCOPE);
  for (const id of nbmLineResorts()) assert.ok(mid[id] > 0, `${id} has a mid height`);
  // Mammoth is "the Sierra" but not Tahoe; the BC Interior and the Wasatch are out.
  for (const out of ["mammoth", "alta", "vail", "revelstoke", "sun-peaks", "jackson-hole"]) assert.equal(nbmLineResorts().includes(out), false);
  assert.equal(RANGES.mammoth.sub, "the Eastern Sierra");
});

test("day line: precipitation-weighted mean of the blocks' (min+max)/2; plain mean when dry; needs two blocks with a level", () => {
  assert.equal(dayLine([[10, 800, 1000], [0, 1600, 1800], [10, 1000, 1200], [0, 0, 0]]), (10 * 900 + 10 * 1100 + 0 + 0) / 20);
  assert.equal(dayLine([[0, 800, 1000], [0.2, 1000, 1200], [0, 900, 900], [0, 1100, 1100]]), (900 + 1100 + 900 + 1100) / 4);   // 0.2 mm total: plain mean
  assert.equal(dayLine([[5, 1000, 1000], [5, null, null], [5, null, 1100], [5, NaN, NaN]]), null);   // one block with a level
  assert.equal(dayLine([[5, 1000, 1000], [5, 2000, 2000], [5, null, null], [5, null, null]]), 1500); // two is enough
});

const cyc = (iso, level, { precip = 2, blocks = 44, hole = null } = {}) =>
  Array.from({ length: blocks }, (_, k) => [new Date(Date.parse(iso) + 6 * 3600e3 * k).toISOString(), hole === k ? null : precip, level, level]);
const NOW = Date.parse("2026-12-07T16:08:00Z");

test("nbmDays: newest usable cycle wins per local day; 06z/18z cycles are ignored; stale cycles are refused", () => {
  const cycles = { "2026-12-07T12:00:00Z": cyc("2026-12-07T12:00:00Z", 1500), "2026-12-07T00:00:00Z": cyc("2026-12-07T00:00:00Z", 900),
    "2026-12-07T06:00:00Z": cyc("2026-12-07T06:00:00Z", 100), "2026-12-05T12:00:00Z": cyc("2026-12-05T12:00:00Z", 50) };
  const r = nbmDays(cycles, "America/Los_Angeles", NOW);
  assert.deepEqual(r.usedCycles, ["2026-12-07T12:00:00Z", "2026-12-07T00:00:00Z"]);
  assert.deepEqual(r.staleCycles, ["2026-12-05T12:00:00Z"]);
  assert.equal(r.days.get("2026-12-09").line, 1500);
  assert.equal(r.days.get("2026-12-09").cycle, "2026-12-07T12:00:00Z");
  // The 12z cycle's first block starts at 12z Dec 7 = 04:00 PST: that local day (Dec 7) is not complete in 12z, 00z gives it.
  assert.equal(r.days.get("2026-12-07").cycle, "2026-12-07T00:00:00Z");
  assert.equal(r.days.get("2026-12-07").line, 900);
});

test("nbmDays: a hole in a day's precipitation drops that cycle for that day (older cycle used), never zero", () => {
  const cycles = { "2026-12-07T12:00:00Z": cyc("2026-12-07T12:00:00Z", 1500, { hole: 10 }), "2026-12-07T00:00:00Z": cyc("2026-12-07T00:00:00Z", 900) };
  const r = nbmDays(cycles, "America/Los_Angeles", NOW);
  const fromOlder = [...r.days.entries()].filter(([d, v]) => d > "2026-12-07" && v.cycle === "2026-12-07T00:00:00Z");
  assert.equal(fromOlder.length, 1, "exactly the holed day comes from the older cycle");
  assert.equal(fromOlder[0][0], "2026-12-09");
  assert.equal(r.days.get("2026-12-08").cycle, "2026-12-07T12:00:00Z");
  const onlyHoled = nbmDays({ "2026-12-07T12:00:00Z": cyc("2026-12-07T12:00:00Z", 1500, { hole: 10 }) }, "America/Los_Angeles", NOW);
  const miss = [...onlyHoled.days.values()].filter((v) => v.missing);
  assert.ok(miss.length >= 1 && miss.every((v) => /four blocks/.test(v.missing)));
});

test("nbmDays: everything too old says so; an empty file says so", () => {
  const old = nbmDays({ "2026-12-05T12:00:00Z": cyc("2026-12-05T12:00:00Z", 900) }, "UTC", NOW);
  assert.equal(old.days.size, 0);
  assert.deepEqual(old.staleCycles, ["2026-12-05T12:00:00Z"]);
  assert.equal(nbmDays({}, "UTC", NOW).days.size, 0);
  assert.equal(nbmDays(undefined, "UTC", NOW).days.size, 0);
});

test("decision: veto only below the line, only on leads 1-3; missing is a loud fallback, never zero", () => {
  const info = { line: 1200, cycle: "2026-12-07T12:00:00Z" };
  assert.deepEqual(nbmDecision(info, 1000, 1), { src: "nbm", line: 1200, cycle: info.cycle, zero: true, reason: null });
  assert.equal(nbmDecision(info, 1200, 1).zero, false);               // at the line is snow
  assert.equal(nbmDecision(info, 1500, 2).zero, false);
  assert.equal(nbmDecision(info, 1000, 3).zero, true);
  for (const lead of [0, 4, 7]) {
    const d = nbmDecision(info, 1000, lead);
    assert.equal(d.zero, false);
    assert.equal(d.src, "2c");
    assert.equal(d.line, 1200);                                       // recorded so these leads can be scored later
  }
  for (const bad of [undefined, { missing: "newest cycle is older than 30 h" }]) {
    const d = nbmDecision(bad, 1000, 1);
    assert.equal(d.src, "2c-fallback");
    assert.equal(d.zero, false);
    assert.ok(d.reason);
  }
  assert.equal(nbmDecision(info, undefined, 1).src, "2c-fallback");
});

// ---- resortDays and the whole build, flag off / on / NBM missing
const time = Array.from({ length: 240 }, (_, i) => new Date(Date.parse("2026-12-06T01:00:00Z") + i * 3600e3).toISOString().slice(0, 16));
const mk = (p, t) => ({ precipitation: time.map((_, i) => (i % 5 === 0 ? p : 0.3)), temperature_2m: time.map(() => t) });
const params = { weights: { 1: { a: 1 } }, factors: {}, pooled_factors: {} };
const slr = { a: 11.558, b: -0.368, clamp: [5, 25] };

test("resortDays: no nbm = today's days exactly; with nbm the same days plus the shadow, snow only ever lower", () => {
  const args = { time, byModel: { a: mk(1.5, -3) }, tz: "America/Los_Angeles", region: "California", issueDate: "2026-12-07", params, slr, resortId: "palisades" };
  const base = resortDays(args);
  assert.ok(base.length >= 3);
  assert.ok(base.every((d) => !("snow2c" in d) && !("snowSrc" in d)), "no new keys when off");
  const days = new Map(base.map((d) => [d.date, { line: 2600, cycle: "2026-12-07T12:00:00Z" }]));
  const on = resortDays({ ...args, nbm: { midM: 2300, days, none: { missing: "x" } } });
  assert.equal(on.length, base.length);
  for (let i = 0; i < base.length; i++) {
    const { snow2c, nbmLine, snowSrc, ...rest } = on[i];
    delete rest.nbmCycle;
    assert.equal(snow2c, base[i].snow);                               // the shadow is today's number
    assert.equal(nbmLine, 2600);
    assert.equal(snowSrc, base[i].lead >= 1 && base[i].lead <= 3 ? "nbm" : "2c");
    if (snowSrc === "nbm") { assert.equal(rest.snow, 0); assert.ok(base[i].snow > 0); } else assert.deepEqual(rest, base[i]);
  }
});

test("the band follows the veto, so the chart's band and line agree", () => {
  const bands = { table: { all: { 0: { kind: "abs", p10: 1, p25: 2, p50: 3, p75: 4, p80: 5, p90: 6 } } }, groups: { all: [0, 99] }, edges_mm: [0] };
  const args = { time, byModel: { a: mk(1.5, -3) }, tz: "America/Los_Angeles", region: "California", issueDate: "2026-12-07", params, slr, resortId: "palisades", bands };
  const base = resortDays(args);
  const days = new Map(base.map((d) => [d.date, { line: 2600, cycle: "c" }]));
  const on = resortDays({ ...args, nbm: { midM: 2300, days, none: { missing: "x" } } });
  const d1 = on.find((d) => d.lead === 1);
  assert.ok(base.find((d) => d.lead === 1).band.p90 > 0);
  assert.deepEqual(Object.values(d1.band), [0, 0, 0, 0]);
});

const NEW_SWITCHES = ["forecast.snowLineFar", "forecast.snowLineWide", "forecast.warmCapFar"];
async function buildFixture(flagValue, { nbmFile = "ok", mutateNbm = null, switches = {}, snowLine, record, slrDoc, hours = time.length, temp } = {}) {
  const times = Array.from({ length: hours }, (_, i) => new Date(Date.parse("2026-12-06T01:00:00Z") + i * 3600e3).toISOString().slice(0, 16));
  const dir = await mkdtemp(`${tmpdir()}/nbmline-`);
  const out = `${dir}/out`, pub = `${dir}/public`;
  await mkdir(`${out}/raw/open-meteo-forecast`, { recursive: true });
  await mkdir(pub, { recursive: true });
  await cp(`${root}public/blend.json`, `${pub}/blend.json`);
  await cp(`${root}public/blend-factor-overrides.json`, `${pub}/blend-factor-overrides.json`);
  await cp(`${root}public/slr.json`, `${pub}/slr.json`);
  if (slrDoc) await writeFile(`${pub}/slr.json`, JSON.stringify(slrDoc));
  if (snowLine !== undefined) await writeFile(`${pub}/snow-line.json`, typeof snowLine === "string" ? snowLine : JSON.stringify(snowLine));
  if (record !== undefined) await writeFile(`${out}/nbm-snowlevel-record.json`, typeof record === "string" ? record : JSON.stringify(record));
  const flags = JSON.parse(await readFile(`${root}public/flags.json`, "utf8"));
  for (const k of NEW_SWITCHES) delete flags[k];              // never the live value
  delete flags["forecast.ensembleWarning"];                   // not this file's subject; absent = off (ensemble-warning.test.js)
  Object.assign(flags, switches);
  if (flagValue === undefined) delete flags["forecast.nbmSnowLine"]; else flags["forecast.nbmSnowLine"] = flagValue;
  await writeFile(`${pub}/flags.json`, JSON.stringify(flags));
  const fetchedAt = "2026-12-07T16:08:00.000Z";
  await writeFile(`${out}/manifest.json`, JSON.stringify({ fetchedAt }));
  let i = 0;
  for (const r of resortsJson) {
    i++;
    const t = temp ?? [-8, -2, 0.5, 1.5, 4][i % 5];   // a spread of day temperatures
    const series = {};
    for (const m of ["ecmwf_ifs025", "gfs_seamless", "gem_seamless"]) {
      series[`precipitation_${m}`] = times.map((_, h) => (h % 4 === 0 ? 2 + (i % 3) : 0.2));
      series[`temperature_2m_${m}`] = times.map(() => t);
    }
    await writeFile(`${out}/raw/open-meteo-forecast/${r.id}.json.gz`, gzipSync(JSON.stringify({ hourly: { time: times, ...series } })));
  }
  if (nbmFile === "ok") {
    const resorts = {};
    for (const id of nbmLineResorts()) {
      const level = id === "palisades" ? 3500 : 1000;   // palisades: line above its mid (rain at mid); the others: below it
      resorts[id] = { "2026-12-07T12:00:00Z": cyc("2026-12-07T12:00:00Z", level), "2026-12-07T00:00:00Z": cyc("2026-12-07T00:00:00Z", level) };
    }
    const doc = { version: "nbm-snowlevel-1", generatedAt: fetchedAt, source: "test", resorts };
    if (mutateNbm) mutateNbm(doc);
    await writeFile(`${out}/nbm-snowlevel.json`, JSON.stringify(doc));
  }
  // GITHUB_STEP_SUMMARY / GITHUB_OUTPUT point into this test's own dir, never at a CI job's real files
  const run = spawnSync("node", [`${root}scripts/blend/build.js`, out, pub], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: `${out}/gh_sum`, GITHUB_OUTPUT: `${out}/gh_out` } });
  assert.equal(run.status, 0, run.stderr);
  return { pub, doc: JSON.parse(await readFile(`${pub}/blend-forecast.json`, "utf8")), stderr: run.stderr, raw: await readFile(`${pub}/blend-forecast.json`, "utf8") };
}
const strip = (doc) => ({ ...doc, generatedAt: null });

test("flag off or missing: identical output to today for every resort (no new key anywhere); the NBM file is not even read", async () => {
  const off = await buildFixture("off");
  const gone = await buildFixture(undefined);
  const offNoFile = await buildFixture("off", { nbmFile: "none" });
  assert.deepEqual(strip(gone.doc), strip(off.doc));
  assert.deepEqual(strip(offNoFile.doc), strip(off.doc));           // the file's presence changes nothing
  assert.equal("nbmSnowLine" in off.doc, false);
  assert.ok(Object.keys(off.doc.resorts).length >= 0.9 * resortsJson.length);
  for (const r of Object.values(off.doc.resorts)) for (const d of r.days) {
    assert.deepEqual(Object.keys(d).filter((k) => !["date", "lead", "water", "snow", "t", "models", "band"].includes(k)), []);
  }
  assert.equal(off.stderr.includes("NBM"), false);
});

test("flag on: only the three ranges change; their shadow equals today's number; the file says what happened", async () => {
  const off = await buildFixture("off");
  const on = await buildFixture("on");
  const scope = new Set(nbmLineResorts());
  let changed = 0, vetoed = 0;
  for (const [id, r] of Object.entries(off.doc.resorts)) {
    if (!scope.has(id)) { assert.deepEqual(on.doc.resorts[id], r, `${id} is out of scope and must not change`); continue; }
    r.days.forEach((d, k) => {
      const n = on.doc.resorts[id].days[k];
      assert.equal(n.snow2c, d.snow, `${id} ${d.date} shadow is today's number`);
      assert.deepEqual({ date: n.date, lead: n.lead, water: n.water, t: n.t, models: n.models }, { date: d.date, lead: d.lead, water: d.water, t: d.t, models: d.models });
      assert.ok(n.snow <= d.snow);
      if (n.snow !== d.snow) { changed++; assert.equal(n.snowSrc, "nbm"); assert.ok(n.lead >= 1 && n.lead <= 3); }
      if (id === "palisades" && n.lead >= 1 && n.lead <= 3) { assert.equal(n.snow, 0); vetoed++; }
      if (id !== "palisades") assert.equal(n.snow, d.snow, "line below mid: nothing removed");
    });
  }
  assert.ok(changed > 0 && vetoed === 3);
  const m = on.doc.nbmSnowLine;
  assert.equal(m.fallback, 0);
  assert.equal(m.applied, 17 * 3);
  assert.equal(m.resorts, 17);
  assert.ok(m.vetoed >= 1 && m.vetoed <= changed);
  assert.deepEqual(m.cyclesUsed, ["2026-12-07T00:00:00Z", "2026-12-07T12:00:00Z"]);
  assert.equal(on.stderr.includes("FALLBACK"), false);
});

test("flag on, NBM file missing: every in-scope day falls back to 2 C, loudly (stderr, meta), and the numbers are today's", async () => {
  const off = await buildFixture("off");
  const on = await buildFixture("on", { nbmFile: "none" });
  for (const [id, r] of Object.entries(off.doc.resorts)) {
    r.days.forEach((d, k) => {
      const n = on.doc.resorts[id].days[k];
      assert.equal(n.snow, d.snow, `${id} ${d.date}: no NBM, so today's number`);
      if (n.snowSrc) assert.ok(n.snowSrc === "2c" || n.snowSrc === "2c-fallback");
    });
  }
  const m = on.doc.nbmSnowLine;
  assert.equal(m.applied, 0);
  assert.equal(m.fallback, 17 * 3);
  assert.match(Object.keys(m.fallbackReasons)[0], /not written or not readable/);
  assert.match(on.stderr, /NBM SNOW LINE FALLBACK: 51 of 51/);
  assert.match(on.stderr, /::warning title=blend: NBM snow line fell back/);
  assert.equal(on.doc.resorts.palisades.days.find((d) => d.lead === 1).snowSrc, "2c-fallback");
});

test("flag on, one resort's NBM cycles too old or one resort absent: only those days fall back, the rest use NBM", async () => {
  const on = await buildFixture("on", { mutateNbm: (doc) => {
    delete doc.resorts.whistler;
    doc.resorts.crystal = { "2026-12-05T12:00:00Z": cyc("2026-12-05T12:00:00Z", 1000) };   // 52 h old
  } });
  const src = (id) => on.doc.resorts[id].days.filter((d) => d.lead >= 1 && d.lead <= 3).map((d) => d.snowSrc);
  assert.deepEqual(src("whistler"), ["2c-fallback", "2c-fallback", "2c-fallback"]);
  assert.deepEqual(src("crystal"), ["2c-fallback", "2c-fallback", "2c-fallback"]);
  assert.deepEqual(src("mt-baker"), ["nbm", "nbm", "nbm"]);
  assert.equal(on.doc.nbmSnowLine.fallback, 6);
  assert.equal(on.doc.nbmSnowLine.applied, 45);
  assert.deepEqual(on.doc.nbmSnowLine.cyclesTooOld, ["2026-12-05T12:00:00Z"]);
  assert.match(on.stderr, /3 × this resort is not in the NBM file/);
  assert.match(on.stderr, /newest cycle 2026-12-05T12:00:00Z is older than 30 h/);
});

test("the switch is a file-only flag: on only when flags.json says on", () => {
  const f = (v) => resolveFlags(parseFlags(v === undefined ? {} : { "forecast.nbmSnowLine": v }))["forecast.nbmSnowLine"];
  assert.equal(f("on"), true);
  for (const v of ["off", "preview", "yes", 0, undefined, null]) assert.equal(f(v), false);
  assert.equal(NBM_LINE.version, "nbm-line-1");
});

// ---- rain vs. snow switches (2026-12-22, claude/spec-rain-snow-build-2026-12-22.md)
const bare = (doc) => { const d = strip(doc); delete d.nbmLineRecord; return d; };
const LONG = 288;                                   // leads 0-9 or more
const longNbm = (mutate) => (doc) => {
  for (const id of Object.keys(doc.resorts)) {
    const level = id === "palisades" ? 3500 : 1000;
    for (const c of Object.keys(doc.resorts[id])) doc.resorts[id][c] = cyc(c, level, { blocks: 56 });
  }
  mutate?.(doc);
};

test("new switches: file-only, off when missing or preview; the two veto switches are off without the master", () => {
  const f = (raw, k) => resolveFlags(parseFlags(raw))[k];
  for (const k of NEW_SWITCHES) {
    assert.equal(f({ "forecast.nbmSnowLine": "on" }, k), false, k);
    for (const v of ["off", "preview", "yes"]) assert.equal(f({ "forecast.nbmSnowLine": "on", [k]: v }, k), false, `${k} ${v}`);
    assert.equal(f({ "forecast.nbmSnowLine": "on", [k]: "on" }, k), true, k);
  }
  assert.equal(f({ "forecast.nbmSnowLine": "off", "forecast.snowLineFar": "on" }, "forecast.snowLineFar"), false);
  assert.equal(f({ "forecast.nbmSnowLine": "off", "forecast.snowLineWide": "on" }, "forecast.snowLineWide"), false);
  assert.equal(f({ "forecast.nbmSnowLine": "off", "forecast.warmCapFar": "on" }, "forecast.warmCapFar"), true);
});

test("switches off, missing or preview: the same file; no new day key and no new summary key", async () => {
  const off = await buildFixture("on", { switches: Object.fromEntries(NEW_SWITCHES.map((k) => [k, "off"])) });
  const preview = await buildFixture("on", { switches: Object.fromEntries(NEW_SWITCHES.map((k) => [k, "preview"])) });
  assert.deepEqual(bare(preview.doc), bare(off.doc));
  assert.deepEqual(bare((await buildFixture("on")).doc), bare(off.doc));          // missing
  assert.equal("warmCapFar" in off.doc, false);
  assert.equal("far" in off.doc.nbmSnowLine || "wide" in off.doc.nbmSnowLine, false);
  for (const r of Object.values(off.doc.resorts)) for (const d of r.days) assert.equal("capFar" in d || "snowNoCap" in d, false);
});

test("far veto: changes only leads 0, 4, 5, 6 at the 17, only downward; 7 and up never change", async () => {
  const opts = { hours: LONG, mutateNbm: longNbm(), temp: -8 };
  const off = await buildFixture("on", opts);
  const on = await buildFixture("on", { ...opts, switches: { "forecast.snowLineFar": "on" } });
  const scope = new Set(nbmLineResorts());
  const changed = new Set();
  let maxLead = 0;
  for (const [id, r] of Object.entries(off.doc.resorts)) r.days.forEach((d, k) => {
    const n = on.doc.resorts[id].days[k];
    maxLead = Math.max(maxLead, d.lead);
    if (!scope.has(id) || !FAR_LEADS.includes(d.lead)) return assert.deepEqual(n, d, `${id} lead ${d.lead}`);
    assert.ok(n.snow <= d.snow, `${id} lead ${d.lead}`);
    if (n.snow !== d.snow) changed.add(d.lead);
  });
  assert.ok(maxLead >= 9);
  assert.deepEqual([...changed].sort(), [0, 4, 5, 6]);        // palisades' line is above its mid
  assert.equal(on.doc.nbmSnowLine.far, true);
  assert.match(on.stderr, /17 resorts at leads 0,1,2,3,4,5,6/);
});

test("far veto: a missing line at lead 5 is a 2 C fallback with today's number", async () => {
  const on = await buildFixture("on", { hours: LONG, temp: -8, switches: { "forecast.snowLineFar": "on" },
    mutateNbm: longNbm((doc) => { for (const c of Object.keys(doc.resorts.palisades)) doc.resorts.palisades[c] = doc.resorts.palisades[c].filter((b) => Date.parse(b[0]) < Date.parse("2026-12-12T08:00:00Z")); }) });
  const d5 = on.doc.resorts.palisades.days.find((d) => d.lead === 5);
  assert.equal(d5.snowSrc, "2c-fallback");
  assert.equal(d5.snow, d5.snow2c);
  assert.ok(d5.snow > 0);
});

const entry = (over = {}) => ({ range: "the Northeast", sub: null, leads: [1], test: "C stage 2", run: "123", verdict: "PASS", date: "2027-01-01", approved: "someone, 2027-01-01", ...over });
const wideDoc = (...ranges) => ({ version: "snow-line-1", ranges });

test("wide: an empty, malformed or unapproved snow-line.json changes nothing and warns", async () => {
  const plain = vetoScope({});
  const bad = [null, wideDoc(), { ranges: [] }, wideDoc(entry({ approved: "" })), wideDoc(entry({ verdict: "UNRESOLVED" })),
    wideDoc(entry({ run: "abc" })), wideDoc(entry({ leads: [] })), wideDoc(entry({ leads: [7] })), wideDoc(entry({ leads: [1.5] })),
    wideDoc(entry({ range: "the Alps" })), wideDoc(entry({ range: null })), wideDoc(entry({ range: "the Cascades", verdict: "ACCEPT" })), wideDoc(entry({ range: null, sub: "Tahoe", verdict: "ACCEPT" })),
    wideDoc(entry({ leads: [1, 2] })), wideDoc(entry({ verdict: "ACCEPT AT LEAD 1 ONLY", leads: [1, 2] })), wideDoc(entry({ verdict: "ACCEPT", leads: [1, 4] })),
    wideDoc(entry({ verdict: "ACCEPTED" })), wideDoc(entry({ range: "the Wasatch" }))];
  for (const doc of bad) {
    const got = vetoScope({ wide: true, wideDoc: doc });
    assert.deepEqual(got.leads, plain.leads, JSON.stringify(doc));
    assert.equal(got.problems.length, 1, JSON.stringify(doc));
    assert.deepEqual(got.used, []);
  }
  const off = await buildFixture("on");
  for (const snowLine of ["{not json"]) {       // and through the whole build
    const on = await buildFixture("on", { switches: { "forecast.snowLineWide": "on" }, snowLine });
    assert.deepEqual(bare(on.doc), bare(off.doc), JSON.stringify(snowLine));
    assert.match(on.stderr, /::warning title=blend: snow-line.json::/);
  }
});

test("wide: only the listed resorts, only the listed leads", async () => {
  const ne = Object.keys(RANGES).filter((id) => RANGES[id].range === "the Northeast").sort();
  const scope = vetoScope({ wide: true, wideDoc: wideDoc(entry({ verdict: "ACCEPT AT LEAD 1 ONLY" })) });
  assert.deepEqual([...scope.leads.keys()].sort(), [...nbmLineResorts(), ...ne].sort());
  assert.deepEqual(scope.used, ["the Northeast"]);
  assert.deepEqual([...vetoScope({ wide: true, wideDoc: wideDoc(entry({ range: "the Wasatch", verdict: "ACCEPT", leads: [1, 2, 3] })) }).leads.get("alta")], [1, 2, 3]);
  const addNe = (doc) => { for (const id of ne) doc.resorts[id] = { "2026-12-07T12:00:00Z": cyc("2026-12-07T12:00:00Z", 3000) }; };
  const off = await buildFixture("on", { mutateNbm: addNe, temp: -8 });
  const on = await buildFixture("on", { mutateNbm: addNe, temp: -8, switches: { "forecast.snowLineWide": "on" }, snowLine: wideDoc(entry()) });
  let changed = 0;
  for (const [id, r] of Object.entries(off.doc.resorts)) r.days.forEach((d, k) => {
    const n = on.doc.resorts[id].days[k];
    if (!ne.includes(id)) return assert.deepEqual(n, d, id);
    if (d.lead !== 1) return assert.equal(n.snow, d.snow, `${id} lead ${d.lead}`);
    assert.equal(n.snowSrc, "nbm");
    if (n.snow !== d.snow) changed++;
  });
  assert.ok(changed > 0);
  assert.deepEqual(on.doc.nbmSnowLine.wide, ["the Northeast"]);
});

const recordDoc = () => ({ version: "nbm-snowlevel-1", resorts: Object.fromEntries(resortsJson.filter((r) => !nbmLineResorts().includes(r.id) && r.id !== "norquay")
  .map((r) => [r.id, { "2026-12-07T12:00:00Z": cyc("2026-12-07T12:00:00Z", 1234.4), "2026-12-07T00:00:00Z": cyc("2026-12-07T00:00:00Z", 900) }])) });

test("record-only line: equals nbmDays, says when a resort is not in the file, adds no key to any day", async () => {
  const doc = recordDoc();
  const got = await buildFixture("on", { record: doc });
  const none = await buildFixture("on");
  const rec = got.doc.nbmLineRecord;
  assert.equal(rec.version, "nbm-line-record-1");
  assert.equal(rec.use, "record only; changes no number");
  assert.deepEqual(rec.resorts.norquay, { missing: "this resort is not in the NBM file" });
  for (const id of nbmLineResorts()) assert.equal(id in rec.resorts, false);
  const tz = resortsJson.find((r) => r.id === "stowe").tz;
  const { days } = nbmDays(doc.resorts.stowe, tz, Date.parse("2026-12-07T16:08:00.000Z"));
  assert.deepEqual(rec.resorts.stowe.map((x) => x[0]), got.doc.resorts.stowe.days.map((d) => d.date));
  let lines = 0;
  for (const [date, line, c] of rec.resorts.stowe) {
    const want = days.get(date);
    if (want?.line == null) { assert.equal(line, null); assert.equal(typeof c, "string"); continue; }
    lines++;
    assert.equal(line, Math.round(want.line));
    assert.equal(rec.cycles[c], want.cycle);
  }
  assert.ok(lines >= 3);
  for (const [id, r] of Object.entries(got.doc.resorts)) if (!nbmLineResorts().includes(id)) for (const d of r.days) {
    assert.equal("snowSrc" in d || "nbmLine" in d || "snow2c" in d, false, id);
  }
  assert.deepEqual(bare(got.doc), bare(none.doc));
});

test("record-only line: a missing or broken record file is a warning and leaves every other byte the same", async () => {
  const good = await buildFixture("on", { record: recordDoc() });
  const rest = (b) => { const d = JSON.parse(b.raw); delete d.nbmLineRecord; d.generatedAt = null; return JSON.stringify(d); };
  for (const record of [undefined, "{broken", "{}"]) {
    const b = await buildFixture("on", record === undefined ? {} : { record });
    assert.ok(b.doc.nbmLineRecord.missing, String(record));
    assert.deepEqual(Object.keys(b.doc.nbmLineRecord), ["version", "missing"]);
    assert.match(b.stderr, /::warning title=blend: NBM line not recorded::/);
    assert.equal(rest(b), rest(good));
  }
  assert.equal("nbmLineRecord" in (await buildFixture("off", { record: recordDoc() })).doc, false);
});

test("nbm-ids: veto is nbmLineResorts() with the new switches off, record is every other app resort, nothing when the line is off", async () => {
  const run = async (flags, kind) => {
    const dir = await mkdtemp(`${tmpdir()}/nbmids-`);
    await writeFile(`${dir}/flags.json`, JSON.stringify(flags));
    const r = spawnSync("node", [`${root}scripts/blend/nbm-ids.js`, kind, dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const on = { "forecast.nbmSnowLine": "on" };
  assert.equal(await run(on, "veto"), nbmLineResorts().join(","));
  const rest = (await run(on, "record")).split(",");
  assert.deepEqual([...rest, ...nbmLineResorts()].sort(), resortsJson.map((r) => r.id).sort());
  for (const kind of ["veto", "record"]) assert.equal(await run({ "forecast.nbmSnowLine": "off", "forecast.snowLineFar": "on" }, kind), "");
});

test("warm cap switch in the whole build: says what changed; without slr.json's warm table it warns and stays off", async () => {
  const slrDoc = JSON.parse(await readFile(`${root}public/slr.json`, "utf8"));
  const withWarm = { ...slrDoc, warm: { t: [-1.5, -0.5, 0.5, 1.5], r: [11, 9, 5, 2], promote: { "1-3": true, "4-7": false } } };
  const sw = { switches: { "forecast.warmCapFar": "on" }, temp: 1 };
  const on = await buildFixture("off", { ...sw, slrDoc: withWarm });
  const changed = Object.values(on.doc.resorts).flatMap((r) => r.days).filter((d) => d.capFar && d.snow !== d.snowNoCap).length;
  assert.ok(changed > 0);
  assert.deepEqual(on.doc.warmCapFar, { on: true, leads: [4, 5, 6], changed });
  const noWarm = { ...slrDoc };
  delete noWarm.warm;
  const bad = await buildFixture("off", { ...sw, slrDoc: noWarm });
  const off = await buildFixture("off", { temp: 1, slrDoc: noWarm });
  assert.equal(bad.doc.warmCapFar.on, false);
  assert.match(bad.stderr, /::warning title=blend: warm cap leads 4-6 not applied::/);
  assert.deepEqual(bad.doc.resorts, off.doc.resorts);
});
