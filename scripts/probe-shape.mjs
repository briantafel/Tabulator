// TEMPORARY (claude/reports-shape): print the structure of two OnTheSnow pages, values masked. Removed before handover.
import { flightRows } from "./parse-reports.js";
const UA = "Tabulator/1.0 (personal ski-trip planner; low volume; one-off probe)";
const KEY = /report|review|recent|depth|summit|updatedAt/i;
const mask = (v, d = 0) => {
  if (typeof v === "string") return /^\$|^\d{4}-\d\d-\d\d/.test(v) ? v.slice(0, 30) : `str(${v.length})`;
  if (Array.isArray(v)) return d > 4 ? `[${v.length}]` : v.length ? [mask(v[0], d + 1), `..len ${v.length}`] : [];
  if (v && typeof v === "object") return d > 4 ? "{..}" : Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, x]) => [k, mask(x, d + 1)]));
  return v;
};
for (const kind of ["ski-report-reviews", "skireport"]) {
  const res = await fetch(`https://www.onthesnow.com/utah/snowbird/${kind}`, { headers: { "User-Agent": UA, "Accept-Language": "en" } });
  const html = await res.text();
  console.log(`\n=== ${kind} status=${res.status} bytes=${html.length} NEXT_DATA=${html.includes("__NEXT_DATA__")} pushes=${html.split("self.__next_f.push").length - 1}`);
  console.log("title:", /<title>([^<]*)/.exec(html)?.[1]);
  let stream = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[\d+,("(?:[^"\\]|\\.)*")\]\)/g)) stream += JSON.parse(m[1]);
  console.log("stream chars", stream.length);
  for (const k of ["reportsList", "resortReports", '"recent"', '"depths"', "recentLastModified", '"reviews', "snowReport", "__PRELOADED", "application/ld+json", "/api/"]) {
    const n = stream.split(k).length - 1, h = html.split(k).length - 1;
    let at = stream.indexOf(k);
    console.log(`key ${k}: stream=${n} html=${h}`);
    if (n) console.log("   ctx:", JSON.stringify(stream.slice(Math.max(0, at - 80), at + 160).replace(/"(body|title|name|translated)":"[^"]*"/g, '"$1":"…"')));
  }
  const rows = flightRows(html) ?? new Map();
  let shown = 0;
  const walk = (v, path, d) => {
    if (!v || typeof v !== "object" || shown > 14 || d > 25) return;
    const keys = Array.isArray(v) ? [] : Object.keys(v);
    if (keys.some((k) => KEY.test(k))) { shown++; console.log(path, JSON.stringify(mask(v)).slice(0, 1500)); return; }
    for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, d + 1);
  };
  for (const [id, v] of rows) walk(v, id, 0);
  console.log("rows parsed", rows.size);
  await new Promise((r) => setTimeout(r, 1500));
}
