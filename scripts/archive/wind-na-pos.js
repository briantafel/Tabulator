/* One-off, read-only: IEM and NWS position and height of every listed station (writes nothing). */
import { readFileSync } from "node:fs";
import { UA, sleep } from "./common.js";
const file = JSON.parse(readFileSync("src/data/wind-stations.json", "utf8"));
const all = new Map();
for (const list of [file.nws, file.iem]) for (const ss of Object.values(list)) for (const s of ss) all.set(s.id, s);
const ask = async (u) => {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(120000) });
      if (r.status === 404) return { status: 404 };
      if (r.ok) return { status: 200, j: await r.json() };
      if (i >= 5) return { status: r.status };
    } catch (e) { if (i >= 5) return { status: e.cause?.code ?? e.message }; }
    console.log(`  wait ${10 * i} s for ${u}`); await sleep(10000 * i);
  }
};
for (const [id, s] of all) {
  const iemId = s.iem ?? (/^K[A-Z]{3}$/.test(id) ? id.slice(1) : id);
  const a = await ask(`https://mesonet.agron.iastate.edu/api/1/station/${iemId}.json`);
  const b = await ask(`https://api.weather.gov/stations/${id}`);
  const iem = (a.j?.data ?? []).filter((x) => /_(ASOS|AWOS|DCP|RWIS)$/.test(x.network)).map((x) => ({ net: x.network, lat: x.latitude, lon: x.longitude, elev: x.elevation }));
  const c = b.j?.geometry?.coordinates, e = b.j?.properties?.elevation;
  console.log(`POS ${JSON.stringify({ id, listed: s.elev, iemStatus: a.status, iem, nwsStatus: b.status, nws: c ? { lat: c[1], lon: c[0], elev: e?.value, unit: e?.unitCode } : null })}`);
  await sleep(300);
}
