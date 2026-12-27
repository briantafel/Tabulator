#!/usr/bin/env node
/* The guard on main (.github/workflows/guard.yml; paths in guard-paths.json). Added 2026-12-27.
 *
 *   node guard.mjs plan --base <sha> --head <sha>     is there code to test? (prints, and writes GITHUB_OUTPUT)
 *   node guard.mjs act  --base <sha> --head <sha> --head-tests pass|fail|skipped --base-tests pass|fail|skipped
 *
 * <base> is the newest commit an earlier guard run finished checking. Commits after it are judged one by one along main's
 * first parent (a merge is one unit). Reverted: a change to a protected path without the approval trailer, and, when the
 * tests fail at head but pass at base, every unchecked code commit. Never a force push; a revert is a new commit.
 *
 * The workflow runs the copy of this file from <base>, so a push cannot rewrite the judge of itself. It therefore must not
 * import anything from the repository. */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LABEL = "guard";
export const MAX_REVERT = 10;
export const REVERT_TAG = "Guard-Revert:";
export const RECORD_STEP = "Checked up to here";

export const loadConfig = (file = join(dirname(fileURLToPath(import.meta.url)), "guard-paths.json")) => JSON.parse(readFileSync(file, "utf8"));
export const matches = (path, patterns) => patterns.some((p) =>
  p.endsWith("/**") ? path.startsWith(p.slice(0, -2)) : p.startsWith("**/*") ? path.endsWith(p.slice(4)) : path === p);
export const hasTrailer = (message, cfg) => String(message).split("\n").some((l) => l.trim() === cfg.trailer);
const isWorkflow = (f) => f.startsWith(".github/workflows/");

/* A commit = { sha, files, message, subject, email, date, merged: [{ files, message }], restoresTo }.
   duringRun(workflow, date) says whether a run of that workflow was going at that moment. */
export function judge(commit, cfg, duringRun) {
  const protectedFiles = commit.files.filter((f) => matches(f, cfg.protected));
  const code = commit.files.some((f) => !matches(f, cfg.data) && !matches(f, cfg.protected)) || protectedFiles.length > 0;
  const botEmail = cfg.botEmails.includes(commit.email);
  const bot = botEmail && cfg.bots.some((b) => commit.subject.startsWith(b.subject) && commit.files.every((f) => b.files.includes(f)) && duringRun(b.workflow, commit.date));
  // the guard's own revert: only if it really restored every protected file to what it was before a commit it names,
  // and was made by the Actions identity while a guard run was going
  const guardRevert = botEmail && commit.message.includes(REVERT_TAG) && !!commit.restoresTo && duringRun("guard.yml", commit.date);
  const approved = hasTrailer(commit.message, cfg)
    || (commit.merged?.length > 0 && commit.merged.filter((m) => m.files.some((f) => matches(f, cfg.protected))).every((m) => hasTrailer(m.message, cfg))
      && commit.merged.some((m) => m.files.some((f) => matches(f, cfg.protected))));
  const violation = protectedFiles.length > 0 && !approved && !bot && !guardRevert;
  return { ...commit, protectedFiles, code: code && !bot, bot, guardRevert, violation };
}

/* Pure: what to do about the judged commits (oldest first). */
export function decide(judged, { headTests, baseTests }) {
  const alerts = [], revert = new Set();
  for (const c of judged.filter((x) => x.violation)) {
    revert.add(c.sha);
    alerts.push(`${c.sha.slice(0, 8)} "${c.subject}" changes protected files without the approval trailer: ${c.protectedFiles.join(", ")}`);
  }
  const code = judged.filter((c) => c.code && !c.guardRevert);
  if (headTests === "fail") {
    if (baseTests !== "pass") alerts.push("Tests fail, and they also fail at the last checked commit (or that could not be tested), so no commit here is to blame. Nothing was reverted for the tests: main needs a fix.");
    else if (!code.length) alerts.push("Tests fail but no unchecked code commit exists (only data changed). Nothing was reverted for the tests: look at the data.");
    else if (code.length > MAX_REVERT) alerts.push(`Tests fail across ${code.length} unchecked code commits, too many to revert blindly (limit ${MAX_REVERT}). Nothing was reverted for the tests.`);
    else { for (const c of code) revert.add(c.sha); alerts.push(`Tests fail with these commits and pass without them: ${code.map((c) => `${c.sha.slice(0, 8)} "${c.subject}"`).join(", ")}`); }
  }
  const list = judged.filter((c) => revert.has(c.sha)).reverse();   // newest first
  const workflowFiles = [...new Set(list.flatMap((c) => c.files.filter(isWorkflow)))];
  return { revert: list.map((c) => c.sha), workflowFiles, alerts };
}

/* ---------------- git */
export const git = (cwd, args, opts = {}) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 100e6, stdio: ["pipe", "pipe", "pipe"], ...opts });
const lines = (s) => s.split("\n").filter(Boolean);
const changed = (cwd, a, b) => lines(git(cwd, ["diff", "--name-only", "--no-renames", a, b]));
const blob = (cwd, ref, path) => { try { return git(cwd, ["rev-parse", "-q", "--verify", `${ref}:${path}`]).trim(); } catch { return null; } };

export function readCommits(cwd, base, head, cfg) {
  return lines(git(cwd, ["rev-list", "--first-parent", "--reverse", `${base}..${head}`])).map((sha) => {
    const [subject, email, date, parents, ...body] = git(cwd, ["show", "-s", "--format=%s%n%ce%n%cI%n%P%n%B", sha]).split("\n");
    const message = body.join("\n");
    const c = { sha, subject, email, date, message, files: changed(cwd, `${sha}^1`, sha) };
    if (parents.split(" ").length > 1) c.merged = lines(git(cwd, ["rev-list", "--no-merges", `${sha}^1..${sha}^2`]))
      .map((m) => ({ message: git(cwd, ["show", "-s", "--format=%B", m]), files: changed(cwd, `${m}^1`, m) }));
    const named = [...message.matchAll(new RegExp(`^${REVERT_TAG} ([0-9a-f]{40})$`, "gm"))].map((m) => m[1]);
    const prot = c.files.filter((f) => matches(f, cfg.protected));
    if (named.length && prot.length) {
      const oldest = named.at(-1);   // listed newest first
      c.restoresTo = prot.every((f) => blob(cwd, sha, f) === blob(cwd, `${oldest}^1`, f)) ? oldest : null;
    } else if (named.length) c.restoresTo = named[0];
    return c;
  });
}

/* Undo the commits (newest first) on top of the current main and push, without ever forcing. Left as they are: data files
   (bots keep writing them) and .github/workflows (GITHUB_TOKEN may not change those). All or nothing: a conflict throws. */
export function revertAndPush(cwd, shas, cfg, { remote = "origin", branch = "main", tries = 5 } = {}) {
  const exclude = [".github/workflows/**", ...cfg.data.filter((p) => !p.startsWith("**"))].map((p) => `:(top,exclude,glob)${p}`);
  exclude.push(":(top,exclude,glob)**/*.md");
  for (let t = 1; t <= tries; t++) {
    git(cwd, ["fetch", "-q", remote, branch]);
    git(cwd, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
    git(cwd, ["reset", "-q", "--hard"]);
    for (const sha of shas) {
      const patch = git(cwd, ["diff", "--binary", "--full-index", "--no-renames", sha, `${sha}^1`, "--", ".", ...exclude]);
      if (!patch.trim()) continue;
      try { git(cwd, ["apply", "--index", "--3way", "--whitespace=nowarn", "-"], { input: patch }); }
      catch (e) {
        git(cwd, ["reset", "-q", "--hard"]);
        throw new Error(`${sha.slice(0, 8)} cannot be undone cleanly (a later commit touched the same lines): ${String(e.stderr ?? e.message).trim().slice(0, 300)}`);
      }
    }
    if (!git(cwd, ["diff", "--cached", "--name-only"]).trim()) return null;
    git(cwd, ["-c", "user.name=github-actions[bot]", "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-q",
      "-m", `guard: revert ${shas.length} commit(s)\n\n${shas.map((s) => `${REVERT_TAG} ${s}`).join("\n")}`]);
    const made = git(cwd, ["rev-parse", "HEAD"]).trim();
    try { git(cwd, ["push", "-q", remote, `HEAD:refs/heads/${branch}`]); return made; }
    catch (e) { if (t === tries) throw new Error(`could not push the revert after ${tries} tries: ${String(e.stderr ?? e.message).trim().slice(0, 300)}`); }
  }
}

/* ---------------- GitHub */
export const defaultGh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 50e6 }) || "null");
export function runWindows(repo, gh = defaultGh, now = () => Date.now()) {
  const cache = new Map();
  return (workflow, date) => {
    if (!cache.has(workflow)) cache.set(workflow, gh([`repos/${repo}/actions/workflows/${workflow}/runs?branch=main&per_page=50`]).workflow_runs);
    const t = Date.parse(date);
    return cache.get(workflow).some((r) => t >= Date.parse(r.run_started_at ?? r.created_at) - 60_000 && t <= (r.status === "completed" ? Date.parse(r.updated_at) : now()) + 60_000);
  };
}

export const issueBody = ({ base, head, plan, outcome, runUrl }) => `The guard on main found a problem in \`${base.slice(0, 8)}..${head.slice(0, 8)}\`.

${plan.alerts.map((a) => `- ${a}`).join("\n")}

**What was done:** ${outcome}
${plan.workflowFiles.length ? `\n**BY HAND, NOW:** these workflow files were changed by the offending commit(s) and the guard is not allowed to change them back: ${plan.workflowFiles.join(", ")}\n` : ""}
Run: ${runUrl}
<!-- guard:${head} -->`;

export function act({ cwd, base, head, cfg, judged, headTests, baseTests, repo, runUrl, gh = defaultGh, run = (a) => execFileSync("gh", a, { encoding: "utf8" }), push = revertAndPush, log = console.log }) {
  const plan = decide(judged, { headTests, baseTests });
  if (!plan.alerts.length) return { bad: false, plan, reverted: null };
  let outcome, reverted = null;
  if (!plan.revert.length) outcome = "Nothing was reverted. main is as it was pushed.";
  else if (cfg.mode !== "revert") outcome = `Report only (mode "${cfg.mode}"): nothing was reverted.`;
  else {
    try {
      const files = judged.filter((c) => plan.revert.includes(c.sha)).flatMap((c) => c.files);
      reverted = push(cwd, plan.revert, cfg);
      outcome = reverted ? `Reverted in ${reverted.slice(0, 8)}. To bring a change back once Brian approves it, commit it again with the trailer.` : "Nothing could be reverted (only workflow or data files were involved).";
      if (reverted) {
        // a push made with GITHUB_TOKEN starts nothing, but a workflow_dispatch made with it does
        for (const wf of ["pages.yml", ...(files.some((f) => f.startsWith("workers/scheduler/")) ? ["deploy-scheduler.yml"] : [])]) {
          try { run(["api", "-X", "POST", `repos/${repo}/actions/workflows/${wf}/dispatches`, "-f", "ref=main"]); outcome += ` Started ${wf}.`; }
          catch { outcome += ` COULD NOT start ${wf}: start it by hand, the live site or Worker may still run the reverted code.`; }
        }
      }
    } catch (e) { outcome = `THE REVERT FAILED, main still holds the change: ${e.message}`; }
  }
  log(`::error title=Guard::${plan.alerts.join(" | ").slice(0, 500)}`);
  log(outcome);
  const open = gh([`repos/${repo}/issues?state=open&labels=${LABEL}&per_page=100`]);
  if (!open.some((i) => String(i.body ?? "").includes(`<!-- guard:${head} -->`))) {
    run(["api", "-X", "POST", `repos/${repo}/issues`, "-f", `title=GUARD: ${plan.revert.length && reverted ? "a push to main was reverted" : "main needs attention"} (${head.slice(0, 8)})`,
      "-f", `body=${issueBody({ base, head, plan, outcome, runUrl })}`, "-f", `labels[]=${LABEL}`, "-f", `assignees[]=${repo.split("/")[0]}`]);
  }
  return { bad: true, plan, reverted };
}

/* ---------------- command line */
function main([cmd, ...rest], env = process.env) {
  const opt = (n) => rest[rest.indexOf(`--${n}`) + 1];
  const cwd = process.cwd(), base = opt("base"), head = opt("head"), repo = env.REPO;
  const out = (k, v) => { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); };
  const cfg = loadConfig();
  // main was rewritten: the last checked commit is no longer in it
  try { git(cwd, ["merge-base", "--is-ancestor", base, head]); }
  catch { console.log("::error title=Guard::the last checked commit is not in main any more: history was rewritten (force push). Check main by hand."); process.exit(1); }
  const inWindow = runWindows(repo);
  const judged = readCommits(cwd, base, head, cfg).map((c) => judge(c, cfg, inWindow));
  if (cmd === "plan") {
    const code = judged.filter((c) => c.code);
    console.log(`${judged.length} unchecked commit(s), ${code.length} with code, ${judged.filter((c) => c.violation).length} protected without approval`);
    out("needs_tests", code.some((c) => !c.guardRevert));
    return 0;
  }
  const r = act({ cwd, base, head, cfg, judged, headTests: opt("head-tests"), baseTests: opt("base-tests"), repo, runUrl: env.RUN_URL });
  out("bad", r.bad);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
