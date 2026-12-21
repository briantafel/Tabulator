// Shared by the 2026-12-21 workflow tests: a work clone with a bare "origin" on disk (optionally refusing every push),
// and a runner that executes a workflow step's `run` script the way GitHub's `shell: bash` does (bash -eo pipefail).
import { writeFileSync, mkdirSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

export const sh = (cwd, cmd, env = {}) => spawnSync("bash", ["-ec", cmd], { cwd, env: { ...process.env, ...env }, encoding: "utf8" });

export function repo({ refusePush = false, files = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wf-"));
  const origin = join(root, "origin.git"), work = join(root, "work"), other = join(root, "other"), bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "sleep"), "#!/bin/bash\nexit 0\n"); chmodSync(join(bin, "sleep"), 0o755);
  const list = files.map((f) => `echo '{"v":0}' > ${f}`).join("\n");
  const r = sh(root, `git init -q --bare -b main origin.git && git init -q -b main work && cd work
    git config user.email t@t && git config user.name t && mkdir -p public && echo '{}' > public/keep.json
    ${list}
    git add -A && git commit -q -m init && git remote add origin ../origin.git && git push -q -u origin main && cd .. && git clone -q origin.git other`);
  assert.equal(r.status, 0, r.stderr);
  if (refusePush) { writeFileSync(join(origin, "hooks/pre-receive"), "#!/bin/bash\necho refused >&2\nexit 1\n"); chmodSync(join(origin, "hooks/pre-receive"), 0o755); }
  const out = join(root, "gh_out"); writeFileSync(out, "");
  return { root, origin, work, other, bin, out };
}

export const runStep = (s, r, { shell = ["-eo", "pipefail"], env = {}, script = s.run } = {}) =>
  spawnSync("bash", ["--noprofile", "--norc", ...shell, "-c", script], { cwd: r.work, env: { ...process.env, PATH: `${r.bin}:${process.env.PATH}`, GITHUB_OUTPUT: r.out, ...env }, encoding: "utf8" });
