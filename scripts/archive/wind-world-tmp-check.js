// temporary: every pair of GeoSphere ids at one position near a resort, compared hour by hour
import { NETWORKS, makeHttp, worldResorts } from "./wind-world.js";
import { coordsOf } from "./common.js";
import { km } from "./wind-obs.js";
const http = makeHttp({ cacheDir: "/tmp/cache" });
const resorts = worldResorts();
const meta = await http.json("https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1h/metadata");
const near = meta.stations.filter((s) => s.is_active && resorts.some((r) => km(coordsOf(r), [+s.lat, +s.lon]) <= 40));
const pairs = [];
for (let i = 0; i < near.length; i++) for (let k = i + 1; k < near.length; k++) if (km([+near[i].lat, +near[i].lon], [+near[k].lat, +near[k].lon]) < 0.3) pairs.push([String(near[i].id), String(near[k].id), near[i].name]);
console.log("== pairs at one position:", pairs.length);
for (const [a, b, name] of pairs) {
  const out = [];
  for (const [from, to] of [["2022-01-01", "2022-02-01"], ["2026-11-01", "2026-12-01"]]) {
    const got = await NETWORKS.gsa.fetch([{ id: a, station_id: a }, { id: b, station_id: b }], { http, now: Date.now(), fetchedAt: "f", runId: "c", fromMs: Date.parse(from), toMs: Date.parse(to) });
    const pick = (id) => new Map(got.rows.filter((r) => r.station_id === id && r.variable === "wind_speed_mean").map((r) => [r.valid_end, r.value]));
    const A = pick(a), B = pick(b), both = [...A.keys()].filter((t) => B.has(t));
    out.push(`${from.slice(0, 7)} n=${A.size}/${B.size} identical=${both.length ? Math.round((100 * both.filter((t) => A.get(t) === B.get(t)).length) / both.length) : "-"}%`);
  }
  console.log(a, b, name, out.join(" | "));
}
