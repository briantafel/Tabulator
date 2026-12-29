import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { SUMMIT_WATCH, summitStatus } from "../scripts/archive/wind-obs.js";
import { HELD_FOR_WIND_TEST, heldForTest } from "../scripts/archive/wind-backfill.js";

const summitQuiet = createRequire(import.meta.url)("../scripts/archive/summit-quiet.cjs");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const NOW = "2027-01-10T12:00:00.000Z";

test("summit watch: the 11 stations are held and are all on the live collector's list", () => {
  assert.equal(SUMMIT_WATCH.length, 11);
  for (const id of SUMMIT_WATCH) { assert.ok(HELD_FOR_WIND_TEST.includes(id), id); assert.ok(heldForTest(`nws:${id}`), id); }
  const listed = new Set(Object.values(JSON.parse(read("src/data/wind-stations.json")).nws).flat().map((s) => s.id));
  assert.deepEqual(SUMMIT_WATCH.filter((id) => !listed.has(id)), []);
});

test("summit status: quiet after 24 h, a new station counts from now, a gust row resets", () => {
  const { times, status } = summitStatus({ HDP: "2027-01-09T11:00:00.000Z", SB2: "2027-01-09T13:00:00.000Z", JHS: "2027-01-01T00:00:00.000Z" }, new Map([["JHS", "2027-01-10T11:00:00+00:00"]]), NOW);
  assert.equal(status.HDP.quiet, true);
  assert.equal(status.SB2.quiet, false);
  assert.deepEqual(status.JHS, { since: "2027-01-10T11:00:00+00:00", sent: true, quiet: false });
  assert.equal(times.STORM, NOW);
  assert.equal(Object.keys(times).length, 11);
});

test("summit alert: one issue per quiet station, closed only when it has sent again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "summit-"));
  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ sources: { "wind-obs": { summits: {
    HDP: { since: "a", sent: false, quiet: true }, SB2: { since: "b", sent: false, quiet: true },
    JHS: { since: "c", sent: true, quiet: false }, GTFM: { since: "d", sent: false, quiet: false } } } } }));
  const made = [], closed = [];
  const github = { paginate: async () => [{ number: 1, title: "Summit wind station quiet: SB2" }, { number: 2, title: "Summit wind station quiet: JHS" }, { number: 3, title: "Summit wind station quiet: GTFM" }],
    rest: { issues: { listForRepo: null, create: async (x) => made.push(x.title), update: async (x) => closed.push(x.issue_number) } } };
  await summitQuiet({ github, context: { repo: { owner: "o", repo: "r" } }, core: { error() {}, warning() {} }, manifest });
  assert.deepEqual(made, ["Summit wind station quiet: HDP"]);
  assert.deepEqual(closed, [2]);
  rmSync(dir, { recursive: true, force: true });
});

test("wind holds: the probes refuse before anything runs, and try-source refuses wind modules", () => {
  for (const f of ["wind-probe.yml", "wind-hist-probe.yml"]) {
    const y = read(`.github/workflows/${f}`), stop = y.indexOf("exit 1");
    assert.ok(stop > 0 && stop < y.indexOf("uses: actions/checkout") && !/if:|continue-on-error/.test(y), f);
  }
  const y = read(".github/workflows/try-source.yml");
  const script = y.slice(y.indexOf('case "'), y.indexOf("esac") + 4);
  assert.ok(y.indexOf("esac") < y.indexOf("uses: actions/checkout"));
  const run = (MODULE) => spawnSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH, MODULE } }).status;
  for (const m of ["wind-obs", "./wind-obs", "wind-obs-run", "wind-probe", "../archive/wind-hist-probe2", "Wind-obs"]) assert.equal(run(m), 1, m);
  for (const m of ["slf", "nws", "amedas"]) assert.equal(run(m), 0, m);
});
