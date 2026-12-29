import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recover, recoverWindows, planRange, parseDay, parseEnd, summaryText, END_LAG_H } from "../scripts/archive/wind-eccc-recover.js";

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
  assert.equal(calls.length, 4);                       // 1 retention probe + 3 windows
  assert.equal(out.failures.length, 0);
  assert.equal(rows.filter((r) => r.variable === "wind_speed_mean").length, 3);   // same station + same time twice per window -> once
});

test("a full window is split so nothing is cut off", async () => {
  const span = (u) => { const [a, b] = decodeURIComponent(u.match(/datetime=([^&]+)/)[1]).split("/").map(Date.parse); return b - a; };
  const { out, calls, rows } = await run((u) => (span(u) > 1.5 * H ? res(Array.from({ length: 2000 }, () => feat("2026-12-01T00:30:00Z"))) : res([feat("2026-12-01T00:30:00Z"), feat("2026-12-01T01:30:00Z")])), { hours: 2 });
  assert.equal(calls.length, 4);                       // probe, then 2 h full -> two 1 h halves
  assert.equal(out.perResort.cypress.splits, 1);
  assert.equal(out.failures.length, 0);
  assert.ok(rows.length > 0);
});

test("a window that fails, or comes back empty, is listed loudly with resort and range; others are still recovered", async () => {
  let i = 0;
  const { out, rows } = await run(() => { i++; if (i === 1) return res([feat("2026-12-01T01:00:00Z")]); if (i <= 4) return new TypeError("fetch failed"); if (i === 5) return res([]); return res([feat("2026-12-01T05:00:00Z")]); });
  assert.equal(out.failures.length, 2);
  assert.match(out.failures[0], /cypress 2026-12-01T00:00:00Z\/2026-12-01T02:00:00Z: network/);
  assert.match(out.failures[1], /zero items .* not recovered/);
  assert.equal(rows.filter((r) => r.variable === "wind_speed_mean").length, 1);   // the one covered window; nothing invented for the others
});

test("inputs are validated: real ISO dates, start before end, end capped before now, old start warned", () => {
  const now = Date.parse("2026-12-18T12:30:00Z");
  assert.throws(() => parseDay("start", "2026-13-01"), /real YYYY-MM-DD/);
  assert.throws(() => parseDay("start", "2026-12-18; rm -rf /"), /real YYYY-MM-DD/);
  assert.throws(() => planRange({ start: "2026-12-19", end: "2026-12-18", nowMs: now }), /not before end/);
  // the plan's own printed end must be accepted by the Recover step (this failed every live dispatch)
  const planned = planRange({ start: "2026-11-23", end: "", nowMs: now });
  const again = planRange({ start: "2026-11-23", end: new Date(planned.toMs).toISOString().replace(".000Z", "Z"), nowMs: now });
  assert.equal(again.toMs, planned.toMs);
  assert.throws(() => parseEnd("2026-12-18T05:30:00Z"), /real YYYY-MM-DD/);
  assert.throws(() => parseEnd("2026-12-18T05:00:00Z; rm -rf /"), /real YYYY-MM-DD/);
  const p = planRange({ start: "2026-11-23", end: "", nowMs: now });
  assert.equal(p.toMs, Date.parse("2026-12-18T04:00:00Z"));          // 12:30 - 8 h, on the hour
  assert.ok(p.toMs <= now - END_LAG_H * H);
  const q = planRange({ start: "2026-11-23", end: "2026-12-30", nowMs: now });
  assert.equal(q.capped, true); assert.equal(q.toMs, p.toMs);
  assert.deepEqual(p.months, ["2026-11", "2026-12"]);                // fetched-month partitions: start month through the current month
  assert.equal(planRange({ start: "2026-10-01", end: "", nowMs: now }).warnings.length, 1);
  assert.deepEqual(planRange({ start: "2026-11-30", end: "", nowMs: Date.parse("2027-01-02T00:00:00Z") }).months, ["2026-11", "2026-12", "2027-01"]);
});

test("a start older than SWOB retention names the unrecoverable range (zero items) and still recovers the rest; not a fetch failure", async () => {
  const edge = FROM + 12 * H;   // SWOB holds data from here on
  const { out, rows } = await run((u) => { const t = at(u); return t < edge ? res([]) : res([feat(new Date(t + 3600e3).toISOString())]); }, { hours: 24 });
  assert.ok(out.failures.some((f) => /UNRECOVERABLE: SWOB no longer holds 2026-12-01T00:00:00Z\/2026-12-01T12:00:00Z .*retention/.test(f)));
  assert.equal(out.perResort.cypress.unrecoverable[1], "2026-12-01T12:00:00Z");
  assert.ok(rows.length > 0);
  assert.equal(out.failures.filter((f) => /zero items for a box/.test(f)).length, 0);
});

test("everything older than retention: one UNRECOVERABLE line, nothing written; a failing probe is reported as a fetch problem instead", async () => {
  let r = await run(() => res([]), { hours: 24 });
  assert.equal(r.out.failures.length, 1); assert.match(r.out.failures[0], /UNRECOVERABLE: SWOB holds nothing/); assert.equal(r.rows.length, 0);
  r = await run(() => new TypeError("fetch failed"), { hours: 6 });
  assert.match(r.out.failures[0], /could not tell what SWOB still holds/); assert.doesNotMatch(r.out.failures[0], /UNRECOVERABLE/);
});

test("a feature whose extra (partner/gust) fields throw keeps its base rows, is warned and counted, and does not fail the window; missing is never zero", async () => {
  const bad = (end) => { const f = feat(end); f.properties.max_wnd_gst_spd_10m = 9999; f.properties["max_wnd_gst_spd_10m-uom"] = "km/h"; return f; };   // implausible speed: swobExtraRows throws
  const good = (end) => { const f = feat(end); f.properties.max_wnd_gst_spd_10m = 40; f.properties["max_wnd_gst_spd_10m-uom"] = "km/h"; return f; };
  const { out, rows } = await run((u) => res([bad(new Date(at(u) + 1800e3).toISOString()), good(new Date(at(u) + 3600e3).toISOString())]), { hours: 2 });
  assert.equal(out.failures.length, 0);                                   // the window is NOT failed
  assert.equal(out.perResort.cypress.ok, 1);
  assert.equal(out.extraFails, 1);
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /cypress 2026-12-01T00:00:00Z\/2026-12-01T02:00:00Z feature .*implausible/);
  assert.equal(rows.filter((r) => r.variable === "wind_speed_mean").length, 2);        // base 10-minute rows of both features kept
  const gust = rows.filter((r) => r.variable === "wind_gust_true_10m");
  assert.equal(gust.length, 1);                                           // only the readable feature; nothing written (and no zero) for the bad one
  assert.equal(gust[0].value, 40);
  assert.ok(rows.every((r) => r.value !== 0 && r.value !== null));
});

test("a dropped impossible reading is in the run summary even when no partner fields failed", async () => {
  const { out } = await run((u) => { const f = feat(new Date(at(u) + 1800e3).toISOString()); f.properties.avg_wnd_spd_10m_pst10mts = -0.1; return res([f]); }, { hours: 2 });
  assert.equal(out.extraFails, 0);
  assert.equal(out.rejected.length, 1);
  const text = summaryText(out, { fromMs: FROM, toMs: FROM + 2 * H, ids: ["cypress"] });
  assert.match(text, /1 impossible reading\(s\) dropped/);
  assert.match(text, /implausible wind_speed_mean -0\.1/);
  assert.doesNotMatch(text, /partner\/gust fields/);
});
