#!/usr/bin/env node
/* Fourth one-off, read-only probe (2026-12-23): JMA's official CSV download service (obsdl) and GHCNh row details. */
import { sleep, UA } from "./common.js";
const J = "https://www.data.jma.go.jp/risk/obsdl";
let cookie = "";
async function req(url, body) {
  await sleep(2000);
  const res = await fetch(url, { method: body ? "POST" : "GET", body: body ? new URLSearchParams(body) : undefined, headers: { "User-Agent": UA, ...(cookie ? { Cookie: cookie } : {}) }, signal: AbortSignal.timeout(90000) });
  const set = res.headers.getSetCookie?.() ?? []; if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, type: res.headers.get("content-type"), utf: buf.toString("utf8"), sjis: new TextDecoder("shift_jis").decode(buf) };
}
const idx = await req(`${J}/index.php`);
const sid = idx.utf.match(/id="sid"[^>]*value="([^"]*)"/)?.[1] ?? idx.utf.match(/value="([^"]*)"[^>]*id="sid"/)?.[1];
console.log("index", idx.status, "cookie", !!cookie, "sid", !!sid, idx.utf.match(/[^<>]{0,100}(プログラム|自動|ロボット|スクレイピング)[^<>]{0,100}/g));
for (const pd of ["48", "16"]) {
  const s = await req(`${J}/top/station`, { pd });
  const items = [...s.utf.matchAll(/<div[^>]*class="station"[^>]*title="([^"]*)"[\s\S]*?name="stid"[^>]*value="([^"]*)"[\s\S]*?name="stname"[^>]*value="([^"]*)"/g)];
  console.log("station", pd, s.status, s.utf.length, items.length);
  console.log(s.utf.slice(s.utf.indexOf('class="station'), s.utf.indexOf('class="station') + 900));
}
const body = { stationNumList: JSON.stringify(["a0414"]), aggrgPeriod: "9", elementNumList: JSON.stringify([["301", ""]]), interAnnualType: "1", ymdList: JSON.stringify(["2025", "2025", "1", "1", "10", "11"]),
  optionNumList: "[]", downloadFlag: "true", rmkFlag: "1", disconnectFlag: "1", youbiFlag: "0", fukenFlag: "0", kijiFlag: "0", huukouFlag: "0", csvFlag: "1", jikantaiFlag: "0", jikantaiList: "[1,24]", ymdLiteral: "1", PHPSESSID: sid ?? "" };
const d = await req(`${J}/show/table`, body);
console.log("table", d.status, d.type, d.buf.length); console.log(d.sjis.slice(0, 1800));
const GH = "https://www.ncei.noaa.gov/oa/global-historical-climatology-network/hourly/access/by-year";
for (const [id, y] of [["NON0SN25115", 2023], ["GGI0000UGMS", 2025], ["CIM00085545", 2025], ["GGM00037492", 2023], ["JAM00047433", 2025]]) {
  const r = await req(`${GH}/${y}/psv/GHCNh_${id}_${y}.psv`);
  const L = r.utf.trim().split("\n"), H = L[0].split("|"), show = H.map((h, i) => [h, i]).filter(([h]) => /^(DATE|wind_)/.test(h));
  const w = L.slice(1).filter((l) => l.split("|")[H.indexOf("wind_speed")]);
  console.log("\n", id, y, r.status, "rows", L.length - 1, "wind", w.length, "gust", L.slice(1).filter((l) => l.split("|")[H.indexOf("wind_gust")]).length);
  for (const l of [w[0], w[1], w[Math.floor(w.length / 2)], L.slice(1).find((l) => l.split("|")[H.indexOf("wind_gust")])]) if (l) { const c = l.split("|"); console.log("  ", show.map(([h, i]) => (c[i] ? `${h}=${c[i]}` : "")).filter(Boolean).join(" ")); }
  const q = {}; for (const l of w) { const c = l.split("|"); const k = `${c[H.indexOf("wind_speed_Quality_Code")]}/${c[H.indexOf("wind_speed_Source_Code")]}/${c[H.indexOf("wind_speed_Report_Type")]}/${c[H.indexOf("wind_speed_Measurement_Code")]}`; q[k] = (q[k] ?? 0) + 1; }
  console.log("  quality/source/report/measure", JSON.stringify(q).slice(0, 600));
}
