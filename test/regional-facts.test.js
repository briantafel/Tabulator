import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { regionalFacts } from "../scripts/maps/regional_facts.mjs";

const NOW = new Date("2026-12-01T12:00:00Z");
const dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
const regions = { wasatch: { title: "W", readoutKey: "the Wasatch", bbox: [-111.95, 40.5, -111.4, 40.8] } };

async function fixture({ blendDays = dates, sfSnow = [0, 0, 2], blendSnow = [10, 10, 10], editorialText, blendFetched = "2026-12-01T11:00:00.000Z", stamp } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "rm-"));
  const day = (d, snow) => ({ date: d, snow });
  const forecast = {
    generatedAt: "2026-12-01T06:00:00.000Z", dates: ["2026-11-30", ...dates],
    resorts: ["alta", "snowbird"].map((id) => ({ id, name: id === "alta" ? "Alta" : "Snowbird", elevation: { mid: 2900 },
      days: [day("2026-11-30", 0), ...dates.map((d, i) => day(d, sfSnow[i]))] })),   // yesterday still listed, like forecast.json at 06Z
  };
  const blend = { generatedAt: "2026-12-01T11:10:00.000Z", fetchedAt: blendFetched,
    resorts: Object.fromEntries(["alta", "snowbird"].map((id) => [id, { days: blendDays.map((d) => day(d, blendSnow[dates.indexOf(d)])) }])) };
  const editorial = { generatedAt: "2026-12-01T11:11:00.000Z", snowfall: "tabulator", blendGeneratedAt: stamp ?? blend.generatedAt, quiet: false,
    window: { from: dates[0], to: dates[2], days: 3 },
    regions: [{ key: "the Wasatch", text: editorialText ?? 'Alta is forecast for about 12". Snowbird follows.' }] };
  await writeFile(join(dir, "forecast.json"), JSON.stringify(forecast));
  await writeFile(join(dir, "blend-forecast.json"), JSON.stringify(blend));
  await writeFile(join(dir, "editorial-ours.json"), JSON.stringify(editorial));
  return dir + "/";
}
const run = (pub, extra = {}) => regionalFacts({ region: "wasatch", now: NOW, pub, regions, ...extra });

test("chips are the blend's totals, rounded as the read-out rounds, even while forecast.json still lists yesterday", async () => {
  const f = await run(await fixture());
  assert.deepEqual(f.resorts.map((r) => [r.id, r.totalCm, r.totalIn]), [["alta", 30, 12], ["snowbird", 30, 12]]);   // 30 cm = 11.8 in -> 12
  assert.deepEqual(f.dates, dates);
  assert.equal(f.paragraph.status, "match");
});

test("a stale blend fails (never an old number as today's)", async () => {
  await assert.rejects(run(await fixture({ blendFetched: "2026-11-29T00:00:00.000Z" })), /stale/);
});

test("a read-out written from another blend fails", async () => {
  await assert.rejects(run(await fixture({ stamp: "2026-12-01T05:00:00.000Z" })), /chips would not equal the paragraph/);
});

test("a resort the blend does not fully cover fails: Snow-Forecast numbers never reach the map", async () => {
  await assert.rejects(run(await fixture({ blendDays: dates.slice(0, 2) })), /no snow for 2026-12-03|Snow-Forecast/);
});

test("a paragraph quoting other numbers (Snow-Forecast's) fails, or is allowed and recorded as a MISMATCH", async () => {
  const pub = await fixture({ editorialText: 'Alta is forecast for about 2". Snowbird follows.' });
  await assert.rejects(run(pub), /differ from the blend totals/);
  const f = await run(pub, { allowMismatch: true });
  assert.equal(f.paragraph.status, "MISMATCH");
  assert.deepEqual(f.paragraph.check.map((c) => [c.name, c.quoted, c.chip]), [["Alta", 2, 12]]);
  assert.equal(f.resorts.find((r) => r.id === "alta").totalIn, 12, "the chip is still the blend's number");
});

test("eligibility is reported for today's read-out but nothing is applied", async () => {
  const f = await run(await fixture());
  assert.deepEqual(f.eligibilityToday.pick.keys, ["the Wasatch"]);
});
