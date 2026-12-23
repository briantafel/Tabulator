#!/usr/bin/env node
/* Seventh one-off, read-only probe: one small hourly wind CSV from JMA's download page, fields as the page itself posts them. */
import { sleep, UA } from "./common.js";
const J = "https://www.data.jma.go.jp/risk/obsdl";
async function ask(label, over) {
  await sleep(3000);
  const body = { stationNumList: '["a0393"]', aggrgPeriod: "9", elementNumList: '[["301",""]]', interAnnualType: "1", ymdList: '["2021","2021","1","1","10","11"]', option: "[]", downloadFlag: "true",
    rmkFlag: "1", disconnectFlag: "1", youbiFlag: "0", fukenFlag: "0", kijiFlag: "0", csvFlag: "1", jikantaiFlag: "0", jikantaiList: "[]", ymdLiteral: "1", ...over };
  const r = await fetch(`${J}/show/table`, { method: "POST", headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body), signal: AbortSignal.timeout(120000) });
  const t = new TextDecoder("shift_jis").decode(await r.arrayBuffer());
  console.log(label, r.status, r.headers.get("content-type"), r.headers.get("content-disposition"), t.length);
  console.log(t.split("\n").slice(0, 12).join("\n"));
}
await ask("two days", {});
await ask("two stations one winter", { stationNumList: '["a0393","a0394"]', ymdList: '["2020","2021","10","5","1","31"]' });
