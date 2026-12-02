#!/usr/bin/env node
/* Facts for a regional snowfall map: the numbers the Radar read-out quotes, taken from the same code the read-out uses.
 *
 *   node scripts/maps/regional_facts.mjs OUT.json [--region wasatch-cottonwoods] [--now ISO] [--allow-paragraph-mismatch] [--window-from-rows]
 *
 * One source of truth for the chips: public/forecast.json + public/blend-forecast.json through applySnowfall() and
 * snowRows() (src/lib), the exact path scripts/write-readout.js ("ours" variant) takes. Chip = Math.round(inches), as
 * readout.js `inch()`. Snow-Forecast numbers never reach the map: a resort whose blend does not cover every window day
 * would silently keep Snow-Forecast's number in applySnowfall, so each total is also summed straight from the blend
 * file and the two must agree to 0.01 cm, else this script fails.
 * Fails (exit 1, nothing written) when: the blend is older than ours.MAX_AGE_H, editorial-ours.json was written from a
 * different blend, the read-out is quiet or lacks the region, or any total disagrees.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { applySnowfall, blendFresh, MAX_AGE_H } from "../../src/lib/ours.js";
import { snowRows, unitsOf, RANGES } from "../../src/lib/outlook.js";
import { cmToIn } from "../../src/lib/units.js";
import { pickRegionalMaps } from "../../src/lib/regionalMaps.js";

const root = new URL("../../", import.meta.url).pathname;
const readJson = async (p) => JSON.parse(await readFile(p, "utf8"));
/** The blend stamp a read-out was written from (same rule as scripts/write-readout.js blendStamp). */
const blendStamp = (b) => b?.generatedAt ?? b?.fetchedAt ?? null;
const inch = (cm) => Math.round(cmToIn(cm));

export async function regionalFacts({ region, now = new Date(), pub = `${root}public/`, regions: cfgs, allowMismatch = false, windowFromRows = false } = {}) {
  const cfg = cfgs[region];
  if (!cfg) throw new Error(`unknown region "${region}"`);
  const [forecast, blend, editorial, resortsFile] = await Promise.all([
    readJson(`${pub}forecast.json`), readJson(`${pub}blend-forecast.json`), readJson(`${pub}editorial-ours.json`),
    readJson(`${root}src/data/resorts.json`),
  ]);
  if (!blendFresh(blend, now.getTime())) {
    throw new Error(`the blend is stale or missing (fetchedAt ${blend?.fetchedAt}, limit ${MAX_AGE_H} h): not drawing a map`);
  }
  if (editorial.snowfall !== "tabulator") throw new Error("editorial-ours.json is not the Tabulator read-out");
  if (editorial.blendGeneratedAt !== blendStamp(blend)) {
    throw new Error(`editorial-ours.json was written from blend ${editorial.blendGeneratedAt}, the blend file is ${blendStamp(blend)}: chips would not equal the paragraph`);
  }
  if (editorial.quiet) throw new Error("the read-out is quiet: no regions");
  const para = editorial.regions.find((g) => g.key === cfg.readoutKey);
  if (!para) throw new Error(`the read-out has no "${cfg.readoutKey}" paragraph`);

  /* The app drops past days BEFORE applySnowfall (src/App.jsx:188: it keeps a resort on Snow-Forecast unless the blend
     covers every day it lists). scripts/write-readout.js does not, so while forecast.json still lists yesterday (the
     blend starts today) every resort keeps Snow-Forecast's number in the "ours" read-out. The map follows the app: past
     days (the resort's own local date) are dropped first, so the chip is the blend's number, never Snow-Forecast's. */
  const tzOf = new Map(resortsFile.resorts.map((r) => [r.id, r.tz]));
  const localDay = (tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const pruned = { ...forecast, resorts: forecast.resorts.map((r) => ({ ...r, days: (r.days ?? []).filter((d) => d.date >= localDay(tzOf.get(r.id) ?? "UTC")) })) };
  const feed = applySnowfall(pruned, blend, now.getTime());
  if (feed.snowfall !== "tabulator") throw new Error("applySnowfall did not apply the blend");
  const rows = snowRows(feed.resorts, now);
  const units = unitsOf(rows);
  const bestBetKey = [...units.keys()][0];
  const point = new Map(resortsFile.resorts.map((r) => [r.id, r]));
  const dates = rows.find((r) => r.days.length)?.days.map((d) => d.date) ?? [];
  let window = editorial.window, windowNote = null;
  if (editorial.window.from !== dates[0] || editorial.window.to !== dates[dates.length - 1]) {
    if (windowFromRows) {
      // PILOT OPT-IN (--window-from-rows): the committed read-out is a day behind the sheet's rows (the date rolled over). The check stays
      // on for everything else; here the window is taken from the rows and said out loud, in the log and in the facts.
      window = { from: dates[0], to: dates[dates.length - 1] };
      windowNote = `WINDOW FROM ROWS (pilot opt-in): read-out ${editorial.window.from}..${editorial.window.to}, rows ${dates[0]}..${dates[dates.length - 1]}`;
      console.warn(`::warning::${windowNote}`);
    } else throw new Error(`window mismatch: read-out ${editorial.window.from}..${editorial.window.to}, rows ${dates[0]}..${dates[dates.length - 1]}`);
  }

  const mine = (units.get(cfg.readoutKey) ?? []).filter((r) => RANGES[r.id]);
  if (!mine.length) throw new Error(`no resorts for "${cfg.readoutKey}"`);
  const resorts = mine.map((r) => {
    const days = r.days.map((d) => d.date);
    if (days.join() !== dates.join()) throw new Error(`${r.id}: days ${days.join()} differ from the window ${dates.join()}`);
    const byDate = new Map((blend.resorts[r.id]?.days ?? []).map((d) => [d.date, d.snow]));
    const missing = days.filter((d) => typeof byDate.get(d) !== "number");
    if (missing.length) throw new Error(`${r.id}: the blend has no snow for ${missing.join(", ")} (Snow-Forecast numbers are not allowed on the map)`);
    const blendCm = days.reduce((s, d) => s + byDate.get(d), 0);
    if (Math.abs(blendCm - r.total) > 0.01) throw new Error(`${r.id}: read-out total ${r.total} cm != blend ${blendCm} cm`);
    const p = point.get(r.id);
    const [lat, lon] = p.nws ?? p.latlon ?? [];
    const elev = forecast.resorts.find((x) => x.id === r.id)?.elevation ?? {};
    return {
      id: r.id, name: r.name, tz: p.tz, lat, lon, midM: elev.mid ?? null,
      totalCm: Math.round(blendCm * 100) / 100, totalIn: inch(blendCm), totalInExact: Math.round(cmToIn(blendCm) * 100) / 100,
      dates: days,
    };
  });

  // The paragraph's own figures against the chips: "<Resort> is forecast for about N"" (template and API styles).
  const check = [];
  const allNames = Object.fromEntries(rows.filter((r) => RANGES[r.id]?.range === cfg.readoutKey || RANGES[r.id]?.sub === cfg.readoutKey).map((r) => [r.name, r]));
  for (const sentence of para.text.split(/(?<=[.!?])\s+/)) {
    const q = sentence.match(/(?:forecast for about|totals?) (\d+)(?:"| inch)/);
    if (!q) continue;
    for (const name of Object.keys(allNames)) {
      if (!new RegExp(`\\b${name}\\b`).test(sentence)) continue;
      const r = resorts.find((x) => x.name === name);
      check.push({ name, quoted: Number(q[1]), chip: r?.totalIn ?? null, ok: r ? r.totalIn === Number(q[1]) : null });
    }
  }
  const bad = check.filter((c) => c.ok === false);
  const paragraphStatus = !check.length ? "no resort figure found in the paragraph to compare" : bad.length ? "MISMATCH" : "match";
  if (bad.length && !allowMismatch) {
    throw new Error(`the read-out paragraph quotes figures that differ from the blend totals: ${JSON.stringify(bad)}. ` +
      "The committed editorial-ours.json was written without dropping past days first (see the comment above); pass --allow-paragraph-mismatch to draw the map from the blend anyway");
  }
  // Eligibility demo on today's read-out (the rule is not applied to the app).
  const roDemo = editorial.regions.map((g) => {
    const rs = units.get(g.key) ?? [];
    return { key: g.key, topIn: Math.max(0, ...rs.map((r) => inch(r.total))), bestBet: g.key === bestBetKey };
  });
  const mappable = new Set(Object.values(cfgs).map((c) => c.readoutKey));
  const pick = pickRegionalMaps(roDemo.map((g) => ({ ...g, mappable: mappable.has(g.key) })));

  return {
    region, title: cfg.title, readoutKey: cfg.readoutKey,
    generatedAt: now.toISOString(),
    issued: {
      forecastJson: forecast.generatedAt, blendFetchedAt: blend.fetchedAt, blendGeneratedAt: blend.generatedAt,
      readoutGeneratedAt: editorial.generatedAt, readoutBlendStamp: editorial.blendGeneratedAt, blendMaxAgeH: MAX_AGE_H,
    },
    window, windowNote, dates, bestBet: cfg.readoutKey === bestBetKey,
    topIn: Math.max(...resorts.map((r) => r.totalIn)),
    resorts, paragraph: { text: para.text, status: paragraphStatus, check, writtenAt: editorial.generatedAt },
    eligibilityToday: { readout: roDemo, pick, note: "pickRegionalMaps() on today's read-out; informational, not applied to the app" },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const out = args[0];
  const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  try {
    if (!out) throw new Error("usage: regional_facts.mjs OUT.json [--region ID] [--now ISO]");
    const regions = await readJson(`${root}scripts/maps/regional-regions.json`);
    const facts = await regionalFacts({ region: opt("--region", "wasatch"), now: new Date(opt("--now", new Date().toISOString())), regions, allowMismatch: args.includes("--allow-paragraph-mismatch"), windowFromRows: args.includes("--window-from-rows") });
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(facts, null, 1));
    console.log(`regional facts: ${facts.region} ${facts.window.from}..${facts.window.to}; ` +
      facts.resorts.map((r) => `${r.name} ${r.totalIn}"`).join(", ") + `; blend ${facts.issued.blendFetchedAt}`);
  } catch (e) {
    console.error(`::error::Regional map facts failed: ${e.message}`);
    process.exit(1);
  }
}
