/* public/blend-factor-overrides.json (2026-12-23): the named resorts get water factor 1.0; every other number is unchanged. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { blendDay, factorOneIds, factorOneLeadRules } from "../scripts/blend/lib.js";
import { MODELS } from "../scripts/archive/om-forecast.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const FILE = "blend-factor-overrides.json";
const NE_FLAG = "forecast.northeastFactorOne";

test("factorOne: 1.0 at every lead, over the region factor and the pooled one", () => {
  const v1 = read("public/blend.json");
  const perModel = Object.fromEntries(MODELS.map((m) => [m, { water: 10, t: -3 }]));
  for (let lead = 0; lead <= 10; lead++) {
    for (const region of ["Canada", "no-such-region"]) {
      assert.ok(Math.abs(blendDay(perModel, { lead, region, params: v1, factorOne: true }).water - 10) < 1e-9, `${region} ${lead}`);
    }
  }
  assert.notEqual(blendDay(perModel, { lead: 5, region: "Canada", params: v1 }).water, 10);
});

test("the list names Cypress and Whistler only, and a bad list throws", () => {
  const ids = read("src/data/resorts.json").resorts.map((r) => r.id);
  assert.deepEqual([...factorOneIds(read(`public/${FILE}`), ids)].sort(), ["cypress", "whistler"]);
  assert.throws(() => factorOneIds({}, ids), /not a list/);
  assert.throws(() => factorOneIds({ waterFactorOne: ["cypres"] }, ids), /unknown resort.*cypres/);
});

/** The real build on made-up model water. list: the override file's content; null = no file. */
function build(list, { noFactors = false, northeast = "off" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factor-one-")), pub = join(dir, "pub"), rawDir = join(dir, "raw/open-meteo-forecast");
  mkdirSync(pub); mkdirSync(rawDir, { recursive: true });
  for (const f of ["blend.json", "slr.json", "flags.json"]) copyFileSync(join(ROOT, "public", f), join(pub, f));
  writeFileSync(join(pub, "flags.json"), JSON.stringify({ ...read("public/flags.json"), [NE_FLAG]: northeast }));   // never the live value
  if (noFactors) writeFileSync(join(pub, "blend.json"), JSON.stringify({ ...read("public/blend.json"), factors: {}, pooled_factors: {} }));
  if (list !== null) writeFileSync(join(pub, FILE), JSON.stringify(list));
  const fetchedAt = "2026-12-23T18:00:00.000Z";
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ fetchedAt }));
  const time = Array.from({ length: 24 * 12 }, (_, i) => new Date(Date.parse("2026-12-22T00:00:00Z") + i * 3600e3).toISOString().slice(0, 16));
  const hourly = { time };
  MODELS.forEach((m, k) => {
    hourly[`precipitation_${m}`] = time.map((_, i) => ((i * (k + 3)) % 7) / 5);
    hourly[`temperature_2m_${m}`] = time.map((_, i) => -9 + (i % 5) + k);
  });
  const gz = gzipSync(JSON.stringify({ hourly }));
  for (const r of read("src/data/resorts.json").resorts) writeFileSync(join(rawDir, `${r.id}.json.gz`), gz);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/blend/build.js"), dir, pub], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  const out = join(pub, "blend-forecast.json");
  return { status: run.status, log: run.stderr, doc: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null };
}

test("whole build: only the listed resorts change, they are marked, and their water is the unfactored blend", () => {
  const before = build({ waterFactorOne: [] }), after = build(read(`public/${FILE}`));
  assert.equal(before.status, 0, before.log);
  assert.equal(after.status, 0, after.log);
  assert.deepEqual(Object.keys(after.doc.resorts), Object.keys(before.doc.resorts));
  for (const [id, r] of Object.entries(after.doc.resorts)) {
    if (id === "cypress" || id === "whistler") continue;
    assert.equal(JSON.stringify(r), JSON.stringify(before.doc.resorts[id]), id);
  }
  // The listed resorts come out exactly as from parameters that hold no factor at all.
  const bare = build({ waterFactorOne: [] }, { noFactors: true });
  for (const id of ["cypress", "whistler"]) {
    assert.equal(after.doc.resorts[id].waterFactor, 1, id);
    assert.ok(!("waterFactor" in before.doc.resorts[id]));
    assert.notDeepEqual(after.doc.resorts[id].days, before.doc.resorts[id].days);
    assert.deepEqual(after.doc.resorts[id].days, bare.doc.resorts[id].days);
  }
});

test("whole build: a missing or bad list writes nothing and says which file", () => {
  for (const list of [null, {}, { waterFactorOne: ["nope"] }]) {
    const b = build(list);
    assert.equal(b.status, 1, b.log);
    assert.equal(b.doc, null);
    assert.match(b.log, /blend-factor-overrides\.json.*nothing built/);
  }
});

/* leadRules (2026-12-23): Vermont and New York, fitted leads 4-7 only, behind forecast.northeastFactorOne. */
const NORTHEAST = read("src/data/resorts.json").resorts.filter((r) => ["Vermont", "New York"].includes(r.region)).map((r) => r.id).sort();

test("factorOneLeads: 1.0 at fitted leads 4-7 (8-10 borrow lead 7), today's factor at leads 0-3", () => {
  const v1 = read("public/blend.json");
  const perModel = Object.fromEntries(MODELS.map((m, i) => [m, { water: 10 + i, t: -3 }]));
  const o = { region: "Vermont", params: v1 };
  for (let lead = 0; lead <= 10; lead++) {
    const got = blendDay(perModel, { ...o, lead, factorOneLeads: new Set([4, 5, 6, 7]) });
    assert.deepEqual(got, blendDay(perModel, { ...o, lead, factorOne: lead >= 4 }), `lead ${lead}`);
  }
});

test("the lead rule covers exactly the Vermont and New York resorts, and a bad rule throws even when its switch is off", () => {
  const doc = read(`public/${FILE}`), ids = read("src/data/resorts.json").resorts.map((r) => r.id);
  const on = (v) => (flag) => (flag === NE_FLAG ? v : undefined);
  const rules = factorOneLeadRules(doc, ids, on(true));
  assert.deepEqual([...rules.keys()].sort(), NORTHEAST);
  for (const l of rules.values()) assert.deepEqual([...l], [4, 5, 6, 7]);
  assert.equal(factorOneLeadRules(doc, ids, on(false)).size, 0);
  assert.equal(factorOneLeadRules({ waterFactorOne: [] }, ids, on(true)).size, 0);
  const ok = { flag: NE_FLAG, leads: [4], resorts: ["stowe"] };
  const bad = (r, first = []) => () => factorOneLeadRules({ waterFactorOne: first, leadRules: [r].flat() }, ids, on(false));
  assert.throws(bad({ ...ok, resorts: ["stow"] }), /unknown resort stow/);
  assert.throws(bad({ ...ok, leads: [0, 4] }), /leads must be/);
  assert.throws(bad({ ...ok, flag: "forecast.typo" }), /not a known switch/);
  assert.throws(bad(ok, ["stowe"]), /already has/);
  assert.throws(bad([ok, ok]), /already has/);
});

test("whole build: the Northeast switch changes only those resorts, only from lead 4, and off is today's file", () => {
  const doc = read(`public/${FILE}`);
  const bare = build(doc, { noFactors: true }), off = build(doc), on = build(doc, { northeast: "on" });
  for (const b of [bare, off, on]) assert.equal(b.status, 0, b.log);
  assert.deepEqual(off.doc.resorts, build({ waterFactorOne: doc.waterFactorOne }).doc.resorts);
  for (const [id, r] of Object.entries(on.doc.resorts)) {
    if (!NORTHEAST.includes(id)) { assert.deepEqual(r, off.doc.resorts[id], id); continue; }
    assert.deepEqual(r.waterFactorOneLeads, [4, 5, 6, 7]);
    assert.ok(r.days.some((d) => d.lead >= 4) && r.days.some((d) => d.lead <= 3));
    r.days.forEach((d, i) => {
      const from = (d.lead >= 4 ? bare : off).doc.resorts[id].days[i];
      assert.deepEqual(d, from, `${id} lead ${d.lead}`);
      if (d.lead >= 4 && d.lead <= 7) assert.notDeepEqual(d, off.doc.resorts[id].days[i]);
    });
  }
  const none = build({ waterFactorOne: [] }, { northeast: "on" });
  assert.equal(none.status, 1);
  assert.match(none.log, /northeastFactorOne is on but leadRules has no rule/);
});
