/* Second summit pass (read-only): a station that answers can still send only zeros (rimed or dead sensor). For each
 * close, high station of pass one that carried a wind or gust value, read up to 500 observations (about 7 days kept)
 * and count real speeds. Then one request without a state filter for the CAIC ids to show how NWS answers them. */
import { UA, sleep } from "./common.js";
const IDS = "AMB ALT CLN HDP ATB IFF PKC PCT PCLML PCM04 PCM05 PCM06 PC056 BRW EMPUT MBY DVP DVO G8159 SB2 OGP SBBWK SBT15 SNI UTPW3 UTPWD UTPOW JHS JHSSR JHR JHRV JHBRG GTFM BIGMS SVB SVB1H SIBSV SUMAM BMTSV SCTAM RHTAM SQWC1 MTH01 MTH02 MTH03 MTH07 MTH08 MTH11 MTH12 MTH16 MTH20 MTH23 MPRJN 011PG PG959 SLIDE STORM KC07 KCCU KCPW HMDC1 CPLC1 STS46 LIB04".split(" ");
let failed = 0;
for (const id of IDS) {
  let j = null;
  for (let i = 1; i <= 4 && !j; i++) {
    try {
      const r = await fetch(`https://api.weather.gov/stations/${id}/observations?limit=500`, { headers: { "User-Agent": UA, Accept: "application/geo+json" }, signal: AbortSignal.timeout(60000) });
      if (r.ok) j = await r.json(); else { console.log(`  wait ${10 * i} s: HTTP ${r.status} ${id}`); if (r.status === 401 || r.status === 403) break; await sleep(10000 * i); }
    } catch (e) { console.log(`  wait ${10 * i} s: ${e.cause?.code ?? e.message} ${id}`); await sleep(10000 * i); }
  }
  if (!j) { failed++; console.log(`FAILED ${id}`); continue; }
  const f = j.features ?? [], val = (k) => f.map((x) => x.properties[k]?.value).filter((v) => v != null);
  const w = val("windSpeed"), g = val("windGust");
  console.log(`P ${JSON.stringify({ id, n: f.length, wind: w.length, windNonzero: w.filter((v) => v > 0).length, maxWind: w.length ? +Math.max(...w).toFixed(0) : null,
    gust: g.length, gustNonzero: g.filter((v) => v > 0).length, maxGust: g.length ? +Math.max(...g).toFixed(0) : null, latest: f[0]?.properties.timestamp ?? null, oldest: f.at(-1)?.properties.timestamp ?? null,
    unit: f.find((x) => x.properties.windSpeed)?.properties.windSpeed.unitCode ?? null })}`);
  await sleep(300);
}
console.log(`done: ${IDS.length} ids, ${failed} failed`);
if (failed) process.exitCode = 1;
