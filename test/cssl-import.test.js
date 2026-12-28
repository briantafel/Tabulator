import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readHeader, readDate, fileToRows, fetchZenodo, mappingRows, run } from "../scripts/archive/cssl-import.js";

/* The column names here are INVENTED: the published header has not been seen. The parser is strict so that a different
 * one stops the import instead of being mis-read. */
const resorts = JSON.parse(readFileSync(new URL("../src/data/resorts.json", import.meta.url), "utf8")).resorts;
const csv = "Date,Air Temp Max (°C),Precip (mm),New Snow (cm),Snow Depth (cm),Snow Water Equivalent (cm),Note\n10/1/70,5,NA,T,0,1.2,x\n1/2/71,-3,20.5,25,100,30,y\n";
const meta = { fetchedAt: "2026-12-28T00:00:00.000Z", runId: "r" };

test("header: needs units and one column per variable", () => {
  assert.deepEqual(readHeader("Date,New Snow (cm),SWE (mm)").cols.map((c) => c.variable), ["date", "new_snow_24h", "swe"]);
  assert.throws(() => readHeader("Date,New Snow"), /no unit/);
  assert.throws(() => readHeader("Date,New Snow (cm),Snowfall (cm)"), /two columns/);
  assert.throws(() => readHeader("Day,New Snow (cm)"), /no date column/);
});

test("dates stay inside the water year", () => {
  assert.equal(readDate("10/1/70", 1971), "1970-10-01");
  assert.equal(readDate("2019-09-30", 2019), "2019-09-30");
  assert.throws(() => readDate("10/1/71", 1971), /water year/);
  assert.throws(() => readDate("2/30/71", 1971), /water year/);
  assert.throws(() => readDate("Oct 1", 1971), /unreadable/);
});

test("rows: metric, trace kept, NA is no row, unknown text throws", () => {
  const { rows, days, ignored } = fileToRows(csv, "Whole_WY_1971.csv", meta);
  assert.equal(days, 2);
  assert.deepEqual(ignored, ["Note"]);
  assert.equal(rows.find((r) => r.variable === "new_snow_24h").value_text, "T");
  assert.equal(rows.find((r) => r.variable === "swe").value, 12);
  assert.ok(rows.filter((r) => r.period_label === "24h-hour-unknown").every((r) => r.valid_start === null));
  assert.equal(rows.filter((r) => r.variable === "precip_24h").length, 1);
  assert.equal(rows.find((r) => r.variable === "new_snow_24h" && r.value === 25).valid_end, "1971-01-03T08:00:00.000Z");
  assert.throws(() => fileToRows("Date,New Snow (cm)\n10/1/70,lots\n", "WY1971.csv", meta), /not a number/);
});

test("mapping: the Donner resorts", () => {
  const ids = mappingRows(resorts, meta).map((r) => r.resort_id);
  assert.ok(ids.length > 0);
  assert.ok(!ids.includes("heavenly"));
});

test("zenodo: licence, file count and checksums are checked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cssl-"));
  const body = Buffer.from(csv);
  const rec = (licence, sum = `md5:${createHash("md5").update(body).digest("hex")}`, n = 49) => ({ metadata: { license: { id: licence } },
    files: Array.from({ length: n }, (_, i) => ({ key: `Whole_WY_${1971 + i}.csv`, checksum: sum, links: { self: "f" } })) });
  const fetchOf = (r) => async (u) => (u === "f" ? body : Buffer.from(JSON.stringify(r)));
  await fetchZenodo(dir, { fetchBytes: fetchOf(rec("cc-zero")), gapMs: 0 });
  await assert.rejects(fetchZenodo(dir, { fetchBytes: fetchOf(rec("cc-by-4.0")), gapMs: 0 }), /not CC0/);
  await assert.rejects(fetchZenodo(dir, { fetchBytes: fetchOf(rec("cc-zero", "md5:0")), gapMs: 0 }), /checksum/);
  await assert.rejects(fetchZenodo(dir, { fetchBytes: fetchOf(rec("cc-zero", "x", 3)), gapMs: 0 }), /49 expected/);
});

test("run: raw files go up first; one unreadable file means no rows and no marker; an imported dataset is skipped", async () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args].join(" ")); };
  const env = { R2_BUCKET: "b", R2_ACCOUNT_ID: "a" };
  const files = (second) => async (dir) => { writeFileSync(join(dir, "WY1971.csv"), csv); if (second) writeFileSync(join(dir, "WY1972.csv"), second); };
  const opts = { resorts, env, exec, log: () => {}, hasMarker: () => false };
  const out = () => mkdtempSync(join(tmpdir(), "cssl-"));
  await assert.rejects(run("zenodo", out(), { ...opts, fetchers: { zenodo: files("Day,x\n1,2\n") } }), /did not parse/);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /raw\/source=cssl\/dataset=zenodo/);
  calls.length = 0;
  await run("zenodo", out(), { ...opts, fetchers: { zenodo: files() } });
  assert.match(calls.at(-1), /cssl\/done\/zenodo\.json/);
  calls.length = 0;
  await run("zenodo", out(), { ...opts, dryRun: true, fetchers: { zenodo: files() } });
  assert.equal(calls.length, 0);
  assert.match((await run("zenodo", out(), { ...opts, hasMarker: () => true })).summary, /skipped/);
});
