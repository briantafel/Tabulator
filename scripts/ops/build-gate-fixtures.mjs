/* Builds the replay fixtures for the publish gate from the repo's REAL commit history (REST only, read-only).
 *
 *   node scripts/ops/build-gate-fixtures.mjs --out test/ops/fixtures [--artifacts forecast,temps] [--max 150] [--cache /tmp/gate-raw]
 *   node scripts/ops/build-gate-fixtures.mjs --out test/ops/fixtures --expected-only    (just expected.jsonl)
 *
 * For each artifact: list every commit that touched its file (GET /commits?path=), download the file as it was at that
 * commit, reduce it to METRICS with the gate's own extract() (counts, timestamps, size; no resort content, no paid values),
 * and write one JSON line per commit. If there are more than --max commits the series is sampled (see sample()), and what was
 * done is written to README.md next to the fixtures. Needs `gh` logged in (or GH_TOKEN). Nothing is written to the repo
 * except the fixtures folder. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extract, loadConfig, artifactConfig } from "./publish-gate.mjs";

const run = promisify(execFile);
const REPO = "briantafel/tabulator";
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const OUT = args.out ?? "test/ops/fixtures", CACHE = args.cache ?? "/tmp/gate-raw", MAX = Number(args.max ?? 150);
const REPLAYED = ["forecast", "weather", "reports", "temps", "blend-forecast", "projections", "projections-dyn", "longrange", "calibration", "editorial", "editorial-ours"];
const names = (args.artifacts ?? REPLAYED.join(",")).split(",");

const gh = async (a, opts = {}) => (await run("gh", ["api", ...a], { maxBuffer: 100e6, ...opts })).stdout;

async function commitsFor(path) {
  const out = [];
  for (let page = 1; page < 60; page++) {
    const got = JSON.parse(await gh([`repos/${REPO}/commits?path=${path}&sha=main&per_page=100&page=${page}`]));
    out.push(...got.map((c) => ({ sha: c.sha, at: c.commit.committer.date })));
    if (got.length < 100) break;
  }
  return out.reverse(); // oldest first
}

async function rawAt(path, sha, cacheDir) {
  const f = join(cacheDir, sha);
  if (existsSync(f)) return readFileSync(f, "utf8");
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      const text = await gh(["-H", "Accept: application/vnd.github.raw", `repos/${REPO}/contents/${path}?ref=${sha}`]);
      writeFileSync(f, text);
      return text;
    } catch (e) { lastErr = e; if (/404|Not Found/.test(String(e.stderr ?? e.message))) return null; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); }
  }
  throw lastErr;
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

/* Over MAX commits: keep MAX evenly spaced ones (first and last always) PLUS every commit that looks like an event worth
   replaying: the resort count changes, the size of a file with resorts moves by more than 20 % either way, a timestamp the gate checks (notOlder in publish-gate.json) goes backwards, or the
   metrics are unreadable. A transition between two kept lines is a real step of the history, but one that spans several
   unkept commits (so "every historical transition" means between kept lines, and the sampled-out commits are not replayed). */
export function sample(lines, max, watched = null) {
  if (lines.length <= max) return { kept: lines, interesting: 0 };
  const idKey = (m) => (m.ids ? m.ids.join(",") : null);
  const keep = new Set();
  for (let k = 0; k < max; k++) keep.add(Math.round((k * (lines.length - 1)) / (max - 1)));
  let interesting = 0;
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1].metrics, b = lines[i].metrics;
    const back = Object.entries(b.stamps ?? {}).some(([k, v]) => (!watched || watched.includes(k)) && a.stamps?.[k] && Date.parse(v) < Date.parse(a.stamps[k]));
    const sizeMove = b.resorts != null && a.bytes && b.bytes && Math.abs(b.bytes - a.bytes) / a.bytes > 0.2;
    /* the resort SET, not just the count: 54 -> 54 with different resorts missing is still a partial file worth replaying */
    if (a.resorts !== b.resorts || idKey(a) !== idKey(b) || sizeMove || back || b.unparsed || b.badStamps?.length) { if (!keep.has(i)) interesting++; keep.add(i); keep.add(i - 1); }
  }
  return { kept: [...keep].sort((x, y) => x - y).map((i) => lines[i]), interesting };
}

/* expected.jsonl: the app's resort ids (src/data/resorts.json without archiveOnly) after every commit that changed that file,
   so the replay knows which resorts the app expected at each moment. Ids only. */
async function buildExpected() {
  const path = "src/data/resorts.json", cacheDir = join(CACHE, "resorts"); mkdirSync(cacheDir, { recursive: true });
  const commits = await commitsFor(path);
  const lines = [];
  for (const c of commits) {
    const text = await rawAt(path, c.sha, cacheDir);
    if (text === null) continue;
    const doc = JSON.parse(text), list = Array.isArray(doc) ? doc : doc.resorts;
    lines.push(JSON.stringify({ sha: c.sha, at: c.at, ids: list.filter((r) => !r.archiveOnly).map((r) => r.id).sort() }));
  }
  writeFileSync(join(OUT, "expected.jsonl"), lines.join("\n") + "\n");
  console.log(`expected: ${lines.length} versions of ${path}`);
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  await buildExpected();
  if ("expected-only" in args) return;
  const cfgAll = loadConfig();
  const notes = [];
  mkdirSync(OUT, { recursive: true });
  for (const name of names) {
    const cfg = artifactConfig(cfgAll, name);
    const cacheDir = join(CACHE, name); mkdirSync(cacheDir, { recursive: true });
    const commits = await commitsFor(cfg.file);
    let missing = 0;
    const all = (await pool(commits, 8, async (c) => {
      const text = await rawAt(cfg.file, c.sha, cacheDir);
      if (text === null) { missing++; return null; }
      let doc = null, parsed = true;
      try { doc = JSON.parse(text); } catch { parsed = false; }
      const metrics = extract(cfg.kind, doc, { inner: cfg.inner, bytes: Buffer.byteLength(text) });
      return { sha: c.sha, at: c.at, metrics: parsed ? metrics : { ...metrics, unparsed: true } };
    })).filter(Boolean);
    const { kept, interesting } = sample(all, MAX, cfg.notOlder);
    /* Resort ids only on a line where the set differs from the line before (the replay carries them forward). */
    let prev = null;
    const lines = kept.map((l) => {
      const m = { ...l.metrics };
      const key = m.ids ? m.ids.join(",") : null;
      if (key !== null && key === prev) delete m.ids; else if (key !== null) prev = key;
      return JSON.stringify({ sha: l.sha, at: l.at, metrics: m });
    });
    writeFileSync(join(OUT, `${name}.jsonl`), lines.join("\n") + "\n");
    notes.push({ name, file: cfg.file, commits: commits.length, unreadableAtCommit: missing, kept: kept.length, interesting, first: commits[0]?.at, last: commits.at(-1)?.at });
    console.log(`${name}: ${commits.length} commits, ${kept.length} kept (${interesting} added as events), ${missing} not readable`);
  }
  /* merge: a run for some artifacts keeps the record of the others (each entry says when it was built and with which --max) */
  let prevNotes = [];
  try { prevNotes = JSON.parse(readFileSync(join(OUT, "builds.json"), "utf8")).artifacts ?? []; } catch { /* first build */ }
  const builtAt = new Date().toISOString();
  const merged = [...prevNotes.filter((p) => !notes.some((n) => n.name === p.name)), ...notes.map((n) => ({ ...n, builtAt, max: MAX }))];
  writeFileSync(join(OUT, "builds.json"), JSON.stringify({ builtAt, repo: REPO, artifacts: merged }, null, 2) + "\n");
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
