/* Publish data files to main as WHOLE files. Never merges a data file.
 *
 * Why (2026-12-21): forecast.yml and blend.yml both write public/editorial-ours.json, on different concurrency groups,
 * and both published with `git pull --rebase -X theirs`. When the other job had pushed in between, the rebase merged the
 * two JSON builds hunk by hunk: production commits 8b8ed497 (12-19 15:42), 79103ea7 (12-20 21:26) and f16b3885
 * (12-20 22:42) carried the forecast run's read-out text under the blend's newer blendGeneratedAt, so the app's exact
 * stamp check (src/lib/readout.js oursReadoutMatches) showed an out-of-date read-out as current. Reproduced byte for
 * byte in test/ops-publish-whole-file.test.js.
 *
 * What it does, for the paths given (a path that does not exist here is skipped, a path this run did not change is
 * skipped, so a stale copy never overwrites a newer one):
 *   1. Save this run's copy of each changed path as a blob (later working-tree changes cannot leak in).
 *   2. Fetch main. For each path: origin unchanged since our checkout (or identical to ours) -> ours. Otherwise pick ONE
 *      whole copy by the file's own stamps (chooseCopy below). editorial-ours.json is decided last, against the
 *      forecast.json and blend-forecast.json that the new commit will publish.
 *   3. Build the commit on top of the fetched tip with a private index (the run's index and working tree are not used
 *      to build it), and push it as a fast-forward. No rebase, no merge, no force.
 *   4. Push rejected (someone pushed in between): fetch again and redo step 2. At most --tries times (default 3),
 *      PUBLISH_RETRY_SLEEP_S apart (default 10). Then ::error:: and exit 1.
 * `pushed=true` goes to $GITHUB_OUTPUT only after a push that git reports as done. Origin already holding exactly the
 * chosen files = nothing to push: exit 0 without pushed=true (whoever pushed them redeploys).
 *
 * Usage: node scripts/ops/publish-whole-file.js --message "forecast: ..." [--what " (suffix for the ::error)"] public/a.json ...
 * The CLI is scripts/ops/publish-whole-file.js; this module only exports (it never runs anything on import), so there is
 * no "am I the entry point?" check that could silently do nothing (2026-12-21 verifier: via a symlink or a path with
 * spaces the old check skipped the whole publish and exited 0).
 *
 * `pushed=true` (2026-12-21, deliberate): written when main ends up holding exactly the files this step chose, whether
 * this run pushed them or main already held them. That is what the old step did: a successful `git push`, including
 * "Everything up-to-date" after the rebase dropped an already-applied commit, wrote pushed=true, so the redeploy, the
 * regional-map grids and the terrain refresh were started. All three are idempotent and cheap when nothing changed.
 * Not written for "no change" (old: `git diff --staged --quiet`) or on failure.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { oursReadoutMatches } from "../../src/lib/readout.js";

/** execFileSync's default 1 MiB output cap throws ENOBUFS on a bigger blob (forecast.json is 0.35 MiB and growing). */
export const MAX_BUFFER = 64 * 1024 * 1024;

/* ------------------------------------------------------------ choice rules (pure) */

const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const ms = (s) => (typeof s === "string" && Number.isFinite(Date.parse(s)) ? Date.parse(s) : null);
/** Same expression as scripts/write-readout.js blendStamp and src/lib/readout.js oursReadoutMatches. */
export const blendStamp = (blend) => blend?.generatedAt ?? blend?.fetchedAt ?? null;
/** The stamp a data file carries for "when was this built" (history.json has updatedAt only). */
export const fileStamp = (doc) => doc?.generatedAt ?? doc?.updatedAt ?? doc?.fetchedAt ?? null;

/** Compare two stamps; >0 when a is newer. null when either cannot be read. */
function newer(a, b) {
  const x = ms(a), y = ms(b);
  return x === null || y === null ? null : x - y;
}

/**
 * Pick ONE whole copy. Returns { pick: "ours" | "origin", why }.
 * `published(path)` returns the text of a file as the new commit will publish it (used by editorial-ours.json).
 */
export function chooseCopy(path, oursText, originText, published = () => null) {
  const ours = parse(oursText), origin = parse(originText);
  if (ours === undefined && origin === undefined) return { pick: "ours", why: "neither copy parses as JSON: kept this run's (warning)", warn: true };
  if (ours === undefined) return { pick: "origin", why: "this run's copy does not parse as JSON: kept main's (warning)", warn: true };
  if (origin === undefined) return { pick: "ours", why: "main's copy does not parse as JSON: kept this run's (warning)", warn: true };

  if (basename(path) === "editorial-ours.json") {
    // The app shows this read-out only when oursReadoutMatches(editorial, loaded blend) is true (src/lib/readout.js,
    // imported here so the two cannot drift). Preference: (1) the app shows it AND it was written from the forecast.json
    // that will be live; (2) the app shows it; (3) the newer blendGeneratedAt (the next blend rewrites it). Never a mix.
    const F = parse(published("public/forecast.json") ?? "");
    const B = parse(published("public/blend-forecast.json") ?? "");
    const fs = F?.generatedAt ?? null, bs = B ? blendStamp(B) : null;
    const shown = (e) => !!B && oursReadoutMatches(e, B);
    const fits = (e) => shown(e) && fs !== null && e.forecastGeneratedAt === fs;
    const pair = `forecast ${fs} + blend ${bs}`;
    for (const [test, what] of [[fits, `matches the published ${pair}`], [shown, `is the one the app shows with the published blend ${bs} (forecast stamp differs)`]]) {
      const o = test(ours), g = test(origin);
      if (o && !g) return { pick: "ours", why: `this run's copy ${what}` };
      if (g && !o) return { pick: "origin", why: `main's copy ${what}` };
      if (o && g) {
        const d = newer(ours.generatedAt, origin.generatedAt);
        if (d === null || d >= 0) return { pick: "ours", why: `both copies match; this run's generatedAt is ${d === null ? "unreadable" : d ? "newer" : "equal"}` };
        return { pick: "origin", why: `both copies match; main's generatedAt is newer` };
      }
    }
    const tag = `neither copy is shown by the app with the published ${pair}`;
    for (const k of ["blendGeneratedAt", "forecastGeneratedAt", "generatedAt"]) {
      const d = newer(ours[k], origin[k]);
      if (d === null) return { pick: "ours", why: `${tag}; ${k} unreadable: kept this run's (warning)`, warn: true };
      if (d > 0) return { pick: "ours", why: `${tag}; this run's ${k} is newer (${ours[k]} > ${origin[k]})` };
      if (d < 0) return { pick: "origin", why: `${tag}; main's ${k} is newer (${origin[k]} > ${ours[k]}); the next blend rewrites it` };
    }
    return { pick: "ours", why: `${tag}; all stamps equal: kept this run's` };
  }

  const d = newer(fileStamp(ours), fileStamp(origin));
  if (d === null) return { pick: "ours", why: "no readable build stamp (generatedAt/updatedAt) on one copy: kept this run's (warning)", warn: true };
  if (d >= 0) return { pick: "ours", why: `this run's copy is ${d ? "newer" : "equally new"} (${fileStamp(ours)} vs ${fileStamp(origin)})` };
  return { pick: "origin", why: `main's copy is newer (${fileStamp(origin)} > ${fileStamp(ours)})` };
}

/* ------------------------------------------------------------ git plumbing */

export function publish({ paths, message, what = "", remote = "origin", branch = "main", tries = 3, sleepS = 10, cwd = process.cwd(), log = console.log, output = process.env.GITHUB_OUTPUT, summary = process.env.GITHUB_STEP_SUMMARY }) {
  const git = (args, opts = {}) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: MAX_BUFFER, ...opts }).replace(/\n$/, "");
  const tryGit = (args, opts) => { try { return git(args, opts); } catch { return null; } };
  const blobAt = (rev, p) => tryGit(["rev-parse", "-q", "--verify", `${rev}:${p}`]);
  const show = (blob) => git(["cat-file", "blob", blob]);
  const note = (s) => { if (summary) appendFileSync(summary, s + "\n"); };

  const base = git(["rev-parse", "HEAD"]);
  const ours = new Map(); // path -> blob of this run's copy
  for (const p of paths) {
    if (!existsSync(join(cwd, p))) { log(`${p}: not written by this run, skipped`); continue; }
    const blob = git(["hash-object", "-w", "--", p]);
    if (blob === blobAt(base, p)) continue;
    ours.set(p, blob);
  }
  if (!ours.size) { log("no change"); return { pushed: false, reason: "no change" }; }
  // editorial-ours.json last: it is judged against the forecast/blend the commit publishes.
  const order = [...ours.keys()].sort((a, b) => (basename(a) === "editorial-ours.json") - (basename(b) === "editorial-ours.json"));

  const tmp = mkdtempSync(join(tmpdir(), "publish-"));
  let fetchFails = 0, rejected = 0;
  try {
    for (let attempt = 1; attempt <= tries; attempt++) {
      if (attempt > 1 && sleepS > 0) execFileSync("sleep", [String(sleepS)]);
      if (tryGit(["fetch", "-q", remote, branch]) === null) { fetchFails++; log(`::warning::attempt ${attempt}/${tries}: could not fetch ${remote}/${branch}`); continue; }
      const tip = git(["rev-parse", "FETCH_HEAD^{commit}"]);
      const chosen = new Map(); // path -> blob
      const lines = [];
      const published = (p) => { const b = chosen.get(p) ?? blobAt(tip, p); return b ? show(b) : null; };
      for (const p of order) {
        const mine = ours.get(p), theirs = blobAt(tip, p), was = blobAt(base, p);
        let pick, why, warn = false;
        if (!theirs) [pick, why] = ["ours", "not on main yet"];
        else if (theirs === mine) [pick, why] = ["ours", "main already has this exact copy"];
        else if (theirs === was) [pick, why] = ["ours", "main's copy unchanged since this run's checkout"];
        else ({ pick, why, warn = false } = chooseCopy(p, show(mine), show(theirs), published));
        chosen.set(p, pick === "ours" ? mine : theirs);
        lines.push(`${p}: kept ${pick === "ours" ? "this run's copy" : "main's copy"} (${why})`);
        log(`${warn ? "::warning::" : ""}attempt ${attempt}: ${lines.at(-1)}`);
      }
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, `index-${attempt}`) };
      git(["read-tree", tip], { env });
      for (const [p, b] of chosen) git(["update-index", "--add", "--cacheinfo", `100644,${b},${p}`], { env });
      const tree = git(["write-tree"], { env });
      if (tree === git(["rev-parse", `${tip}^{tree}`])) {
        // Old step: `git push` said "Everything up-to-date" and wrote pushed=true; keep that (see the header).
        if (output) appendFileSync(output, "pushed=true\n");
        log("main already holds exactly the chosen files: nothing to push (pushed=true, as the old step: the redeploys still run)");
        note(["### Publish (whole files)", ...lines.map((l) => `- ${l}`), "- nothing to push: main already holds exactly these files"].join("\n"));
        syncLocal(git, tryGit, cwd, base, tip, ours);
        return { pushed: true, alreadyOnMain: true, reason: "already on main", commit: tip, lines };
      }
      const commit = git(["commit-tree", tree, "-p", tip, "-m", message]);
      if (tryGit(["push", "-q", remote, `${commit}:refs/heads/${branch}`]) === null) {
        rejected++;
        log(`::warning::attempt ${attempt}/${tries}: push of ${commit.slice(0, 8)} was rejected (main moved?); fetching again and choosing again`);
        continue;
      }
      if (output) appendFileSync(output, "pushed=true\n");
      log(`pushed ${commit.slice(0, 8)} to ${branch} (attempt ${attempt})`);
      note(["### Publish (whole files)", ...lines.map((l) => `- ${l}`), `- pushed ${commit.slice(0, 8)} on attempt ${attempt}`].join("\n"));
      syncLocal(git, tryGit, cwd, base, commit, ours);
      return { pushed: true, commit, attempt, lines };
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  const files = [...ours.keys()].join(", ");
  if (!rejected) {
    log(`::error::fetch of ${remote}/${branch} failed on all ${tries} tries, nothing was pushed${what} [${files}]`);
    return { pushed: false, reason: "fetch failed", failed: true };
  }
  log(`::error::push failed after ${tries} tries${what} [${files}; ${rejected} push(es) rejected, ${fetchFails} fetch(es) failed]`);
  return { pushed: false, reason: "push failed", failed: true };
}

/** Move the checkout to what main now holds, as `git pull --rebase` used to: later steps read the published files. Files
 *  this run changed and did not publish are left as they are. */
function syncLocal(git, tryGit, cwd, oldHead, newHead, ours) {
  const changed = git(["diff", "--name-only", oldHead, newHead]).split("\n").filter(Boolean);
  const clean = changed.filter((p) => ours.has(p) || !existsSync(join(cwd, p)) || git(["hash-object", "--", p]) === tryGit(["rev-parse", "-q", "--verify", `${oldHead}:${p}`]));
  git(["reset", "-q", newHead]);
  for (const p of clean) {
    if (tryGit(["rev-parse", "-q", "--verify", `${newHead}:${p}`])) git(["checkout", newHead, "--", p]);
    else if (existsSync(join(cwd, p))) unlinkSync(join(cwd, p));
  }
}
