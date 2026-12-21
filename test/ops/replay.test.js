/* Replays the REAL commit history (test/ops/fixtures/*.jsonl, built by scripts/ops/build-gate-fixtures.mjs from the GitHub
 * REST commit list) through the gate, oldest first, one transition per pair of consecutive commits, with the app's resort list
 * AS IT WAS at each commit (fixtures/expected.jsonl, from the history of src/data/resorts.json) and the live file's commit time.
 *
 * What is TRUE (gate-2), so any change to the gate's behaviour on real data shows up here:
 *   - temps: 15 partial files, every one missing resorts of the California cluster (palisades, heavenly, kirkwood, sugar-bowl,
 *     northstar), 51-56 of 56-57. All warnings (published, with an issue), none held. gate-1 saw only 11: its baseline was the
 *     live file, so a partial file after a partial file (55 after 54) looked like an increase. Other temps files that look short
 *     (56 without park-city on 11-17/18, 57 of 65 on 12-05/06) were complete: resorts.json had not gained those resorts yet.
 *   - weather: 2 dev-era holds (a demo file older than live, 2026-08-28; an empty file, 2026-10-29T02:29). The 4 files of
 *     2026-10-29 without the 4 Canadian resorts (19 of 23, 23 of 27) are WARNINGS since gate-3 (verifier D1): each had at least as
 *     many resorts as the live file (the weather source was US-only then), and a candidate that is not worse than live is never
 *     held; the app's list (23, 27) only warns. gate-2 held all 4.
 *   - projections: 1 hold on 2026-11-11 (10 of 56, below the producer's own minimum: fatal). The next file (21) is a warning
 *     in this pairwise replay because the 10-resort file really was live then; in the chained replay below, where enforce would
 *     have kept the 56, it is held too.
 *   - blend-forecast: 9 files before modelRuns existed (2026-11-18..21): 4 held, 5 published by the bounded-hold rule (the live
 *     file was over 12 h old by then); 9 warnings for null model-run stamps (2026-11-26..12-03). Nothing since 12-03.
 *   - blend-forecast also warns once on 2026-11-25T02:23 (56 resorts; 57 were published in the previous 48 h).
 * Every other transition on every artifact publishes. The pairwise replay compares each file with the one before it, whatever the
 * gate said; replayChained keeps live = the last file enforce would have published (holds stack up, live ages). Both get the
 * versions published in the last history.windowH hours, as gated-commit.sh does from git (the coverage baseline, D1).
 * Fixture sampling is described in test/ops/fixtures/README.md. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { loadConfig, artifactConfig, replay, replayChained, expectedAt } from "../../scripts/ops/publish-gate.mjs";

const FIX = new URL("./fixtures/", import.meta.url).pathname;
const ARTIFACTS = ["forecast", "weather", "reports", "temps", "blend-forecast", "projections", "projections-dyn", "longrange", "calibration", "editorial", "editorial-ours"];
const ALL = loadConfig();
const lines = (a) => readFileSync(FIX + a + ".jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l));
const EXPECTED = expectedAt(lines("expected"));
const run = (a, cfg = artifactConfig(ALL, a)) => replay(cfg, lines(a), { expectedFor: EXPECTED });
const notPublish = (a) => Object.fromEntries(run(a).filter((r) => r.decision !== "publish").map((r) => [r.sha.slice(0, 8), r.decision]));

const CA = ["palisades", "heavenly", "kirkwood", "sugar-bowl", "northstar"];
const TEMPS_PARTIAL = ["de37a112", "13bd7caa", "9540634a", "c70fb9a6", "3ce2f166", "533f8b46", "2b301613", "8c432063", "60d03836", "77f59cbe", "1df6034b", "5c1d48bf", "08f8f675", "8f30dc39", "b6c5c313"];
const PINNED = {
  forecast: {}, reports: {}, "projections-dyn": {}, longrange: {}, calibration: {}, editorial: {}, "editorial-ours": {},
  weather: { c8b5f452: "hold", "18f55c99": "hold", "2ee5e0db": "warn", b686b0a4: "warn", "24b8ba6f": "warn", b6752647: "warn" },
  projections: { f3296287: "hold", "86ec2f71": "warn" },
  temps: Object.fromEntries(TEMPS_PARTIAL.map((s) => [s, "warn"])),
  "blend-forecast": {
    "08ecdb8e": "warn", fa987485: "hold", e02a79d7: "warn", ae0319ac: "hold", "9d8f7a5b": "warn", dc83a591: "warn", bedcf962: "hold", a0cb7e00: "hold", "51d4a162": "warn", "835689b9": "warn",
    "1fe1ad6b": "warn", f62c6f3b: "warn", "941845aa": "warn", a3b7d0ec: "warn", "7e0b940c": "warn", "8d710e37": "warn", f0b5c13e: "warn", f6c3aeac: "warn", "6e389907": "warn",
  },
};

test("fixtures: every replayed artifact has a fixture, newest commit is recent, and no line carries content", () => {
  const files = readdirSync(FIX).filter((f) => f.endsWith(".jsonl")).map((f) => f.replace(".jsonl", "")).sort();
  assert.deepEqual(files, [...ARTIFACTS, "expected"].sort());
  const ALLOWED = new Set(["kind", "bytes", "topKeys", "stamps", "badStamps", "unknownStamps", "rawStamps", "resorts", "ids", "carried", "innerMedian", "nbmOn", "nbmCoverage", "unparsed"]);
  const exp = lines("expected");
  assert.ok(exp.length >= 10 && exp.every((e) => Array.isArray(e.ids) && Object.keys(e).sort().join() === "at,ids,sha"), "expected.jsonl: ids only");
  assert.deepEqual(exp.map((e) => e.ids.length).slice(-3), [57, 57, 65], "resorts.json: 57 on 11-18 and 11-23, 65 on 12-06");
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

test("temps: exactly the 15 partial files, all missing California-cluster resorts, all warnings, none held", () => {
  const t = run("temps");
  const bad = t.filter((x) => x.decision !== "publish");
  assert.deepEqual(bad.map((x) => x.sha.slice(0, 8)), TEMPS_PARTIAL);
  assert.equal(t.filter((x) => x.decision === "hold").length, 0);
  // each one lacks only California-cluster resorts that the app expected at the time
  const ls = lines("temps"); let ids = null; const byShaIds = {};
  for (const l of ls) { if (l.metrics.ids) ids = l.metrics.ids; byShaIds[l.sha.slice(0, 8)] = ids; }
  for (const s of TEMPS_PARTIAL) {
    const at = ls.find((l) => l.sha.startsWith(s)).at, missing = EXPECTED({ at }).filter((i) => !byShaIds[s].includes(i));
    assert.ok(missing.length >= 1 && missing.every((i) => CA.includes(i)), `${s}: ${missing}`);
  }
  assert.match(t.find((x) => x.at.startsWith("2026-12-03T05:11")).reasons[0].detail, /54 of 57/);
});

test("MEDIUM5/D1 on real data: 4 partial temps files that followed another partial file were invisible to a live-file baseline; the recent-history baseline catches all 15 WITHOUT the app's list", () => {
  const cfg = artifactConfig(ALL, "temps");
  const flagged = (o) => replay(cfg, lines("temps"), o).filter((x) => x.decision !== "publish").map((x) => x.sha.slice(0, 8));
  const liveOnly = flagged({ history: { windowH: 0, versions: 0 } });
  assert.deepEqual(TEMPS_PARTIAL.filter((s) => !liveOnly.includes(s)), ["8c432063", "77f59cbe", "1df6034b", "b6c5c313"]);
  assert.deepEqual(flagged({}), TEMPS_PARTIAL, "no expected list: the 48 h history alone");
});

/* ---------------------------------------------------------------- chained replay (what ENFORCE would have done) */
const CHAINED = { // held / stale-lifted per artifact. gate-2 (verifier's sim): weather 9 held; the rest as here.
  forecast: [0, 0], weather: [6, 0], reports: [0, 0], temps: [0, 0], "blend-forecast": [4, 5], projections: [2, 0],
  "projections-dyn": [0, 0], longrange: [0, 0], calibration: [0, 0], editorial: [0, 0], "editorial-ours": [0, 0],
};
for (const a of ARTIFACTS) {
  test(`chained replay ${a}: held ${CHAINED[a][0]}, stale-lifted ${CHAINED[a][1]}, nothing held at the end of the history`, () => {
    const c = replayChained(artifactConfig(ALL, a), lines(a), { expectedFor: EXPECTED });
    assert.deepEqual([c.held, c.lifted], CHAINED[a]);
    assert.equal(c.heldAtEnd, false);
  });
}

test("D1 chained: no candidate with at least as many resorts as the live file is ever held for coverage, on any artifact", () => {
  let seen = 0;
  for (const a of ARTIFACTS) {
    const c = replayChained(artifactConfig(ALL, a), lines(a), { expectedFor: EXPECTED });
    for (const r of c.rows) for (const x of r.reasons.filter((y) => y.check === "resort coverage")) {
      seen++;
      assert.ok(x.candidate < x.live, `${a} ${r.at}: ${x.detail}`);
    }
  }
  assert.ok(seen >= 3, `${seen} coverage holds checked`);
});

test("D1 chained weather: the 2026-10-29 US-only files (19 and 23 resorts while live had 19) publish; gate-2 held them 12 h", () => {
  const c = replayChained(artifactConfig(ALL, "weather"), lines("weather"), { expectedFor: EXPECTED });
  const day = c.rows.filter((r) => r.at.startsWith("2026-10-29") && r.at > "2026-10-29T03");
  assert.ok(day.length >= 4);
  for (const r of day) assert.notEqual(r.decision, "hold", r.at);
  const holds = c.rows.filter((r) => r.decision === "hold").map((r) => r.reasons.map((x) => x.class).join("/"));
  assert.deepEqual(holds, ["order", "order", "order", "order", "order", "schema/schema/fatal"], "the 5 dev-era demo files older than live, and the empty file");
});

test("resort additions publish (forecast 23->27->40->56->57->65, temps 57->65, projections-dyn 56->57->65, ...): never flagged as a coverage problem once they reach the app's list", () => {
  let seen = 0;
  for (const a of ARTIFACTS) {
    const ls = lines(a), out = run(a);
    for (let i = 1; i < ls.length; i++) {
      const before = ls[i - 1].metrics.resorts, after = ls[i].metrics.resorts;
      const exp = EXPECTED(ls[i])?.length ?? 0;
      // an increase that still leaves the file short of the app's list (weather 0 -> 19 of 23 on 10-29, temps 55 -> 56 of 57) is a partial file, not an addition
      if (typeof before === "number" && typeof after === "number" && after > before && after >= exp) {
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
  // projections 2026-11-11T12:42, 10 of 56: below the producer's own minimum, so no live age lifts it
  const cfg = artifactConfig(ALL, "projections");
  const ls = lines("projections"), i = ls.findIndex((l) => l.sha.startsWith("f3296287"));
  const stale = (h) => [{ ...ls[i - 1], at: ls[i - 1].metrics.stamps.generatedAt }, { ...ls[i], at: new Date(Date.parse(ls[i - 1].metrics.stamps.generatedAt) + h * 3600_000).toISOString() }];
  assert.equal(replay(cfg, stale(2))[0].decision, "hold");
  const late = replay(cfg, stale(40))[0];
  assert.equal(late.decision, "hold", "10 of 56 is below the producer's own minimum (0.5), so even a stale live file is not replaced by it");
  assert.equal(late.staleOverride, false);
});

test("MEDIUM7: a shorter staleAfterH only ever turns a hold into a loud publish, never a publish into a hold (every artifact)", () => {
  for (const a of ARTIFACTS) {
    const cfg = artifactConfig(ALL, a);
    const never = run(a, { ...cfg, staleAfterH: 1e9 });
    const now = run(a);
    for (let i = 0; i < now.length; i++) {
      if (never[i].decision !== "hold") assert.equal(now[i].decision, never[i].decision, `${a} ${now[i].at}`);
      else assert.ok(now[i].decision === "hold" || now[i].staleOverride, `${a} ${now[i].at}`);
    }
  }
  // forecast: 18 h, and the real gaps (p90 16.6 h, up to 33 h in Snow-Forecast blocks) hold nothing
  assert.equal(ALL.artifacts.forecast.staleAfterH, 18);
  assert.ok(run("forecast").every((r) => r.decision === "publish"));
});
