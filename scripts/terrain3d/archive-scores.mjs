/* Archives what the 3D viewer's snow map says, exactly as it would have shown it: every named run's score at four
 * times of day, the weather inputs behind them, and fingerprints of the viewer code and run data. Scores are a
 * deterministic function of those, so a later scoring job can compare any day to what actually fell.
 * Everything here is public data (paid:false). Failures are loud: stale weather, too few runs or a viewer that never
 * started all exit 1 instead of writing a plausible-looking file.
 *   node scripts/terrain3d/archive-scores.mjs public out.json
 * Run data: public/terrain3d/osm_bigsky.json. Needs `playwright` (npm i --no-save playwright && npx playwright install --with-deps chromium). */
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { chromium } from "playwright";

const pub = process.argv[2] ?? "public", out = process.argv[3] ?? "terrain3d-scores.json";
const HOURS = [9, 11, 13, 15], MIN_RUNS = 150;
const TYPES = { ".html": "text/html", ".json": "application/json", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml" };
const sha = (b) => createHash("sha256").update(b).digest("hex");

const server = createServer(async (req, res) => {
  try {
    const p = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^(\.\.[/\\])+/, "");
    const body = await readFile(join(pub, p));
    res.writeHead(200, { "content-type": TYPES[extname(p)] ?? "application/octet-stream" }); res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const html = await readFile(join(pub, "terrain3d/index.html"));
const features = await readFile(join(pub, "terrain3d/features.json"));
const osm = await readFile(join(pub, "terrain3d/osm_bigsky.json"));
const weatherRaw = await readFile(join(pub, "terrain3d/weather_today.json"), "utf8");
const weather = JSON.parse(weatherRaw);

const browser = await chromium.launch({ args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"] });
let record;
try {
  const page = await browser.newPage({ viewport: { width: 430, height: 860 } });
  const errs = []; page.on("pageerror", (e) => errs.push(e.message));
  if (process.env.T3_THREE_PATH) await page.route("**/three.min.js", (r) => r.fulfill({ path: process.env.T3_THREE_PATH, contentType: "application/javascript" }));
  // Run data comes from the saved Overpass copy, not the live service: reproducible, and fingerprinted below.
  await page.route("**/api/interpreter", (r) => r.fulfill({ path: join(pub, "terrain3d/osm_bigsky.json"), contentType: "application/json" }));
  await page.goto(`${base}/terrain3d/index.html`);
  await page.waitForFunction(() => window.__cam, null, { timeout: 90000 });
  await page.waitForTimeout(4000);
  await page.evaluate(() => document.getElementById("cbtn").click());
  await page.waitForFunction(() => typeof window.__runScores === "function", null, { timeout: 30000 });
  const warn = await page.evaluate(() => getComputedStyle(document.getElementById("cwarn")).display !== "none");
  if (warn) throw new Error("the viewer says today's weather could not be loaded (stale file): refusing to archive placeholder weather as if it were real");
  const hours = [];
  for (const h of HOURS) {
    await page.evaluate((m) => { const s = document.getElementById("ctm"); s.value = m; s.dispatchEvent(new Event("input", { bubbles: true })); }, h * 60);
    await page.waitForTimeout(2500);
    const r = await page.evaluate(() => window.__runScores());
    if (!r.hourly) throw new Error("hourly weather was not applied in the viewer (switch off or file unreadable)");
    if (r.runs.length < MIN_RUNS) throw new Error(`only ${r.runs.length} runs scored (need ${MIN_RUNS}+): the run data probably did not load`);
    hours.push(r);
  }
  if (errs.length) throw new Error(`page errors: ${errs.slice(0, 3).join(" | ")}`);
  record = {
    schema: "terrain3d-scores-1", paid: false, archivedAt: new Date().toISOString(),
    forecastIssuedAt: weather.generatedAt, weatherDate: weather.date, blendGeneratedAt: weather.blendGeneratedAt ?? null,
    viewerSha256: sha(html), featuresSha256: sha(features), osmSha256: sha(osm), runCount: hours[0].runs.length,
    note: "Scores are a physically reasoned heuristic, not validated against observations. Weather inputs follow as issued in `weather`.",
    weather, hours,
  };
} finally { await browser.close(); server.close(); }
await writeFile(out, JSON.stringify(record));
console.log(`archived ${record.runCount} runs x ${record.hours.length} hours -> ${out} (${(JSON.stringify(record).length / 1024).toFixed(0)} KB)`);
