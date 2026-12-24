// TEMPORARY (claude/reports-shape): run the fixed parsers on a few live pages and print counts and checks. Removed before handover.
import { readFileSync } from "node:fs";
import { parseReportsPage } from "./parse-reports.js";
import { skireportToRows } from "./archive/onthesnow.js";
const UA = "Tabulator/1.0 (personal ski-trip planner; low volume; one-off probe)";
const all = JSON.parse(readFileSync("src/data/resorts.json", "utf8")).resorts;
for (const id of ["snowbird", "red-mountain"]) {
  const r = all.find((x) => x.id === id);
  for (const kind of ["ski-report-reviews", "skireport"]) {
    const res = await fetch(`https://www.onthesnow.com/${r.otsPath}/${kind}`, { headers: { "User-Agent": UA, "Accept-Language": "en" } });
    const html = await res.text();
    console.log(`=== ${id} ${kind} status=${res.status} bytes=${html.length}`);
    try {
      if (kind === "skireport") {
        const rows = skireportToRows(html, { resort: r, fetchedAt: new Date().toISOString(), runId: "probe" });
        const c = {};
        for (const x of rows) c[`${x.kind}/${x.variable}`] = (c[`${x.kind}/${x.variable}`] ?? 0) + 1;
        console.log(JSON.stringify(c), "issued", rows.find((x) => x.issued_at)?.issued_at);
        console.log("daily", rows.filter((x) => x.variable === "reported_daily_snow").map((x) => `${x.valid_start.slice(0, 10)}=${x.value}`).join(" "));
      } else {
        const { total, reports } = parseReportsPage(html, { resortId: id });
        console.log(`reports ${reports.length} of ${total}; dates ${reports.map((x) => x.at.slice(0, 10)).join(",")}; text lengths ${reports.map((x) => x.text.length)}; ref-like ${reports.filter((x) => /^\$[0-9a-f]+/.test(x.text)).length}; authors ${reports.filter((x) => x.author).length}; photos ${reports.filter((x) => x.photo).length}`);
      }
    } catch (e) { console.log("PARSE FAILED", e.message); }
    await new Promise((s) => setTimeout(s, 1500));
  }
}
