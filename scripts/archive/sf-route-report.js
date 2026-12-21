#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * The relay trial's numbers (2026-12-21; plan: claude/plan-snowforecast-relay-trial-2026-12-21.md).
 *
 *   node scripts/archive/sf-route-report.js <folder of runs/*.json manifests> [--since YYYY-MM-DD]
 *
 * Reads the archive run manifests (R2 runs/<runId>.json) and prints, per route, how often the paid source refused the
 * FIRST page of an attempt (refusals are all or nothing, so the first page is the attempt's outcome), plus the paired
 * table from "trial" runs, where both routes asked the same first page in the same minute.
 * Also: routeSummary(), the few lines collect.js adds to the Collect step summary. Never names the paid source, never
 * prints a secret (none is in the manifest).
 * ------------------------------------------------------------------ */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DENIED = new Set([401, 403]);
export const PAID = "snow-forecast";

/** Per measured route in one manifest: [{ route, firstStatus, refused, source }]. `source`: "route" (a manifest written
 *  with the route record) or "inferred" (an older manifest: direct, refused = attempt.status "refused"). A route whose
 *  first answer was a relay error or a network fault is not a measurement of the site and is left out (counted apart). */
export function routeOutcomes(manifest) {
  const a = manifest?.sources?.[PAID]?.attempt;
  if (!a) return { outcomes: [], notMeasured: [] };
  if (!a.route) {
    if (!["ok", "partial", "failed", "refused"].includes(a.status) || !a.pagesTried) return { outcomes: [], notMeasured: [] };
    return { outcomes: [{ route: "direct", firstStatus: null, refused: a.status === "refused", source: "inferred" }], notMeasured: [] };
  }
  const outcomes = [], notMeasured = [];
  for (const [route, st] of Object.entries(a.route.firstPage ?? {})) {
    if (typeof st === "number") outcomes.push({ route, firstStatus: st, refused: DENIED.has(st), source: "route" });
    else notMeasured.push({ route, firstStatus: st });
  }
  return { outcomes, notMeasured, mode: a.route.mode };
}

/* Exact two-sided McNemar test on the discordant pairs (b, c): a binomial test with p = 1/2. */
export function mcnemarExact(b, c) {
  const n = b + c;
  if (!n) return 1;
  const k = Math.min(b, c);
  let tail = 0, coef = 1;   // C(n, 0)
  for (let i = 0; i <= k; i++) { if (i) coef = (coef * (n - i + 1)) / i; tail += coef; }
  return Math.min(1, (2 * tail) / 2 ** n);
}

export function refusalTable(manifests, { since } = {}) {
  const per = {}, paired = { bothOk: 0, relayOnlyRefused: 0, directOnlyRefused: 0, bothRefused: 0 }, notMeasured = {};
  for (const m of manifests) {
    if (since && String(m.fetchedAt ?? m.runId ?? "").slice(0, 10) < since) continue;
    const { outcomes, notMeasured: nm } = routeOutcomes(m);
    for (const o of outcomes) {
      const key = o.source === "inferred" ? "direct (older manifests, inferred)" : o.route;
      per[key] ??= { attempts: 0, refused: 0 };
      per[key].attempts++; if (o.refused) per[key].refused++;
    }
    for (const x of nm) notMeasured[x.route] = (notMeasured[x.route] ?? 0) + 1;
    const r = outcomes.find((o) => o.route === "relay" && o.source === "route"), d = outcomes.find((o) => o.route === "direct" && o.source === "route");
    if (r && d) {
      if (!r.refused && !d.refused) paired.bothOk++;
      else if (r.refused && d.refused) paired.bothRefused++;
      else if (r.refused) paired.relayOnlyRefused++;
      else paired.directOnlyRefused++;
    }
  }
  const pairs = paired.bothOk + paired.relayOnlyRefused + paired.directOnlyRefused + paired.bothRefused;
  return { per, paired: { ...paired, pairs, mcnemarP: mcnemarExact(paired.relayOnlyRefused, paired.directOnlyRefused) }, notMeasured };
}

export function formatTable({ per, paired, notMeasured }) {
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
  const lines = ["| route | attempts measured | first page refused | rate |", "|---|---|---|---|"];
  for (const [k, v] of Object.entries(per)) lines.push(`| ${k} | ${v.attempts} | ${v.refused} | ${pct(v.refused, v.attempts)} |`);
  lines.push("", `Paired (trial runs, same page, same minute): ${paired.pairs} pairs — both ok ${paired.bothOk}, only relay refused ${paired.relayOnlyRefused}, only direct refused ${paired.directOnlyRefused}, both refused ${paired.bothRefused}. Exact McNemar p = ${paired.mcnemarP.toFixed(4)}.`);
  const nm = Object.entries(notMeasured);
  if (nm.length) lines.push(`Not a measurement of the site (relay error or network fault on the first page): ${nm.map(([r, n]) => `${r} ${n}`).join(", ")}.`);
  return lines.join("\n");
}

/** The Collect step summary lines for the route. Paid source never named; no secret is available here. */
export function routeSummary({ route, attempt }) {
  const lines = ["", "### Paid source: network route", "", `- switch: \`${route.requested}\` → route used this run: **${route.mode}**`];
  if (route.problem) lines.push(`- **PROBLEM:** ${String(route.problem).replace(/snow[\s_-]*forecast/gi, "paid source")}`);
  if (!attempt) { lines.push("- no attempt recorded (the source did not run or was killed)"); return lines.join("\n") + "\n"; }
  const r = attempt.route ?? {};
  const fp = Object.entries(r.firstPage ?? {}).map(([k, v]) => `${k} ${v ?? "none"}`).join(", ") || "none";
  lines.push(`- first page: ${fp}`, `- outcome: ${attempt.status}, ${attempt.pagesOk}/${attempt.pagesTotal} pages${attempt.requests != null ? `, ${attempt.requests} requests` : ""}`);
  if (r.used) lines.push(`- pages served by: ${r.used.join(", ") || "none"}`);
  for (const [k, v] of Object.entries(r.perRoute ?? {})) {
    if (!v.requests) continue;
    lines.push(`- ${k}: ${v.pagesOk} ok of ${v.requests} requests; statuses ${JSON.stringify(v.httpStatuses)}${v.setAside ? `; SET ASIDE: ${v.setAside}` : ""}${v.colos ? `; Cloudflare colo ${v.colos.join(", ")}` : ""}${v.upstreamServers ? `; answered by ${v.upstreamServers.join(", ")}` : ""}`);
  }
  const ref = r.refusals ?? [];
  lines.push(`- refusals (HTTP 401/403): ${ref.length ? ref.map((x) => `${x.route} ${x.status} on page ${x.page}`).join("; ") : "none"}`);
  return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const dir = process.argv[2];
  if (!dir) { console.error("usage: sf-route-report.js <folder of run manifests> [--since YYYY-MM-DD]"); process.exit(2); }
  const i = process.argv.indexOf("--since");
  const since = i > 0 ? process.argv[i + 1] : undefined;
  const manifests = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try { manifests.push(JSON.parse(readFileSync(join(dir, f), "utf8"))); }
    catch (e) { console.error(`skipping ${f}: ${e.message}`); }
  }
  console.log(formatTable(refusalTable(manifests, { since })));
}
