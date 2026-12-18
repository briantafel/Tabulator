import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recover, recoverWindows } from "../scripts/archive/wind-eccc-recover.js";

const H = 3600e3, FROM = Date.parse("2026-12-01T00:00:00Z");
const RESORT = { id: "cypress", region: "Canada", nws: [49.39, -123.2] };
let seq = 0;
const feat = (end) => ({ id: `f${seq++}`, geometry: { coordinates: [-123.2, 49.39, 900] }, properties: { "msc_id-value": "s1", "stn_nam-value": "CYPRESS", "date_tm-value": end,
  avg_wnd_spd_10m_pst10mts: 10, "avg_wnd_spd_10m_pst10mts-uom": "km/h" } });
const res = (features, extra = {}) => ({ ok: true, status: 200, text: async () => JSON.stringify({ features, ...extra }), headers: new Headers() });
async function run(handler, { hours = 6, windowH = 2 } = {}) {
  const rawDir = await mkdtemp(join(tmpdir(), "rec-")), rows = [], calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u) => { calls.push(String(u)); const r = handler(String(u)); if (r instanceof Error) throw r; return r; };
  try {
    const out = await recover({ resorts: [RESORT], fromMs: FROM, toMs: FROM + hours * H, windowH, sink: { write: (r) => rows.push(r) }, rawDir, fetchedAt: "2026-12-18T12:00:00Z", runId: "r", log() {}, net: { sleep: async () => {}, rand: () => 0 }, pause: 0 });
    return { out, rows, calls };
  } finally { globalThis.fetch = real; }
}
const at = (u) => { const [a] = decodeURIComponent(u.match(/datetime=([^&]+)/)[1]).split("/"); return Date.parse(a); };

test("windows tile the range exactly", () => {
  const w = recoverWindows(FROM, FROM + 5 * H, 2);
  assert.deepEqual(w.map(([a, b]) => [(a - FROM) / H, (b - FROM) / H]), [[0, 2], [2, 4], [4, 5]]);
});

test("each window is fetched and its rows written once, even when a window repeats an observation", async () => {
  const { out, rows, calls } = await run((u) => res([feat(new Date(at(u) + 3600e3).toISOString()), feat(new Date(at(u) + 3600e3).toISOString())]));
  assert.equal(calls.length, 3);
  assert.equal(out.failures.length, 0);
  assert.equal(rows.filter((r) => r.variable === "wind_speed_mean").length, 3);   // same station + same time twice per window -> once
});

test("a full window is split so nothing is cut off", async () => {
  const span = (u) => { const [a, b] = decodeURIComponent(u.match(/datetime=([^&]+)/)[1]).split("/").map(Date.parse); return b - a; };
  const { out, calls, rows } = await run((u) => (span(u) > 1.5 * H ? res(Array.from({ length: 2000 }, () => feat("2026-12-01T00:30:00Z"))) : res([feat("2026-12-01T00:30:00Z"), feat("2026-12-01T01:30:00Z")])), { hours: 2 });
  assert.equal(calls.length, 3);                       // 2 h full -> two 1 h halves
  assert.equal(out.perResort.cypress.splits, 1);
  assert.equal(out.failures.length, 0);
  assert.ok(rows.length > 0);
});

test("a window that fails, or comes back empty, is listed loudly with resort and range; others are still recovered", async () => {
  let i = 0;
  const { out, rows } = await run(() => { i++; if (i === 1) return new TypeError("fetch failed"); if (i <= 4) return new TypeError("fetch failed"); if (i === 5) return res([]); return res([feat("2026-12-01T05:00:00Z")]); });
  assert.equal(out.failures.length, 2);
  assert.match(out.failures[0], /cypress 2026-12-01T00:00:00Z\/2026-12-01T02:00:00Z: network/);
  assert.match(out.failures[1], /zero items .* not recovered/);
  assert.equal(rows.filter((r) => r.variable === "wind_speed_mean").length, 1);   // the one covered window; nothing invented for the others
});
