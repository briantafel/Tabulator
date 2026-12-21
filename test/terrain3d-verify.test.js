import test from "node:test";
import assert from "node:assert/strict";
import { thresholdScores, biasStats, leadBucket, denverHourToUtc, observedNewSnowCm, buildReport, zoned } from "../scripts/terrain3d/verify-lib.js";

test("threshold scores count hits, misses, false alarms and correct rejections", () => {
  const s = thresholdScores([{ f: 6, o: 7 }, { f: 0, o: 0 }, { f: 3, o: 0 }, { f: 0, o: 9 }, { f: 8, o: 0 }], 5);
  assert.deepEqual([s.hits, s.misses, s.falseAlarms, s.correctRejects], [1, 1, 1, 2]);
  assert.equal(s.csi, 0.333); assert.equal(s.far, 0.5); assert.equal(s.pod, 0.5);
});
test("missing values are dropped, never scored as zero", () => {
  const s = thresholdScores([{ f: null, o: 9 }, { f: 9, o: undefined }, { f: 6, o: 6 }], 5);
  assert.equal(s.n, 1); assert.equal(s.hits, 1);
  assert.equal(biasStats([{ f: NaN, o: 1 }]).n, 0);
});
test("few samples are flagged", () => { assert.equal(thresholdScores([{ f: 1, o: 1 }], 1).tooFew, true); });
test("no events gives null rates, not 0 or NaN", () => { const s = thresholdScores([{ f: 0, o: 0 }], 5); assert.equal(s.pod, null); assert.equal(s.csi, null); });
test("bias is forecast minus observed", () => { const b = biasStats([{ f: 3, o: 1 }, { f: 1, o: 1 }]); assert.equal(b.bias, 1); assert.equal(b.mae, 1); });
test("lead buckets", () => { assert.equal(leadBucket(0), "0-3h"); assert.equal(leadBucket(5), "3-6h"); assert.equal(leadBucket(11), "6-12h"); assert.equal(leadBucket(23), "12-24h"); assert.equal(leadBucket(-1), null); });
test("Denver hour to UTC handles winter and summer", () => {
  assert.equal(denverHourToUtc("2026-12-21", 9), "2026-12-21T16:00:00.000Z");
  assert.equal(denverHourToUtc("2026-07-01", 9), "2026-07-01T15:00:00.000Z");
  assert.deepEqual(zoned("2026-12-21T16:30:00Z"), { date: "2026-12-21", hour: 9 });
});
test("observed new snow needs both days and never goes negative", () => {
  assert.equal(observedNewSnowCm({ "2026-12-20": 100, "2026-12-21": 110 }, "2026-12-21"), 10);
  assert.equal(observedNewSnowCm({ "2026-12-20": 100, "2026-12-21": 95 }, "2026-12-21"), 0);
  assert.equal(observedNewSnowCm({ "2026-12-21": 110 }, "2026-12-21"), null);
});
test("report scores snow by issue time and temperature by lead, and says wind is unchecked", () => {
  const t = Array(24).fill(23);
  const issued = [{ date: "2026-12-21", generatedAt: "2026-12-21T14:00:00Z", snowCm: 6, hourly: { tempF: t } }];
  const obs = { depthCm: { "2026-12-20": 100, "2026-12-21": 107 }, tempC: { [denverHourToUtc("2026-12-21", 9)]: -5, [denverHourToUtc("2026-12-21", 12)]: -3 } };
  const r = buildReport(issued, obs);
  assert.equal(r.daysScored, 1);
  assert.equal(r.snow["issued 6am-noon"].byThreshold.find((x) => x.thr === 5).hits, 1);
  assert.equal(r.temperatureC["0-3h"].n, 1); assert.equal(r.temperatureC["3-6h"].n, 1);
  assert.equal(r.wind.checked, false);
});
