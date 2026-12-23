#!/usr/bin/env node
/* Sixth one-off, read-only probe: the form fields JMA's CSV download page posts. */
import { sleep, UA } from "./common.js";
const J = "https://www.data.jma.go.jp/risk/obsdl";
const get = async (u) => { await sleep(2000); const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(90000) }); return { status: r.status, t: await r.text() }; };
const idx = await get(`${J}/index.php`);
for (const k of ["sid", "PHPSESSID", "downloadFlag", "stationNumList", "show/table", "elementNumList", "top/element"]) { const i = idx.t.indexOf(k); console.log("INDEX", k, i, i < 0 ? "" : JSON.stringify(idx.t.slice(Math.max(0, i - 200), i + 250))); }
const b = await get(`${J}/web/dist/top.bundle.js`);
console.log("bundle", b.status, b.t.length);
for (const k of ["show/table", "stationNumList", "aggrgPeriod", "elementNumList", "interAnnualFlag", "ymdList", "downloadFlag", "jikantaiList", "PHPSESSID", "top/element", '"sid"', "#sid"]) {
  let i = -1, n = 0;
  while ((i = b.t.indexOf(k, i + 1)) >= 0 && n < 3) { console.log("BUNDLE", k, JSON.stringify(b.t.slice(Math.max(0, i - 250), i + 350))); n++; }
}
const help = await get(`${J}/top/help1.html`);
console.log("help1", help.status, help.t.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 1500));
