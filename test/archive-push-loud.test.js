import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

/* archive.yml: the push of sf-elevations.json must fail loudly (2026-12-21). Runs the real step in bash with a fake git. */

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wf = parse(read("../.github/workflows/archive.yml"));
const steps = wf.jobs.archive.steps;
const step = (re) => steps.find((s) => re.test(s.name ?? ""));

function sandbox(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arch-wf-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  writeFileSync(join(dir, "gh_out"), ""); writeFileSync(join(dir, "gh_sum"), "");
  const fake = (name, body) => { writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, "bin", name), 0o755); };
  fake("sleep", "exit 0");
  return { dir, fake };
}
function runStep(s, sb, env = {}) {
  const e = { ...process.env, GITHUB_ENV: join(sb.dir, "gh_env"), GITHUB_OUTPUT: join(sb.dir, "gh_out"), GITHUB_STEP_SUMMARY: join(sb.dir, "gh_sum"), PATH: `${sb.dir}/bin:${process.env.PATH}`, ...Object.fromEntries(Object.entries(s.env ?? {}).filter(([, v]) => !String(v).includes("${{"))), ...env };
  const r = spawnSync("bash", ["-e", "-c", s.run], { cwd: sb.dir, env: e, encoding: "utf8" });
  return { ...r, out: readFileSync(join(sb.dir, "gh_out"), "utf8"), calls: existsSync(join(sb.dir, "calls.log")) ? readFileSync(join(sb.dir, "calls.log"), "utf8") : "" };
}


function fakeGit(sb, { pushFails }) {
  sb.fake("git", `
    echo "git $*" >> ${sb.dir}/calls.log
    case "$1" in
      diff) exit 1 ;;
      push) n=$(cat ${sb.dir}/pushes 2>/dev/null || echo 0); echo $((n+1)) > ${sb.dir}/pushes; [ "$n" -ge ${pushFails} ] || exit 1 ;;
    esac
    exit 0`);
}

test("item 2: the push loop fails LOUDLY when the push never succeeded (it used to end green); a later success is fine; no change is fine", () => {
  const s = step(/^Commit projections$/);
  const never = sandbox(); fakeGit(never, { pushFails: 99 });
  const a = runStep(s, never);
  assert.equal(a.status, 1);
  assert.match(a.stdout, /::error::push failed after 3 tries: src\/data\/sf-elevations\.json was NOT pushed to main/);
  assert.doesNotMatch(a.out, /pushed=true/);
  assert.equal((a.calls.match(/^git push/gm) ?? []).length, 3);
  const second = sandbox(); fakeGit(second, { pushFails: 1 });
  const b = runStep(s, second);
  assert.equal(b.status, 0, b.stdout);
  assert.match(b.out, /pushed=true/);
  const clean = sandbox(); clean.fake("git", `[ "$1" = diff ] && exit 0; exit 0`);
  const c = runStep(s, clean);
  assert.equal(c.status, 0); assert.match(c.stdout, /no change/);
  // continue-on-error stays (the redeploy step needs it), so the red comes from the final step
  assert.equal(s["continue-on-error"], true);
  const fin = step(/^Fail the run if any source/);
  assert.match(fin.if, /steps\.projcommit\.outcome == 'failure'/);
  const finSb = sandbox({ "out/manifest.json": JSON.stringify({ sources: {} }) });
  const f = runStep(fin, finSb, {});
  // `${{ steps.x.outcome }}` is not expanded by bash: this only proves the step is red (exit 1) when nothing else explains it
  assert.equal(f.status, 1);
});

