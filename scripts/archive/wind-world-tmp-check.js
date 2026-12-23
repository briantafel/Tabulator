// temporary: print both listings of the same French sites side by side, to fix the clock of the Météo-France files
import { NETWORKS, loadStations, makeHttp } from "./wind-world.js";
const list = loadStations(), http = makeHttp({ cacheDir: "/tmp/cache" });
const ctx = { http, now: Date.now(), fetchedAt: new Date().toISOString(), runId: "check", fromMs: Date.parse("2025-01-01"), toMs: Date.parse("2025-02-01") };
for (const [ia, ib] of [["73257400", "FRM00007889"], ["74056417", "FRM00007470"], ["38567407", "FRM00007902"]]) {
  const a = list.find((s) => s.net === "mf" && s.id === ia);
  if (!a) continue;
  const ra = (await NETWORKS.mf.fetch([a], ctx)).rows, rb = (await NETWORKS.ghcnh.fetch([{ net: "ghcnh", id: ib, station_id: `ghcnh:${ib}` }], ctx)).rows;
  const sp = (rows) => rows.filter((r) => r.variable === "wind_speed_mean").map((r) => `${r.valid_end.slice(5, 16)}=${r.value}`);
  console.log(ia, "mf count", sp(ra).length, "first", sp(ra).slice(0, 30).join(" "));
  console.log(ib, "ghcnh count", sp(rb).length, "first", sp(rb).slice(0, 30).join(" "));
}
