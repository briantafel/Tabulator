/* public/blend-factor-overrides.json (2026-12-23): the named resorts get water factor 1.0; every other number is unchanged. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { blendDay, factorOneIds } from "../scripts/blend/lib.js";
import { MODELS } from "../scripts/archive/om-forecast.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const FILE = "blend-factor-overrides.json";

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
function build(list, { noFactors = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "factor-one-")), pub = join(dir, "pub"), rawDir = join(dir, "raw/open-meteo-forecast");
  mkdirSync(pub); mkdirSync(rawDir, { recursive: true });
  for (const f of ["blend.json", "slr.json", "flags.json"]) copyFileSync(join(ROOT, "public", f), join(pub, f));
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
