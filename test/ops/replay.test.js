/* Replays the REAL commit history (test/ops/fixtures/*.jsonl, built by scripts/ops/build-gate-fixtures.mjs from the GitHub
 * REST commit list) through the gate, oldest first, one transition per pair of consecutive commits.
 *
 * The design expected "every historical transition publishes except temps 2026-12-03T05 (54/57 -> warn)". The full history
 * says otherwise, and these tests pin what is TRUE, so any change to the gate's behaviour on real data shows up here:
 *   - temps: 11 partial files (51-55 of 56-57 resorts), all warnings, none held. 12-03T05 is one of them.
 *   - blend-forecast: 9 holds are the file BEFORE modelRuns existed (2026-11-18..21); 9 warnings are files whose model-run
 *     stamps were null (unknown), 2026-11-26..12-03. Nothing since 12-03.
 *   - weather: 2 holds in the development era (a synthetic demo file older than the live one, 2026-08-28; an empty file with
 *     0 resorts and no generatedAt that really shipped, 2026-10-29T02:29).
 *   - projections: 1 hold, a real 10-of-56 file that shipped 2026-11-11 (the carry-forward fix landed that day).
 * Every other transition on every artifact publishes. Fixture sampling is described in test/ops/fixtures/README.md. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { loadConfig, artifactConfig, replay } from "../../scripts/ops/publish-gate.mjs";

const FIX = new URL("./fixtures/", import.meta.url).pathname;
const ARTIFACTS = ["forecast", "weather", "reports", "temps", "blend-forecast", "projections", "projections-dyn", "longrange", "calibration", "editorial", "editorial-ours"];
const ALL = loadConfig();
const lines = (a) => readFileSync(FIX + a + ".jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const run = (a) => replay(artifactConfig(ALL, a), lines(a));
const notPublish = (a) => Object.fromEntries(run(a).filter((r) => r.decision !== "publish").map((r) => [r.sha.slice(0, 8), r.decision]));

const PINNED = {
  forecast: {}, reports: {}, "projections-dyn": {}, longrange: {}, calibration: {}, editorial: {}, "editorial-ours": {},
  weather: { c8b5f452: "hold", "18f55c99": "hold" },
  projections: { f3296287: "hold" },
  temps: { de37a112: "warn", "13bd7caa": "warn", "9540634a": "warn", c70fb9a6: "warn", "3ce2f166": "warn", "533f8b46": "warn", "2b301613": "warn", "60d03836": "warn", "5c1d48bf": "warn", "08f8f675": "warn", "8f30dc39": "warn" },
  "blend-forecast": {
    "08ecdb8e": "hold", fa987485: "hold", e02a79d7: "hold", ae0319ac: "hold", "9d8f7a5b": "hold", dc83a591: "hold", bedcf962: "hold", a0cb7e00: "hold", "51d4a162": "hold",
    "1fe1ad6b": "warn", f62c6f3b: "warn", "941845aa": "warn", a3b7d0ec: "warn", "7e0b940c": "warn", "8d710e37": "warn", f0b5c13e: "warn", f6c3aeac: "warn", "6e389907": "warn",
  },
};

test("fixtures: every replayed artifact has a fixture, newest commit is recent, and no line carries content", () => {
  const files = readdirSync(FIX).filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(".jsonl", "")).sort();
  assert.deepEqual(files, [...ARTIFACTS].sort());
  const ALLOWED = new Set(["kind", "bytes", "topKeys", "stamps", "badStamps", "unknownStamps", "resorts", "ids", "carried", "innerMedian", "nbmOn", "nbmCoverage", "unparsed"]);
  for (const a of ARTIFACTS) {
    const ls = lines(a);
    assert.ok(ls.length >= 29, `${a}: ${ls.length} lines`);
    for (const l of ls) {
      assert.deepEqual(Object.keys(l).sort(), ["at", "metrics", "sha"]);
      for (const k of Object.keys(l.metrics)) assert.ok(ALLOWED.has(k), `${a}: unexpected metric ${k}`);
      assert.match(l.sha, /^[0-9a-f]{40}$/);
    }
    const at = ls.map((l) => Date.parse(l.at));
    assert.deepEqual([...at].sort((x, y) => x - y), at, `${a} is oldest first`);
    assert.ok(Date.parse(ls.at(-1).at) > Date.parse("2026-12-19"), `${a} reaches the present`);
    assert.ok(ls[0].metrics.ids !== undefined || ls[0].metrics.resorts === undefined || ls[0].metrics.resorts === null, `${a}: the first line carries its ids`);
  }
});

for (const a of ARTIFACTS) {
  test(`replay ${a}: the outcome of every historical transition is exactly the pinned one`, () => {
    assert.deepEqual(notPublish(a), PINNED[a]);
  });
}

test("temps 2026-12-03T05 (54 of 57) is a warning, not a hold; no temps file in the history is held", () => {
  const t = run("temps");
  const r = t.find((x) => x.at.startsWith("2026-12-03T05:11"));
  assert.equal(r.decision, "warn");
  assert.match(r.reasons[0].detail, /54 of 57/);
  assert.equal(t.filter((x) => x.decision === "hold").length, 0);
});

test("resort additions publish (forecast 23->27->40->56->57->65, temps 57->65, projections-dyn 56->57->65, ...): never flagged as a coverage problem", () => {
  let seen = 0;
  for (const a of ARTIFACTS) {
    const ls = lines(a), out = run(a);
    for (let i = 1; i < ls.length; i++) {
      const before = ls[i - 1].metrics.resorts, after = ls[i].metrics.resorts;
      if (typeof before === "number" && typeof after === "number" && after > before) {
        seen++;
        const r = out.find((x) => x.sha === ls[i].sha);
        assert.ok(!r.reasons.some((x) => x.check === "resort coverage"), `${a} ${ls[i].at}: ${before} -> ${after} is no coverage problem`);
        if (a === "forecast" || a === "temps" || a === "projections-dyn" || a === "longrange") assert.equal(r.decision, "publish", `${a} ${ls[i].at}`);
      }
    }
  }
  assert.ok(seen >= 20, `only ${seen} additions found`);
  const fc = lines("forecast"), i = fc.findIndex((l) => l.metrics.resorts === 65);
  assert.equal(fc[i - 1].metrics.resorts, 57, "the 57 -> 65 addition of 2026-12-06 is in the fixture");
});

test("24 to 33 h gaps between forecast commits trigger no hold (the gate looks at the file, never at the age of the live one)", () => {
  const ls = lines("forecast"), out = run("forecast");
  const gaps = out.map((r, i) => ({ r, h: (Date.parse(ls[i + 1].at) - Date.parse(ls[i].at)) / 3.6e6 }));
  const mid = gaps.filter((g) => g.h >= 23.5 && g.h <= 33.5);
  assert.ok(mid.length >= 5, `${mid.length} gaps of 24-33 h in the fixture`);
  assert.ok(mid.some((g) => g.h > 30), "includes the 33 h gap");
  for (const g of mid) { assert.equal(g.r.decision, "publish"); assert.equal(g.r.staleOverride, false); }
  assert.ok(Math.max(...gaps.map((g) => g.h)) > 100, "the 117 h and 1408 h dev-era gaps are in the fixture too");
});

test("since 2026-12-04 nothing in the history is held or warned except temps partial files", () => {
  const cut = Date.parse("2026-12-04T06:00:00Z");
  for (const a of ARTIFACTS) {
    for (const r of run(a).filter((x) => Date.parse(x.at) >= cut && x.decision !== "publish")) {
      assert.equal(a, "temps", `${a} ${r.at} ${r.decision}`);
      assert.equal(r.decision, "warn");
    }
  }
  assert.ok(run("temps").filter((x) => Date.parse(x.at) >= cut).every((x) => x.decision === "publish"), "temps has been whole since 12-04T06");
});

test("replay with a live age: a held coverage drop in the history would be lifted by the staleness override only when live is old", () => {
  // projections 2026-11-11T12:42, 10 of 56: the live file was ~2 h old, so the gate holds it; at 40 h old it would publish loudly
  const cfg = artifactConfig(ALL, "projections");
  const ls = lines("projections"), i = ls.findIndex((l) => l.sha.startsWith("f3296287"));
  const stale = (h) => [{ ...ls[i - 1] }, { ...ls[i], at: new Date(Date.parse(ls[i - 1].metrics.stamps.generatedAt) + h * 3600_000).toISOString() }];
  assert.equal(replay(cfg, stale(2))[0].decision, "hold");
  const late = replay(cfg, stale(40))[0];
  assert.equal(late.decision, "hold", "10 of 56 is below the producer's own minimum (0.5), so even a stale live file is not replaced by it");
  assert.equal(late.staleOverride, false);
});
