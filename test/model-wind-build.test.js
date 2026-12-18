import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";

/* scripts/blend/build.js with forecast.modelWind: windMax and windSrc per day from nbm-wind.json, absent (never zero) where no
   complete NBM cycle exists, and byte-identical output when the switch is off. */
const root = new URL("..", import.meta.url).pathname;
const resortsJson = JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8")).resorts.filter((r) => !r.archiveOnly);
const fetchedAt = "2026-12-18T13:00:00.000Z";
const time = Array.from({ length: 11 * 24 + 24 }, (_, h) => new Date(Date.parse("2026-12-17T00:00:00Z") + h * 3600e3).toISOString().slice(0, 16));

async function build(flag, wind) {
  const dir = await mkdtemp(`${tmpdir()}/modelwind-`);
  const out = `${dir}/out`, pub = `${dir}/public`;
  await mkdir(`${out}/raw/open-meteo-forecast`, { recursive: true });
  await mkdir(pub, { recursive: true });
  await cp(`${root}public/blend.json`, `${pub}/blend.json`);
  await cp(`${root}public/slr.json`, `${pub}/slr.json`);
  const flags = JSON.parse(await readFile(`${root}public/flags.json`, "utf8"));
  delete flags["forecast.nbmSnowLine"];
  if (flag === undefined) delete flags["forecast.modelWind"]; else flags["forecast.modelWind"] = flag;
  await writeFile(`${pub}/flags.json`, JSON.stringify(flags));
  await writeFile(`${out}/manifest.json`, JSON.stringify({ fetchedAt }));
  for (const r of resortsJson) {
    const series = {};
    for (const m of ["ecmwf_ifs025", "gfs_seamless", "gem_seamless"]) {
      series[`precipitation_${m}`] = time.map((_, h) => (h % 4 === 0 ? 2 : 0.2));
      series[`temperature_2m_${m}`] = time.map(() => -3);
    }
    await writeFile(`${out}/raw/open-meteo-forecast/${r.id}.json.gz`, gzipSync(JSON.stringify({ hourly: { time, ...series } })));
  }
  if (wind) await writeFile(`${out}/nbm-wind.json`, JSON.stringify(wind));
  const run = spawnSync("node", [`${root}scripts/blend/build.js`, out, pub], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return { doc: JSON.parse(await readFile(`${pub}/blend-forecast.json`, "utf8")), stderr: run.stderr };
}
const strip = (d) => ({ ...d, generatedAt: null });
const windFile = () => {
  const resorts = {};
  for (const r of resortsJson) {
    const blocks = [];
    for (let k = 0; k < 24; k++) blocks.push([new Date(Date.parse("2026-12-18T00:00:00Z") + k * 6 * 3600e3).toISOString().replace(".000Z", "Z"), 30 + (k % 4) * 10]);
    resorts[r.id] = { "2026-12-18T06:00:00Z": blocks };
  }
  return { version: "nbm-wind-1", generatedAt: fetchedAt, source: "test", newestCycle: "2026-12-18T06:00:00Z", resorts };
};

test("modelWind off or missing: the blend file has no wind key anywhere, and the wind file is not read", async () => {
  const off = await build("off", windFile());
  const gone = await build(undefined, windFile());
  const none = await build("off", null);
  assert.deepEqual(strip(gone.doc), strip(off.doc));
  assert.deepEqual(strip(none.doc), strip(off.doc));
  assert.equal("modelWind" in off.doc, false);
  for (const r of Object.values(off.doc.resorts)) for (const d of r.days) assert.equal("windMax" in d || "windSrc" in d, false);
  assert.equal(off.stderr.includes("model wind"), false);
});

test("modelWind on: days with a complete NBM cycle get windMax (km/h, rounded) and windSrc; the rest get none, not zero; meta says how many", async () => {
  const on = await build("on", windFile());
  const days = Object.values(on.doc.resorts).flatMap((r) => r.days);
  const withWind = days.filter((d) => "windMax" in d);
  assert.ok(withWind.length > 0, "some days have wind");
  assert.ok(withWind.length < days.length, "days beyond the file's 6 days have none");
  for (const d of withWind) { assert.equal(d.windSrc, "nbm-10m"); assert.ok(Number.isInteger(d.windMax) && d.windMax >= 30); }
  for (const d of days.filter((x) => !("windMax" in x))) assert.equal("windSrc" in d, false);
  assert.equal(on.doc.modelWind.version, "nbm-wind-1");
  assert.equal(on.doc.modelWind.resortDaysWithWind, withWind.length);
  assert.equal(on.doc.modelWind.resortDaysWithout, days.length - withWind.length);
  // the snow numbers are untouched by wind
  const off = await build("off", windFile());
  for (const [id, r] of Object.entries(off.doc.resorts)) assert.deepEqual(r.days.map((d) => d.snow), on.doc.resorts[id].days.map((d) => d.snow));
});

test("modelWind on but no wind file: the build still succeeds, no windMax, and it says so as a warning", async () => {
  const on = await build("on", null);
  const days = Object.values(on.doc.resorts).flatMap((r) => r.days);
  assert.equal(days.some((d) => "windMax" in d), false);
  assert.equal(on.doc.modelWind.resortDaysWithWind, 0);
  assert.match(on.stderr, /no model wind/);
});
