/* 2026-12-22 (Brian): the refit switch is split into leads 1-3 and leads 4-7, each with its own gate. Both ship off, and the
   number on the sheet must not move: the last tests run the real build with the real parameter files. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blendDay, chooseParams, REFIT_GROUPS } from "../scripts/blend/lib.js";
import { MODELS } from "../scripts/archive/om-forecast.js";
import { FLAGS } from "../src/lib/flags.js";

const ROOT = new URL("..", import.meta.url).pathname;
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), "utf8"));
const LEADS = [1, 2, 3, 4, 5, 6, 7];
const set = (version, w, f) => ({ version, weights: Object.fromEntries(LEADS.map((l) => [l, { a: w, b: 1 - w }])),
  factors: Object.fromEntries(LEADS.flatMap((l) => [[`a|${l}|Utah`, f], [`b|${l}|Utah`, f]])),
  pooled_factors: Object.fromEntries(LEADS.flatMap((l) => [[`a|${l}`, f], [`b|${l}`, f]])) });
const v1 = set("blend-v1", 0.5, 1);
const NOW = Date.parse("2026-12-23T12:00Z");
const refit = { ...set("blend-v1-refit", 0.7, 1.5), status: "ok", generatedAt: "2026-12-22T17:35Z", cutoff: "2026-12-20",
  groups: { "1-3": { status: "ok" }, "4-7": { status: "ok" } } };
const pick = (groupsOn, r = refit, refitOn = false) => chooseParams({ v1, refit: r, refitOn, groupsOn, now: NOW });
const water = (params, lead) => blendDay({ a: { water: 10, t: -5 }, b: { water: 10, t: -5 } }, { lead, region: "Utah", params }).water;
const source = (params) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((l) => (Math.abs(water(params, l) - 15) < 1e-9 ? "R" : "v")).join("");

test("each switch moves only its own leads; lead 0 follows 1-3 and leads 8-10 follow 4-7", () => {
  assert.equal(pick({}).params, v1);
  assert.equal(source(pick({ "1-3": true }).params), "RRRRvvvvvvv");
  assert.equal(source(pick({ "4-7": true }).params), "vvvvRRRRRRR");
  assert.equal(source(pick({ "1-3": true, "4-7": true }).params), "RRRRRRRRRRR");
  assert.deepEqual(pick({ "4-7": true }).refitLeads, ["4-7"]);
  assert.equal(pick({ "4-7": true }).used, "blend-v1+refit-4-7");
});

test("each group has its own gate: a held or reverted group keeps v1 and says why, the other is untouched", () => {
  const both = { "1-3": true, "4-7": true };
  for (const status of ["held", "reverted", "anything"]) {
    const r = pick(both, { ...refit, groups: { "1-3": { status: "ok" }, "4-7": { status, reason: "because" } } });
    assert.equal(source(r.params), "RRRRvvvvvvv");
    assert.match(r.note, new RegExp(`leads 4-7: its gate is "${status}" \\(because\\)`));
  }
  assert.equal(source(pick(both, { ...refit, groups: { "1-3": { status: "reverted" }, "4-7": { status: "ok" } } }).params), "vvvvRRRRRRR");
  const short = structuredClone(refit); delete short.weights[6];
  assert.match(pick(both, short).note, /leads 4-7: the refit has no weights for lead 6/);
  for (const [r, why] of [[null, "missing"], [{ ...refit, groups: undefined }, "gate is \"missing\""], [{ ...refit, generatedAt: "2026-12-01T00:00Z" }, "older than 10 days"]]) {
    assert.equal(pick(both, r).params, v1);
    assert.match(pick(both, r).note, new RegExp(why));
  }
});

test("the old all-leads switch still does exactly what it did, and overrides the two new ones", () => {
  const old = { ...refit, groups: undefined };
  assert.equal(pick({}, old, true).params, old);
  assert.equal(pick({ "4-7": true }, { ...refit, groups: { "4-7": { status: "held" } } }, true).used, "blend-v1-refit");
  assert.equal(pick({}, { ...old, status: "reverted" }, true).params, v1);
});

test("both switches are in the table and file-only, so no phone can choose them", () => {
  for (const { flag } of Object.values(REFIT_GROUPS)) assert.equal(FLAGS.find((f) => f.key === flag)?.kind, "file");
});

/* The real build, the real parameters, made-up model water. */
function build(flags, refitDoc = read("public/blend-refit.json")) {
  const dir = mkdtempSync(join(tmpdir(), "refit-split-")), pub = join(dir, "pub"), rawDir = join(dir, "raw/open-meteo-forecast");
  mkdirSync(pub); mkdirSync(rawDir, { recursive: true });
  for (const f of ["blend.json", "slr.json", "blend-factor-overrides.json"]) copyFileSync(join(ROOT, "public", f), join(pub, f));
  writeFileSync(join(pub, "blend-refit.json"), JSON.stringify(refitDoc));
  writeFileSync(join(pub, "flags.json"), JSON.stringify(flags));
  const fetchedAt = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate(), 18)).toISOString();
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ fetchedAt }));
  const t0 = Date.parse(fetchedAt) - 42 * 3600e3;
  const time = Array.from({ length: 24 * 14 }, (_, i) => new Date(t0 + i * 3600e3).toISOString().slice(0, 16));
  const hourly = { time };
  MODELS.forEach((m, k) => {
    hourly[`precipitation_${m}`] = time.map((_, i) => ((i * (k + 3)) % 7) / 5);
    hourly[`temperature_2m_${m}`] = time.map((_, i) => -9 + (i % 5) + k);
  });
  const gz = gzipSync(JSON.stringify({ hourly }));
  for (const r of read("src/data/resorts.json").resorts) writeFileSync(join(rawDir, `${r.id}.json.gz`), gz);
  const run = spawnSync(process.execPath, [join(ROOT, "scripts/blend/build.js"), dir, pub], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(readFileSync(join(pub, "blend-forecast.json"), "utf8"));
  delete doc.generatedAt; delete doc.fetchedAt;
  return { doc, log: run.stderr };
}
const without = (flags) => Object.fromEntries(Object.entries(flags).filter(([k]) => !k.startsWith("forecast.blendRefit")));

test("with both switches off the built forecast is identical to one built with no refit switches at all", () => {
  // Set to off here, not asserted on the live file: flipping a switch must never fail npm test and block a deploy.
  const flags = { ...read("public/flags.json"), "forecast.blendRefit": "off", ...Object.fromEntries(Object.values(REFIT_GROUPS).map((g) => [g.flag, "off"])) };
  const a = build(flags), b = build(without(flags));
  assert.equal(JSON.stringify(a.doc), JSON.stringify(b.doc));
  assert.equal(a.doc.version, "blend-v1");
  assert.equal(a.doc.refitCutoff, null);
  assert.ok(!("refitLeads" in a.doc));
  assert.ok(Object.keys(a.doc.resorts).length > 50);
});

test("the test above can fail: a switch turned on with its gate ok moves its own leads and no others", () => {
  const live = { ...read("public/blend-refit.json"), generatedAt: new Date().toISOString(), groups: { "1-3": { status: "ok" }, "4-7": { status: "held", reason: "faulty" } } };
  const off = without(read("public/flags.json"));
  const base = build(off, live).doc;
  const near = build({ ...off, "forecast.blendRefitNear": "on", "forecast.blendRefitFar": "on" }, live);
  assert.match(near.log, /::warning.*leads 4-7: its gate is "held"/);
  assert.deepEqual(near.doc.refitLeads, ["1-3"]);
  const moved = new Set();
  for (const [id, { days }] of Object.entries(near.doc.resorts)) days.forEach((d, i) => { if (d.water !== base.resorts[id].days[i].water) moved.add(d.lead); });
  assert.ok(moved.size && [...moved].every((l) => l <= 3), [...moved].join());
});
