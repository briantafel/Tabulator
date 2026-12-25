/* 2026-12-23 13:43Z: the radar read-out said rain at Cypress on a day our numbers had 34" there, and "mostly light" for
 * Whistler's 13" days. The texts below are the published ones; the numbers are that build's, in cm. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readoutFacts, templateReadout, validateReadout, readoutClashes, overviewClashes, carryForward, regionBasis } from "../src/lib/readout.js";
import { run } from "../scripts/write-readout.js";

const NOW = new Date("2026-12-23T13:43:47Z");
const KEY = "the Coast Mountains";
const day = (date, snow, extra = {}) => ({ date, snow, ...extra });
const line = (m) => ({ snowSrc: "nbm", nbmLine: m, ourT: -1.5 });
const RESORTS = [
  { id: "cypress", name: "Cypress Mountain", state: "British Columbia", elevation: { top: 1439, mid: 1132, bot: 826 }, days: [
    day("2026-12-23", 85.6, { snowSrc: "2c", nbmLine: 912, ourT: -2.3, ourWater: 69.2 }),
    day("2026-12-24", 62.1, { ...line(1071), ourWater: 53.4 }), day("2026-12-25", 33.9, { ...line(798), ourWater: 27.5 })] },
  { id: "whistler", name: "Whistler", state: "British Columbia", elevation: { top: 2284, mid: 1480, bot: 675 }, days: [
    day("2026-12-23", 33, { ourWater: 25 }), day("2026-12-24", 33, { ...line(780), ourWater: 25 }), day("2026-12-25", 25, { ...line(560), ourWater: 19 })] },
];
const period = (name, date, short, detail) => ({ name, shortForecast: short, detailedForecast: detail, temperature: 37, startTime: `${date}T06:00:00-08:00` });
const WX = {
  cypress: { source: "eccc", near: "West Vancouver (Environment Canada)", alerts: [], periods: [
    period("Wednesday", "2026-12-23", "Chance of rain showers or flurries", "Cloudy with 60 percent chance of rain showers or flurries. Rain beginning in the afternoon. Wind northeast 20 km/h."),
    period("Wednesday Night", "2026-12-23", "Rain at times heavy", "Rain at times heavy. Wet snow over higher terrain overnight. Rainfall amount 30 to 40 mm. Snowfall amount 5 cm over higher terrain. Wind east 30 km/h.")] },
  whistler: { source: "eccc", near: "Whistler (Environment Canada)", alerts: [], periods: [
    period("Wednesday", "2026-12-23", "Periods of snow", "Periods of snow. Amount 5 cm. Wind north 20 km/h.")] },
};
const facts = () => readoutFacts({ resorts: RESORTS, weather: WX, now: NOW, generatedAt: "g" });
const coast = () => facts().regions.find((g) => g.key === KEY);
const BAD_OURS = "Warm, wet air off the Pacific brings rain on Wednesday and Thursday, with wet snow only on the highest slopes overnight. Cypress is the wettest, with its strongest day on Wednesday. Whistler gets snow, the drier of the two, and the snow stays mostly light through the holiday.";
const BAD_SF = "Forecasts for the Coast Mountains are mostly rain at lower and mid elevations, with snow only at the top. Cypress Mountain leads with 28\" for the week, and Whistler sees periods of snow Wednesday.";

test("the sheet says what our numbers say at each tier, and labels the town forecast", () => {
  const [cy] = coast().resorts;
  assert.deepEqual(cy.elevationFt, { base: 2700, mid: 3700, top: 4700 });
  // Wednesday's line was not used by the blend ("2c"): no line, and nothing claimed for the base.
  assert.deepEqual(cy.days[0], { date: "2026-12-23", dow: "Wednesday", in: 34, heaviness: "Heavy snow", tiers: { mid: "snow", top: "snow" } });
  assert.deepEqual(cy.days[1].tiers, { base: "rain", mid: "snow", top: "snow" });
  assert.equal(cy.days[1].snowLineFt, 3500);
  assert.equal(cy.nws, undefined);
  assert.equal(cy.townForecast.town, "West Vancouver");
  assert.doesNotMatch(JSON.stringify(cy.townForecast.periods), /rain|shower|higher terrain/i);
});

test("a day our numbers cannot place gets no tiers, and missing is never rain or zero", () => {
  const f = readoutFacts({ resorts: [{ ...RESORTS[0], days: [day("2026-12-23", 85.6), { date: "2026-12-24", snow: null }] }], now: NOW });
  assert.deepEqual(f.regions[0].resorts[0].days.map((d) => [d.date, d.tiers]), [["2026-12-23", { mid: "snow", top: "snow" }]]);
});

test("the published 13:43Z texts fail", () => {
  const g = coast();
  const ours = readoutClashes(BAD_OURS, g).join(" | ");
  assert.match(ours, /says rain .*34" at Cypress Mountain Wednesday/);
  assert.match(ours, /says snow only up high/);
  assert.match(ours, /says light snow .*at Whistler/);
  const sf = readoutClashes(BAD_SF, g).join(" | ");
  assert.match(sf, /says rain/);
  assert.match(sf, /says snow only up high/);
  assert.match(validateReadout({ regions: [{ key: KEY, text: BAD_OURS }] }, facts()).join(), /contradicts our numbers/);
});

test("region names, resort names and shared town names excuse nothing", () => {
  for (const t of [
    "Rain falls across the Coast Mountains on Wednesday.",
    "Steady rain soaks the Coast Mountains Wednesday and Thursday, including Cypress.",
    "Rain in Whistler on Wednesday.",
    "Rain dominates the coast through Saturday, with Cypress Mountain seeing rain most days.",
    "Rain at Cypress Wednesday, not just in town.",
  ]) assert.match(readoutClashes(t, coast()).join(), /says rain/, t);
});

test("the overview is checked too", () => {
  const { regions } = facts();
  const bad = "Rain soaks every mountain from Cypress to Whistler... only flurries on the summits.";
  assert.match(overviewClashes(bad, regions).join(), /says rain/);
  assert.match(overviewClashes("Rain soaks every mountain Wednesday.", regions).join(), /says rain/);
  assert.match(overviewClashes("Snow stays light in the Coast Mountains.", regions).join(), /says light/);
  assert.deepEqual(overviewClashes("A run of Pacific systems keeps the West busy, with rain on the Sierra foothills and heavy snow in the Coast Mountains.", regions), []);
  const f = { ...facts(), ahead: [{ source: "WPC", excerpt: "x" }] };
  assert.match(validateReadout({ regions: templateReadout(f).regions, overview: bad }, f).join(), /overview: contradicts our numbers/);
});

test("honest wording passes", () => {
  const g = coast();
  for (const t of [
    "Heavy snow at Cypress Wednesday and Thursday. Expect rain in West Vancouver, and rain at the base Thursday.",
    "A storm brings rain to the Valley and snow to the mountains Wednesday.",
    "Heavy rain Thursday, then the change to snow comes Thursday night.",
    "Light winds Wednesday. Snow falls heaviest on the highest slopes.",
    "Mt. Baker is not here. Heavy snow showers Friday.",
    "Heavy snow Wednesday, light snow Saturday.",
    "Snow, not rain, at Cypress.",
    "Winds turn light Wednesday.",
    "Heavy snow at Cypress Wednesday, rain in West Vancouver.",
  ]) assert.deepEqual(readoutClashes(t, g), [], t);
});

test("the template passes its own check, and names our heavy days", () => {
  const t = templateReadout(facts());
  assert.match(t.regions[0].text, /Heavy snow at Cypress Mountain Wednesday, Thursday and Friday\./);
  assert.deepEqual(validateReadout(t, facts()), []);
});

test("earlier text is carried only without its clashing sentences, and is not complete", () => {
  const f = facts();
  const prev = { writer: "claude", writtenAt: NOW.toISOString(), regions: [{ key: KEY, text: BAD_OURS, basis: regionBasis(f.regions[0]) }] };
  const c = carryForward(prev, f, NOW);
  assert.deepEqual(readoutClashes(c.regions[0].text, coast()), []);
  assert.ok(c.regions[0].text.length < BAD_OURS.length);
  assert.equal(c.complete, false);
});

{
  const variant = "sf";
  test(`${variant}: a clashing draft is retried once, then ships without the clashing sentences, with the clash named`, async () => {
    const root = (await mkdtemp(`${tmpdir()}/readout-clash-`)) + "/";
    await mkdir(`${root}public`);
    await writeFile(`${root}public/forecast.json`, JSON.stringify({ generatedAt: "g", resorts: RESORTS }));
    await writeFile(`${root}public/weather.json`, JSON.stringify({ resorts: WX }));
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return { ok: true, json: async () => ({ content: [{ type: "text", text: JSON.stringify({ overview: null, regions: [{ key: KEY, text: BAD_OURS }], ahead: null }) }] }) };
    };
    const { editorial, status } = await run({ root, env: { ANTHROPIC_API_KEY: "k" }, now: NOW, fetchImpl, gather: async () => [], log: () => {}, variant });
    assert.equal(calls, 2);
    assert.equal(editorial.writer, "claude");
    assert.deepEqual(readoutClashes(editorial.regions[0].text, coast()), []);
    assert.ok(status.warnings.some((w) => /contradicted our numbers.*attempt 1, the Coast Mountains: says rain/.test(w)), status.warnings.join("\n"));
    assert.doesNotMatch(await readFile(`${root}public/editorial.json`, "utf8"), /highest slopes/);
  });
}
