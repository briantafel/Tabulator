import { test } from "node:test";
import assert from "node:assert/strict";
import { inGeometry, zoneFor, parseAvorgProduct, parseAvcanProduct, maxBand, withHistory } from "../scripts/season/avalanche.js";

const square = { type: "Polygon", coordinates: [[[-112, 40], [-111, 40], [-111, 41], [-112, 41], [-112, 40]]] };

test("point in polygon", () => {
  assert.equal(inGeometry([-111.6, 40.6], square), true);
  assert.equal(inGeometry([-110.6, 40.6], square), false);
  assert.equal(inGeometry([-111.6, 40.6], { type: "MultiPolygon", coordinates: [square.coordinates] }), true);
});

test("a resort finds its avalanche.org zone; no rating is null, not low", () => {
  const layer = { features: [{ id: 1738, geometry: square, properties: { name: "Salt Lake", center_id: "UAC", center: "Utah Avalanche Center", danger_level: -1, off_season: false, link: "u" } }] };
  const z = zoneFor([40.6, -111.6], layer);
  assert.deepEqual([z.zoneId, z.centerId, z.mapLevel], [1738, "UAC", null]);
  assert.equal(zoneFor([30, -100], layer), null);
});

test("avalanche.org product: bands, problems by rank, persistent flag", () => {
  const p = parseAvorgProduct({
    published_time: "2026-12-01T13:00:00Z",
    danger: [{ valid_day: "tomorrow", upper: 4, middle: 3, lower: 2 }, { valid_day: "current", upper: 3, middle: 2, lower: 1 }],
    forecast_avalanche_problems: [{ name: "Wind Slab", rank: 2 }, { name: "Persistent Slab", rank: 1 }],
  });
  assert.deepEqual(p.bands, { upper: 3, middle: 2, lower: 1 });
  assert.deepEqual(p.problems, ["Persistent Slab", "Wind Slab"]);
  assert.equal(p.persistent, true);
  assert.equal(parseAvorgProduct({ danger: [], forecast_avalanche_problems: [] }).bands, null);
});

test("Avalanche Canada product", () => {
  const p = parseAvcanProduct({ area: { name: "Glacier" }, report: { dateIssued: "x", dangerRatings: [{ ratings: { alp: { rating: { value: "considerable" } }, tln: { rating: { value: "moderate" } }, btl: { rating: { value: "norating" } } } }], problems: [{ type: { display: "Deep Persistent Slabs" } }] } });
  assert.deepEqual(p.bands, { upper: 3, middle: 2, lower: null });
  assert.equal(maxBand(p.bands), 3);
  assert.equal(p.persistent, true);
});

test("history keeps 14 days, one per day", () => {
  let h = null;
  for (let i = 1; i <= 16; i++) h = withHistory({ history: h }, `2026-12-${String(i).padStart(2, "0")}`, i % 5);
  assert.equal(h.length, 14);
  assert.equal(withHistory({ history: h }, "2026-12-16", 3).length, 14, "same day replaces");
});

test("UAC danger rose → elevation bands; pockets of X count as X (2026-11-18)", async () => {
  const { parseUacForecast, uacSlug } = await import("../scripts/season/avalanche.js");
  // high ring: Considerable on N–E (6), pockets of considerable elsewhere (5)
  // mid ring: Moderate (4); low ring: pockets of moderate (3) and low (2)
  const rose = [6, 6, 6, 5, 5, 5, 5, 6, 4, 4, 4, 4, 4, 4, 4, 4, 3, 2, 2, 2, 2, 2, 2, 3];
  const json = { advisories: [{ advisory: { date_issued: "Wednesday, November 18, 2026 - 5:41am", overall_danger_rose: rose.join(",") } }] };
  assert.deepEqual(parseUacForecast(json).bands, { upper: 3, middle: 2, lower: 2 });
  assert.equal(parseUacForecast({ advisories: [{ advisory: { overall_danger_rose: "0,0" } }] }), null);
  assert.equal(parseUacForecast({ advisories: [{ advisory: { overall_danger_rose: Array(24).fill(0).join(",") } }] }), null);
  assert.equal(uacSlug("https://utahavalanchecenter.org/forecast/salt-lake"), "salt-lake");
  assert.equal(uacSlug("https://www.sierraavalanchecenter.org/forecasts/x"), null);
});

test("a point in no zone reports the nearest outline for the log, and gets no zone from it", async () => {
  const { nearestZone } = await import("../scripts/season/avalanche.js");
  const layer = { features: [{ id: 1, geometry: square, properties: { name: "Near", center_id: "A" } }] };
  const n = nearestZone([40.5, -110.9], layer);
  assert.equal(n.zone, "Near");
  assert.ok(Math.abs(n.km - 8.46) < 0.1, `${n.km} km`);
  assert.equal(zoneFor([40.5, -110.9], layer), null);
  assert.equal(nearestZone([0, 0], { features: [] }), null);
});

test("the expected no-zone list names real resorts", async () => {
  const { readFile } = await import("node:fs/promises");
  const read = async (p) => JSON.parse(await readFile(new URL(`../${p}`, import.meta.url), "utf8"));
  const ids = new Set((await read("src/data/resorts.json")).resorts.map((r) => r.id));
  for (const id of (await read("src/data/avalanche-no-zone.json")).ids) assert.ok(ids.has(id), `${id} is not a resort`);
});

/* The collector itself, with a fake network and a previous file on disk. */
async function collect(layerReply, previous) {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { collectAvalanche } = await import("../scripts/season/build.js");
  const dir = mkdtempSync(`${tmpdir()}/av-`);
  writeFileSync(`${dir}/season.json`, JSON.stringify(previous));
  const bud = {
    expired: () => false, timedOut: false, totalMs: 1000, sleep: async () => {},
    get: async (url) => (url.includes("map-layer") ? layerReply : { status: 200, text: JSON.stringify({ danger: [] }) }),
  };
  const degraded = [], degradedDetail = [];
  const resorts = [{ id: "in", region: "California", nws: [40.5, -111.5] }, { id: "out", region: "California", nws: [39, -120] }];
  return { ...(await collectAvalanche(resorts, "2026-12-24", { dir, bud, degraded, degradedDetail })), degraded, detail: degradedDetail.join(" ") };
}
const reply = (features) => ({ status: 200, text: JSON.stringify({ features }) });
const zoneOver = { id: 1, geometry: square, properties: { name: "Z", center_id: "C", center: "Center", danger_level: 2 } };
const hist = [["2026-12-23", 3]];
const before = { avalanche: { in: { source: "avalanche.org", history: hist }, out: { source: "avalanche.org", history: hist } } };

for (const [name, layerReply] of [["empty", reply([])], ["failed", { status: 500, text: "" }]]) {
  test(`${name} US map layer: degraded with a detail, history kept, no "no zone" claim`, async () => {
    const r = await collect(layerReply, before);
    assert.deepEqual(r.degraded, ["avalanche"]);
    assert.match(r.detail, /map layer could not be read/);
    assert.deepEqual(r.noZone, {});
    assert.deepEqual(r.kept, { in: hist, out: hist });
    // the run after a failed one still knows these resorts had a zone
    const next = await collect(reply([zoneOver]), { avalanche: {}, avalancheHistoryKept: r.kept });
    assert.deepEqual(next.noZone, {});
    assert.deepEqual(next.kept, { out: hist });
  });
}

test("partial US map layer (a resort that had a zone is in none): no claim, history kept, degraded", async () => {
  const r = await collect(reply([zoneOver]), before);
  assert.deepEqual(Object.keys(r.out), ["in"]);
  assert.deepEqual(r.noZone, {});
  assert.deepEqual(r.kept, { out: hist });
  assert.deepEqual(r.degraded, ["avalanche"]);
  assert.match(r.detail, /looks partial: out had a zone before/);
});

test("a resort that never had a zone is recorded as no zone, with the unexpected-resort alert", async () => {
  const r = await collect(reply([zoneOver]), { avalanche: {} });
  assert.deepEqual(r.noZone, { out: { source: "avalanche.org" } });
  assert.deepEqual(r.degraded, ["avalanche-no-zone"]);
});

test("region sheet: the no-zone line shows even when no resort on it is covered", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { createRequire } = await import("node:module");
  const { build } = await import("esbuild");
  const root = new URL("../", import.meta.url).pathname;
  const dir = mkdtempSync(`${tmpdir()}/avr-`);
  writeFileSync(`${dir}/e.jsx`, `import React from "react"; import { renderToStaticMarkup } from "react-dom/server";
import { PlaceAvalanche } from ${JSON.stringify(`${root}src/components/Avalanche.jsx`)};
export const render = (p) => renderToStaticMarkup(React.createElement(PlaceAvalanche, p));`);
  await build({ entryPoints: [`${dir}/e.jsx`], outfile: `${dir}/o.cjs`, bundle: true, platform: "node", format: "cjs", jsx: "automatic", loader: { ".js": "jsx" }, logLevel: "silent", absWorkingDir: root, nodePaths: [`${root}node_modules`] });
  const { render } = createRequire(import.meta.url)(`${dir}/o.cjs`);
  assert.match(render({ zones: [], uncovered: ["Stowe"] }), /No avalanche forecast zone covers Stowe/);
  assert.equal(render({ zones: [], uncovered: [] }), "");
});
