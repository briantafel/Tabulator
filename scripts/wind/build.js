/* Builds public/wind.json from out/wind-sources.json (chain_read.py) and public/forecast.json.
 * Spec: claude/wind-veto-spec-2026-12-22.md, sections 6 and 7.
 *
 *   node scripts/wind/build.js [--plan] [--count] [--force] [--paid=off]
 *
 *   --plan     prints "go (reason)" or "skip (reason)" and stops. Reads only the switch and the live file.
 *   --count    reads and logs, writes nothing.
 *   --force    builds whatever the live file's age (never past a switch that is off).
 *   --paid=off drops both paid codes, forecast.json included, for this run.
 *
 * LOGS HOLD CODES, COUNTS, RESORTS AND DATES ONLY. Never print a wind value: most are paid. Exit 1 and nothing written
 * when the archive read gave nothing or a unit is wrong. */
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { addDays, RED_KMH, runChain, SOURCES, VETO_KMH, windDoc } from "./chain.js";

export const SKIP_UNDER_H = 2.5;
const STEP2_WARN = 0.25;
const WINDOW_DAYS = 4;
const H = 3600e3;
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const defaultPaths = () => ({
  flags: `${ROOT}public/flags.json`,
  live: `${ROOT}public/wind.json`,
  forecast: `${ROOT}public/forecast.json`,
  resorts: `${ROOT}src/data/resorts.json`,
  sources: "out/wind-sources.json",
});

export function parseArgs(argv) {
  const o = { plan: false, count: false, force: false, paidOff: false };
  for (const a of argv) {
    const m = a.match(/^--(plan|count|force|paid)(?:=(.*))?$/);
    const [, name, value] = m ?? [];
    if (name === "paid" && (value === "off" || value === "on" || value === "")) o.paidOff = value === "off";
    else if (name && name !== "paid" && [undefined, "true", "false", ""].includes(value)) o[name] = value !== "false" && value !== "";
    else throw new Error(`unknown argument "${a}"`);
  }
  return o;
}

/* Missing, broken or unknown means off (src/lib/flags.js reads it the same way). */
export function switchMode(path, say = () => {}) {
  if (!existsSync(path)) return "off";
  try {
    const v = JSON.parse(readFileSync(path, "utf8"))?.["forecast.summitWind"];
    return v === true || v === "on" ? "on" : v === "preview" ? "preview" : "off";
  } catch {
    say("::warning title=wind switch::public/flags.json cannot be read; the switch counts as off");
    return "off";
  }
}

/** The inputs table of section 6. */
export function decide({ mode, liveAt, now, count, force }) {
  if (count) return { go: true, publish: false, reason: "count run: reads and logs, writes nothing" };
  if (mode === "off") return { go: false, publish: false, reason: "switch forecast.summitWind is off: nothing to do" };
  if (force) return { go: true, publish: true, reason: `switch ${mode}, forced` };
  const age = now - liveAt;
  if (Number.isFinite(age) && age >= 0 && age < SKIP_UNDER_H * H) {
    return { go: false, publish: false, reason: `public/wind.json is ${(age / H).toFixed(1)} h old, under ${SKIP_UNDER_H} h` };
  }
  return { go: true, publish: true, reason: `switch ${mode}, public/wind.json is ${Number.isFinite(age) ? `${(age / H).toFixed(1)} h old` : "missing or unreadable"}` };
}

function liveAt(path) {
  try { return Date.parse(JSON.parse(readFileSync(path, "utf8")).generatedAt); } catch { return NaN; }
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}% (${n} of ${d})` : `n/a (${n} of 0)`);
const over45 = (v) => v > VETO_KMH;
const red = (v) => v >= RED_KMH;

/* Two verdicts per resort-day, counted by days ahead and over 4-day windows. pairs: [{ resort, ahead, date, a, b }]. */
function compare(pairs, test, [aName, bName]) {
  const tally = (list) => {
    const c = { n: list.length, a: 0, b: 0, both: 0, onlyA: 0, onlyB: 0 };
    for (const [a, b] of list) {
      if (a) c.a++;
      if (b) c.b++;
      if (a && b) c.both++; else if (a) c.onlyA++; else if (b) c.onlyB++;
    }
    return `${aName} ${c.a}, ${bName} ${c.b}, both ${c.both}, only ${aName} ${c.onlyA}, only ${bName} ${c.onlyB}, of ${c.n}`;
  };
  const out = [`  all days: ${tally(pairs.map((p) => [test(p.a), test(p.b)]))}`];
  for (const ahead of [...new Set(pairs.map((p) => p.ahead))].sort((x, y) => x - y)) {
    out.push(`  day +${ahead}: ${tally(pairs.filter((p) => p.ahead === ahead).map((p) => [test(p.a), test(p.b)]))}`);
  }
  const byKey = new Map(pairs.map((p) => [`${p.resort}|${p.date}`, p]));
  const windows = [];
  for (const p of pairs) {
    const days = Array.from({ length: WINDOW_DAYS }, (_, i) => byKey.get(`${p.resort}|${addDays(p.date, i)}`));
    if (days.every(Boolean)) windows.push([days.some((d) => test(d.a)), days.some((d) => test(d.b))]);
  }
  out.push(`  ${WINDOW_DAYS}-day windows: ${tally(windows)}`);
  return out;
}

const flat = (result) => Object.entries(result.resorts).flatMap(([resort, days]) => days.map((d) => ({ resort, ...d })));

/** The four counts of section 7. Counts only. */
export function changeCount({ result, forecast, paidOffResult }) {
  const days = flat(result);
  const out = ["", "Change count (counts only; forecasts compared with each other, which says nothing about which is right)"];
  const today = new Map();
  for (const r of forecast?.resorts ?? []) for (const d of r.days ?? []) {
    if (typeof d.windMax === "number" && Number.isFinite(d.windMax)) today.set(`${r.id}|${d.date}`, d.windMax);
  }
  const pairs = days.filter((d) => d.windMax !== null && today.has(`${d.resort}|${d.date}`))
    .map((d) => ({ resort: d.resort, date: d.date, ahead: d.ahead, a: today.get(`${d.resort}|${d.date}`), b: d.windMax }));
  if (!forecast) out.push("1 and 2: not computed, public/forecast.json was not readable");
  else {
    out.push(`1. Over 45 mph, today's rule against the new rule (${pairs.length} resort-days where both have a value)`, ...compare(pairs, over45, ["today's", "new"]));
    out.push(`2. At 31 mph or more, red markers (${pairs.length} resort-days where both have a value)`, ...compare(pairs, red, ["today's", "new"]));
  }
  if (!paidOffResult) { out.push("3 and 4: not computed with --paid=off"); return out; }

  const withOne = days.filter((d) => d.step1 !== null);
  const agreement = (list) => {
    let agreed = 0, over = 0, under = 0;
    for (const [one, two] of list) {
      if (over45(one) === over45(two)) agreed++; else if (over45(two)) over++; else under++;
    }
    return `agreed ${pct(agreed, list.length)}, over-called ${over}, under-called ${under}`;
  };
  out.push(`3. Where step 1 exists, would step 2 have said the same about 45 mph (${withOne.length} step 1 resort-days)`);
  const both = withOne.filter((d) => Object.keys(d.alts).length);
  out.push(`  step 2 in total: ${agreement(both.map((d) => [d.step1, Math.max(...Object.values(d.alts))]))}`);
  for (const s of SOURCES) {
    const list = withOne.filter((d) => s.code in d.alts).map((d) => [d.step1, d.alts[s.code]]);
    if (list.length) out.push(`  ${s.code}: ${agreement(list)}`);
  }

  const off = new Map(flat(paidOffResult).map((d) => [`${d.resort}|${d.date}`, d]));
  const vetoPairs = days.filter((d) => d.windMax !== null && (off.get(`${d.resort}|${d.date}`)?.windMax ?? null) !== null)
    .map((d) => ({ resort: d.resort, date: d.date, ahead: d.ahead, a: d.windMax, b: off.get(`${d.resort}|${d.date}`).windMax }));
  const gaps = (r) => flat(r).filter((d) => d.windMax === null).length;
  out.push(`4. Vetoes with paid sources on against off (${vetoPairs.length} resort-days where both have a value; gaps: on ${gaps(result)}, off ${gaps(paidOffResult)})`,
    ...compare(vetoPairs, over45, ["paid on", "paid off"]));
  return out;
}

/** The run's log: what section 7 lists, and the annotations. */
export function report({ result, resortCount, now }) {
  const days = flat(result);
  const total = resortCount * 7 - result.stats.omitted;
  const gaps = days.filter((d) => d.step === null);
  const two = days.filter((d) => d.step === 2);
  const out = [`Denominator: ${resortCount} resorts x 7 days, less ${result.stats.omitted} "today after 16:00" days with no value = ${total} resort-days`];
  const steps = (list) => [1, 2, null].map((s) => `${s === null ? "gap" : `step ${s}`} ${pct(list.filter((d) => d.step === s).length, list.length)}`).join(", ");
  out.push(`All days: ${steps(days)}`);
  for (let a = 0; a < 7; a++) out.push(`  day +${a}: ${steps(days.filter((d) => d.ahead === a))}`);
  out.push(`A newer mid scrape raised step 1 on ${pct(days.filter((d) => d.raised).length, days.filter((d) => d.step === 1).length)} step 1 resort-days`);
  const wins = SOURCES.map((s) => [s.code, two.filter((d) => d.code === s.code).length]).filter(([, n]) => n);
  out.push(`Step 2 wins by code: ${wins.length ? wins.map(([c, n]) => `${c} ${n}`).join(", ") : "none"}`);
  const onePage = days.filter((d) => d.onePage);
  for (const d of onePage) out.push(`one page only: ${d.resort} ${d.date}`);
  for (const d of days) if (d.step !== 1) out.push(`${d.resort} ${d.date} ${d.step === 2 ? d.code : "gap"}`);
  out.push("Sources (newest run, age; runs past their limit; values outside 0-300 dropped)");
  for (const s of SOURCES) {
    if (!(s.code in result.stats.newest)) continue;
    const t = result.stats.newest[s.code];
    const newest = t === null ? "nothing read" : `${new Date(t).toISOString()}, ${((now - t) / H).toFixed(1)} h old`;
    out.push(`  ${s.code}: ${newest} (limit ${s.limitH} h); too old ${result.stats.tooOld[s.code]}; out of range ${result.stats.outOfRange[s.code] ?? 0}`);
  }
  const warnings = [];
  if (gaps.length) warnings.push(`::warning title=Wind missing::${gaps.length} resort-days have no wind from any source: ${pct(gaps.length, total)}`);
  if (two.length > STEP2_WARN * total) warnings.push(`::warning title=Wind on step 2::${pct(two.length, total)} of resort-days use alternate data`);
  return { lines: out, warnings };
}

export function run(argv, { now = Date.now(), paths = defaultPaths(), log = console.log, summary = process.env.GITHUB_STEP_SUMMARY } = {}) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) { log(`::error title=wind build::${e.message}`); return 2; }
  const mode = switchMode(paths.flags, opts.plan ? (m) => console.error(m) : log);
  const plan = decide({ mode, liveAt: liveAt(paths.live), now, count: opts.count, force: opts.force });
  if (opts.plan) { log(`${plan.go ? "go" : "skip"} (${plan.reason})`); return 0; }
  log(`wind: ${plan.go ? "building" : "skipped"}: ${plan.reason}${opts.paidOff ? "; paid inputs off" : ""}`);
  if (!plan.go) return 0;

  const fail = (why) => { log(`::error title=wind build::${why}; public/wind.json was not written`); return 1; };
  let input;
  try { input = JSON.parse(readFileSync(paths.sources, "utf8")); }
  catch { return fail("the archive read is missing or unreadable"); } // never echo the parse error: it quotes the file, which holds paid rows
  if (!Array.isArray(input?.series) || !input.series.length) return fail("nothing readable from the archive");
  const resorts = JSON.parse(readFileSync(paths.resorts, "utf8")).resorts.filter((r) => !r.archiveOnly);

  let forecast = null;
  try { forecast = JSON.parse(readFileSync(paths.forecast, "utf8")); }
  catch { log("::warning title=wind build::public/forecast.json cannot be read; it counts as missing"); }

  for (const [name, r] of Object.entries(input.reads ?? {})) {
    if (r.ok) continue;
    const hit = SOURCES.filter((s) => s.source === name);
    // Annotations are public: a paid source is not named there, not even by its codes.
    const who = hit.some((s) => s.paid) ? "a paid source" : hit.map((s) => s.code).join(", ");
    log(`::warning title=wind read failed::${who} could not be read and counts as missing`);
  }

  let result, lines, warnings;
  try {
    const args = { resorts, series: input.series, forecast, now };
    result = runChain({ ...args, paidOff: opts.paidOff });
    ({ lines, warnings } = report({ result, resortCount: resorts.length, now }));
    const paidOffResult = opts.paidOff ? null : runChain({ ...args, paidOff: true });
    lines.push(...changeCount({ result, forecast, paidOffResult }));
  } catch (e) {
    return fail(e.message);
  }
  for (const l of lines) log(l);
  for (const w of warnings) log(w);

  if (plan.publish) {
    writeFileSync(`${paths.live}.tmp`, `${JSON.stringify(windDoc(result, now, forecast?.generatedAt ?? null))}\n`);
    renameSync(`${paths.live}.tmp`, paths.live);
    log("wind: wrote public/wind.json");
  } else log("wind: count only, nothing written");

  if (summary) {
    const head = lines.filter((l) => !/^\S+ \d{4}-\d\d-\d\d \S+$/.test(l) && !l.startsWith("one page only:"));
    appendFileSync(summary, `### Wind\n\n\`\`\`\n${head.join("\n")}\n\`\`\`\n`);
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = run(process.argv.slice(2));
