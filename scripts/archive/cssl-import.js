/* ------------------------------------------------------------------ *
 * Central Sierra Snow Laboratory (Donner Pass, 2102 m) daily history,
 * a ONE-TIME import of the published dataset. Truth data, archive only.
 * cssl.berkeley.edu is NOT scraped (no terms found).
 *
 *   node scripts/archive/cssl-import.js zenodo <outDir> [--dry-run]
 *   node scripts/archive/cssl-import.js dryad  <outDir> [--dry-run]
 *
 * zenodo: record 5016181, water years 1971-2019, licence CC0, fetched through
 *   Zenodo's own API with its checksums.
 * dryad: the longer version (to water year 2025) needs a login to download, so
 *   the files are put by hand under imports/cssl/ in the bucket and read here.
 *
 * The files are stored exactly as published BEFORE they are parsed, with the
 * licence and citation beside them. The column names have not been seen from
 * this repository's build session, so the parser accepts only headers it can
 * read without guessing (a unit in brackets, one column per variable) and
 * otherwise stops and prints the header. A dry run shows it.
 * ------------------------------------------------------------------ */

import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { coordsOf, rowSink, zonedToUtc } from "./common.js";
import { markerExists } from "./nws-coop.js";

export const SOURCE = "cssl";
export const PARSER_VERSION = "cssl-1";
export const STATION = { id: "cssl:donner", name: "Central Sierra Snow Laboratory", lat: 39.325556, lon: -120.3675, elevation_m: 2102, tz: "America/Los_Angeles" };   // position: cw3e.ucsd.edu/metadata/sites/CHZ
export const ZENODO_API = "https://zenodo.org/api/records/5016181";
export const DATASETS = {
  zenodo: { licence: "CC0 1.0 (public domain dedication)", url: "https://zenodo.org/records/5016181",
    citation: "Osterhuber, R. and Schwartz, A. (2021). Snowpack, precipitation, and temperature measurements at the Central Sierra Snow Laboratory for water years 1971 to 2019 (v1) [Data set]. Zenodo. https://doi.org/10.6078/D1941T" },
  dryad: { licence: "Dryad's terms of reuse (Dryad publishes datasets as CC0; its page for this one does not name the licence)", url: "https://datadryad.org/dataset/doi:10.6078/D1941T",
    citation: "Schwartz, A. and Osterhuber, R. (2025). Snowpack, precipitation, and temperature measurements at the Central Sierra Snow Laboratory for water years 1971 to 2025 [Data set]. Dryad. https://doi.org/10.6078/D1941T" },
};

/* header text -> variable. The first that matches wins; two columns matching one variable is an error. */
const COLUMNS = [
  ["date", /date/i],
  ["new_snow_water_24h", /(new|24).*(swe|water)/i],
  ["new_snow_24h", /new\s*_?snow|snow\s*fall|24.*snow/i],
  ["swe", /swe|water\s*equiv/i],
  ["snow_depth", /depth/i],
  ["precip_24h", /precip/i],
  ["temp_max", /max/i],
  ["temp_min", /min/i],
];
const UNITS = {
  new_snow_24h: { cm: [1, "cm"], mm: [0.1, "cm"], in: [2.54, "cm"] },
  snow_depth: { cm: [1, "cm"], mm: [0.1, "cm"], in: [2.54, "cm"] },
  new_snow_water_24h: { mm: [1, "mm"], cm: [10, "mm"], in: [25.4, "mm"] },
  swe: { mm: [1, "mm"], cm: [10, "mm"], in: [25.4, "mm"] },
  precip_24h: { mm: [1, "mm"], cm: [10, "mm"], in: [25.4, "mm"] },
  temp_max: { c: [1, "C"] }, temp_min: { c: [1, "C"] },
};

const cellsOf = (line) => line.split(",").map((s) => s.trim().replace(/^"|"$/g, "").trim());
const unitOf = (h) => /[([]\s*(?:°|deg\s*)?\s*(cm|mm|in|c)\b[^)\]]*[)\]]/i.exec(h)?.[1].toLowerCase() ?? null;

export function readHeader(line) {
  const head = cellsOf(line.replace(/^\uFEFF/, ""));
  const fail = (why) => { throw new Error(`${why}. Header: ${JSON.stringify(head)}`); };
  const cols = [];
  head.forEach((h, i) => {
    const hit = COLUMNS.find(([, re]) => re.test(h));
    if (!hit) return;
    const [variable] = hit;
    if (cols.some((c) => c.variable === variable)) fail(`two columns look like ${variable}`);
    if (variable === "date") return cols.push({ i, variable, header: h });
    const unit = unitOf(h), conv = UNITS[variable][unit];
    if (!conv) fail(`column "${h}" (${variable}) has no unit this parser knows`);
    cols.push({ i, variable, header: h, factor: conv[0], unit: conv[1] });
  });
  for (const need of ["date", "new_snow_24h"]) if (!cols.some((c) => c.variable === need)) fail(`no ${need} column`);
  return { head, cols, ignored: head.filter((_, i) => !cols.some((c) => c.i === i)) };
}

/** A date inside water year `wy` (1 Oct of wy-1 to 30 Sep of wy), from yyyy-mm-dd or m/d/y. Anything else throws. */
export function readDate(raw, wy) {
  let y, m, d, x;
  if ((x = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw))) {
    [m, d, y] = [+x[1], +x[2], +x[3]];
    if (x[3].length === 2) { const want = m >= 10 ? wy - 1 : wy; if (want % 100 !== y) throw new Error(`date "${raw}" is not in water year ${wy}`); y = want; }
  } else throw new Error(`unreadable date "${raw}"`);
  const iso = new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
  if (+iso.slice(8, 10) !== d || iso < `${wy - 1}-10-01` || iso > `${wy}-09-30`) throw new Error(`date "${raw}" is not in water year ${wy}`);
  return iso;
}

export const waterYearOf = (name) => { const y = /WY[_-]?(\d{4})\.csv$/i.exec(name)?.[1]; return y ? +y : null; };

export function fileToRows(text, name, { fetchedAt, runId }) {
  const wy = waterYearOf(name);
  if (!wy) throw new Error(`${name}: no water year in the file name`);
  const lines = text.split(/\r?\n/).filter((l) => l.replace(/,/g, "").trim());
  const { cols, ignored } = readHeader(lines[0]);
  const rows = [], seen = new Set();
  const base = { source: SOURCE, kind: "observation", station_id: STATION.id, lat: STATION.lat, lon: STATION.lon,
    elevation_m: STATION.elevation_m, fetched_at: fetchedAt, run_id: runId, parser_version: PARSER_VERSION };
  for (const line of lines.slice(1)) {
    const cells = cellsOf(line);
    const date = readDate(cells[cols.find((c) => c.variable === "date").i], wy);
    if (seen.has(date)) throw new Error(`${name}: ${date} appears twice`);
    seen.add(date);
    // The reading hour is not in the dataset description: valid_end is the end of the local date, valid_start is EMPTY, so
    // the row cannot be paired with a 24 h window.
    const end = zonedToUtc(date, 24, STATION.tz);
    for (const c of cols) {
      if (c.variable === "date") continue;
      const raw = cells[c.i] ?? "";
      if (raw === "" || /^(na|nan|m)$/i.test(raw)) continue;
      const trace = /^(t|trace)$/i.test(raw);
      const n = trace ? 0 : Number(raw);
      if (!Number.isFinite(n)) throw new Error(`${name} ${date}: "${raw}" in column "${c.header}" is not a number`);
      const instant = c.variable === "snow_depth" || c.variable === "swe";
      const tags = [trace ? "T" : null, n < 0 && !c.variable.startsWith("temp") ? "suspect=negative" : null].filter(Boolean).join(";");
      rows.push({ ...base, valid_start: instant ? end : null, valid_end: end,
        period_label: instant ? "instant-hour-unknown" : "24h-hour-unknown", variable: c.variable, unit: c.unit,
        value: Number((n * c.factor).toFixed(2)), value_text: tags || null });
    }
  }
  return { rows, days: seen.size, ignored };
}

const km = ([a, b], [c, d]) => {
  const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2), y = Math.sin(((d - b) * r) / 2);
  return 12742 * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y));
};

export function mappingRows(resorts, { fetchedAt, runId }) {
  return resorts.filter((r) => !r.archiveOnly && coordsOf(r)).map((r) => ({ r, d: km(coordsOf(r), [STATION.lat, STATION.lon]) }))
    .filter((x) => x.d <= 30).map((x) => ({ source: SOURCE, kind: "mapping", resort_id: x.r.id, station_id: STATION.id, lat: STATION.lat, lon: STATION.lon,
      elevation_m: STATION.elevation_m, fetched_at: fetchedAt, variable: "candidate_distance", value: Number(x.d.toFixed(2)), unit: "km",
      value_text: STATION.name, run_id: runId, parser_version: PARSER_VERSION }));
}

const get = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { "User-Agent": "Tabulator/1.0 (forecast archive; one-time dataset import)" } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

/** The record's files, licence and checksums checked. */
export async function fetchZenodo(dir, { fetchBytes = get, gapMs = 1000 } = {}) {
  const rec = JSON.parse(await fetchBytes(ZENODO_API));
  const licence = String(rec.metadata?.license?.id ?? rec.metadata?.license ?? "");
  if (!/cc-?zero|cc0/i.test(licence)) throw new Error(`the record's licence reads "${licence}", not CC0: stopped`);
  const files = (rec.files ?? []).filter((f) => waterYearOf(f.key));
  if (files.length !== 49) throw new Error(`${files.length} water-year files in the record, 49 expected`);
  for (const f of files) {
    const bytes = await fetchBytes(f.links.self);
    const sum = `md5:${createHash("md5").update(bytes).digest("hex")}`;
    if (f.checksum !== sum) throw new Error(`${f.key}: checksum ${sum}, the record says ${f.checksum}`);
    await writeFile(`${dir}/${f.key}`, bytes);
    await new Promise((r) => setTimeout(r, gapMs));
  }
}

const s3 = (env, key) => [`s3://${env.R2_BUCKET}/${key}`, "--endpoint-url", `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`];

export async function fetchDryad(dir, { env = process.env, exec = execFileSync } = {}) {
  exec("aws", ["s3", "cp", ...s3(env, "imports/cssl/"), dir, "--recursive", "--only-show-errors"], { stdio: ["pipe", "inherit", "inherit"] });
  if (!(await readdir(dir)).some(waterYearOf)) throw new Error("no WY<year>.csv files under imports/cssl/ in the bucket: download them from Dryad (login needed) and put them there");
}

/** The files as published plus licence and citation; then, only if every file parses, Parquet and the done marker. */
export async function run(dataset, outDir, { resorts, env = process.env, dryRun = false, fetchers = { zenodo: fetchZenodo, dryad: fetchDryad },
  exec = execFileSync, hasMarker = markerExists, log = (s) => console.error(s), now = Date.now }) {
  const info = DATASETS[dataset];
  if (!info) throw new Error(`dataset must be zenodo or dryad, not "${dataset}"`);
  const marker = `${SOURCE}/done/${dataset}.json`;
  if (!dryRun && await hasMarker(marker, { env })) { log(`${SOURCE}: skip, ${dataset} is already imported (${marker})`); return { summary: "skipped: already imported" }; }
  const fetchedAt = new Date(now()).toISOString();
  const runId = `${fetchedAt.slice(0, 16).replace(":", "")}Z-cssl${dataset}-${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`;
  const files = `${outDir}/files`;
  await mkdir(files, { recursive: true });
  await fetchers[dataset](files);
  const names = (await readdir(files)).filter(waterYearOf).sort();
  const note = { dataset, ...info, station: STATION, fetchedAt, files: names };
  await writeFile(`${files}/LICENCE-AND-CITATION.json`, JSON.stringify(note, null, 1));
  const sh = (cmd, args, extra = {}) => exec(cmd, args, { stdio: ["pipe", "inherit", "inherit"], ...extra });
  const rawKey = `raw/source=${SOURCE}/dataset=${dataset}`;
  if (!dryRun) sh("aws", ["s3", "cp", files, ...s3(env, rawKey), "--recursive", "--only-show-errors"]);

  const rows = [], failures = [], ignored = new Set();
  let days = 0;
  for (const name of names) {
    try {
      const got = fileToRows(await readFile(`${files}/${name}`, "utf8"), name, { fetchedAt, runId });
      for (const r of got.rows) rows.push(r);
      got.ignored.forEach((h) => ignored.add(h));
      days += got.days;
    } catch (e) { failures.push(`${name}: ${e.message}`); }
  }
  const summary = `${names.length} files, ${days} days, ${rows.length} rows; columns not parsed: ${[...ignored].join(", ") || "none"}`;
  log(`${SOURCE}: ${summary}`);
  if (dryRun) {
    if (names[0]) log((await readFile(`${files}/${names[0]}`, "utf8")).split(/\r?\n/).slice(0, 8).join("\n"));
    for (const r of rows.slice(0, 8)) log(`  row ${JSON.stringify(r)}`);
  }
  // All or nothing: a half-parsed history would look complete.
  if (failures.length) throw new Error(`${failures.length} of ${names.length} files did not parse; the files are kept as published, no rows written. First: ${failures[0]}`);
  if (!rows.length) throw new Error("no rows");
  rows.push(...mappingRows(resorts, { fetchedAt, runId }));
  await mkdir(`${outDir}/rows`, { recursive: true });
  const sink = await rowSink(`${outDir}/rows/${SOURCE}.ndjson.gz`);
  for (const r of rows) sink.write(r);
  await sink.close();
  if (!dryRun) {
    // One partition per dataset: the history is not a month of collection.
    sh("python3", ["scripts/archive/to_parquet.py", `${outDir}/rows`, `${outDir}/up/archive`, runId, fetchedAt.slice(0, 7)]);
    await mkdir(`${outDir}/up/runs`, { recursive: true });
    await writeFile(`${outDir}/up/runs/${runId}.json`, JSON.stringify({ runId, fetchedAt, licence: info.licence, citation: info.citation, sources: { [SOURCE]: { ok: true, rows: sink.count, days } } }, null, 1));
    sh("aws", ["s3", "cp", `${outDir}/up`, ...s3(env, ""), "--recursive", "--only-show-errors"]);
    sh("aws", ["s3", "cp", "-", ...s3(env, marker), "--only-show-errors"], { input: JSON.stringify({ runId, rows: sink.count, days }), stdio: ["pipe", "inherit", "inherit"] });
  }
  return { summary };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [dataset, outDir, ...rest] = process.argv.slice(2);
  if (!dataset || !outDir) { console.error("usage: cssl-import.js zenodo|dryad <outDir> [--dry-run]"); process.exit(2); }
  const root = new URL("../..", import.meta.url).pathname;
  try {
    const r = await run(dataset, outDir, { resorts: JSON.parse(await readFile(`${root}src/data/resorts.json`, "utf8")).resorts, dryRun: rest.includes("--dry-run") });
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${r.summary}\n`);
  } catch (e) {
    console.log(`::error title=Snow Lab import failed::${String(e.message).replace(/[\r\n]+/g, " ").slice(0, 900)}`);
    process.exit(1);
  }
}
