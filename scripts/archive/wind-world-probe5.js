#!/usr/bin/env node
/* Fifth one-off, read-only probe: the page structure of JMA's CSV download service. */
import { sleep, UA } from "./common.js";
const J = "https://www.data.jma.go.jp/risk/obsdl";
let cookie = "";
async function req(url, body) {
  await sleep(2000);
  const res = await fetch(url, { method: body ? "POST" : "GET", body: body ? new URLSearchParams(body) : undefined, headers: { "User-Agent": UA, Referer: `${J}/index.php`, ...(cookie ? { Cookie: cookie } : {}) }, signal: AbortSignal.timeout(90000) });
  const set = res.headers.getSetCookie?.() ?? []; if (set.length) cookie = set.map((c) => c.split(";")[0]).join("; ");
  return { status: res.status, utf: await res.text(), set };
}
const idx = await req(`${J}/index.php`);
console.log("cookie names", idx.set.map((c) => c.split("=")[0]));
console.log([...idx.utf.matchAll(/<input[^>]*>/g)].map((m) => m[0]).slice(0, 30).join("\n"));
console.log([...idx.utf.matchAll(/<script[^>]*src="([^"]*)"/g)].map((m) => m[1]).join(" "));
const s = await req(`${J}/top/station`, { pd: "48" });
console.log("station", s.status, s.utf.length); console.log(s.utf.slice(0, 1200)); console.log("..."); const i = s.utf.indexOf("stid"); console.log(s.utf.slice(Math.max(0, i - 900), i + 900));
const el = await req(`${J}/top/element`, { aggrgPeriod: "9" });
console.log("element", el.status, el.utf.length, [...el.utf.matchAll(/id="([^"]*)"[^>]*value="(\d+)"|value="(\d+)"[^>]*id="([^"]*)"/g)].slice(0, 40).map((m) => m.slice(1).filter(Boolean).join("=")).join(" "));
console.log(el.utf.slice(el.utf.indexOf("風"), el.utf.indexOf("風") + 700));
