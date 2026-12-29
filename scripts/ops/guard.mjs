#!/usr/bin/env node
/* The guard on main (.github/workflows/guard.yml; paths in guard-paths.json). Added 2026-12-27.
 *
 *   node guard.mjs plan --base <sha> --head <sha>     is there code to test? (prints, and writes GITHUB_OUTPUT)
 *   node guard.mjs act  --base <sha> --head <sha> --head-tests pass|fail|skipped --base-tests pass|fail|skipped
 *
 *   node guard.mjs prepare --base .. --head .. --head-tests .. --base-tests ..   re-test the newest branch, build and test the revert
 *
 * <base> is the newest commit an earlier guard run finished checking. Commits after it are judged one by one along main's
 * first parent (a merge is one unit). Reverted: a change to a protected path without the approval trailer, and, when the
 * tests fail at head but pass at base, the unchecked code commit, if there is EXACTLY ONE (with more, any of them may be
 * innocent or approved: they are listed and left alone). The same holds for an unapproved protected change that arrived in a
 * merge of several code commits: the merge is left alone and the inner commits lacking the trailer are named. A commit made
 * by a bot identity is only ever reported. A test
 * revert happens only if they STILL fail on the newest main with
 * nothing undone, and pass on that same snapshot with the commits undone (so data that recovers in between cannot get
 * innocent code undone). A revert is tested before it is pushed, is a new commit
 * (never a force push), and happens only when guard-paths.json says mode "revert"; in mode "report" it only alerts.
 *
 * It guards the branch the workflow runs on (GUARD_BRANCH, main unless set) and never writes any other. Anywhere but main
 * (a rehearsal) it starts no deploy, assigns nobody and labels its issue "guard-rehearsal".
 *
 * The workflow runs the copy of this file from <base>, so a push cannot rewrite the judge of itself. It therefore must not
 * import anything from the repository. */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BRANCH = process.env.GUARD_BRANCH || "main";
export const LABEL = "guard";
export const REHEARSAL_LABEL = "guard-rehearsal";
export const REVERT_TAG = "Guard-Revert:";
export const RECORD_STEP = "Checked up to here";

export const loadConfig = (file = join(dirname(fileURLToPath(import.meta.url)), "guard-paths.json")) => JSON.parse(readFileSync(file, "utf8"));
const toRegex = (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*\*|\*/g, (m) => (m === "**/" ? "(?:.*/)?" : m === "**" ? ".*" : "[^/]*"))}$`);
export const matches = (path, patterns) => patterns.some((p) => toRegex(p).test(path));
export const isProtected = (path, cfg) => matches(path, cfg.protected) && !matches(path, cfg.exempt ?? []);
/* A keyed switch file needs the trailer only when one of the named keys changes. Unreadable on either side = it does. */
export function keyedChange(before, after, keys) {
  let a, b;
  try { a = JSON.parse(before); b = JSON.parse(after); if (!a || !b || typeof a !== "object" || typeof b !== "object") return true; }
  catch { return true; }
  const named = (k) => keys.some((x) => (x.endsWith(".") ? k.startsWith(x) : k === x));
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].some((k) => named(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}
export const hasTrailer = (message, cfg) => String(message).split("\n").some((l) => l.trim() === cfg.trailer);
const isWorkflow = (f) => f.startsWith(".github/workflows/");

/* A commit = { sha, files, protected?, message, subject, email, date, merged: [{ files, protected?, message }], restoresTo,
   unit }. duringRun(workflow, date) says whether a run of that workflow was going at that moment. */
export function judge(commit, cfg, duringRun) {
  const protectedOf = (x) => x.protected ?? x.files.filter((f) => isProtected(f, cfg));
  const protectedFiles = protectedOf(commit);
  const code = commit.files.some((f) => !matches(f, cfg.data) && !isProtected(f, cfg)) || protectedFiles.length > 0;
  const botEmail = cfg.botEmails.includes(commit.email);
  const bot = !commit.unit && botEmail && cfg.bots.some((b) => commit.subject.startsWith(b.subject) && commit.files.every((f) => matches(f, b.files)) && duringRun(b.workflow, commit.date));
  // tagged = says it is a guard revert. It is never reverted again (that would put the change back). guardRevert =
  // confirmed: made by the Actions identity during a guard run, and the protected files really are what they were before.
  const tagged = commit.message.split("\n").some((l) => l.startsWith(REVERT_TAG));
  const guardRevert = tagged && botEmail && !!commit.restoresTo && duringRun("guard.yml", commit.date);
  const inner = (commit.merged ?? []).filter((m) => protectedOf(m).length > 0);
  const approved = (!commit.unit && hasTrailer(commit.message, cfg)) || (inner.length > 0 && inner.every((m) => hasTrailer(m.message, cfg)));
  const violation = protectedFiles.length > 0 && !approved && !bot && !guardRevert;
  // how many pieces of work undoing this commit would take away: a merge holds as many as it brought in
  const codeCommits = (commit.merged ?? []).filter((m) => m.files.some((f) => !matches(f, cfg.data) || protectedOf(m).includes(f))).length || 1;
  const merged = commit.merged?.map((m) => ({ ...m, lacking: protectedOf(m).length > 0 && !hasTrailer(m.message, cfg) }));
  return { ...commit, merged, protectedFiles, code: code && !bot, bot, botMade: botEmail && !commit.unit, codeCommits, tagged, guardRevert, violation };
}

/* Pure: what to do about the judged commits (oldest first). */
export function decide(judged, { headTests, baseTests }) {
  const alerts = [], revert = new Set();
  // a guard revert, a stretch of history that cannot be taken apart safely, or a workflow's own commit (a re-run promotion
  // falls outside its run's window and would look unapproved)
  const never = (c) => c.tagged || c.unit || c.botMade;
  for (const c of judged.filter((x) => x.violation)) {
    // undoing a merge takes everything it brought in, approved and unrelated work included
    const bundle = c.codeCommits > 1;
    if (!never(c) && !bundle) revert.add(c.sha);
    const lacking = (c.merged ?? []).filter((m) => m.lacking).map((m) => `${m.sha.slice(0, 8)} "${m.subject}"`);
    const left = bundle && !never(c) ? ` (not reverted automatically: it is a merge of ${c.codeCommits} code commits. Without the trailer: ${lacking.join(", ") || "the merge commit's own changes"})` : never(c) ? " (not reverted automatically)" : "";
    alerts.push(`${c.sha.slice(0, 8)} "${c.subject}" changes protected files without the approval trailer: ${c.protectedFiles.join(", ")}${left}`);
  }
  const code = judged.filter((c) => c.code && !c.guardRevert);
  let forTests = false;   // does the plan undo anything because of failing tests?
  if (headTests === "recovered") alerts.push("Tests failed on the pushed commit but pass on the newest branch with nothing undone (the data changed since, or a test is flaky). Nothing was reverted for the tests.");
  if (headTests === "unexplained") alerts.push("Tests fail on the newest branch with these commits and also with them undone, so they are not the cause (bad data, or something older). Nothing was reverted for the tests: the branch needs a fix.");
  if (headTests === "superseded") alerts.push("Tests fail, and more code landed while they were running, so there is no single commit to undo. Nothing was reverted for the tests: the branch needs a fix by hand.");
  if (headTests === "fail") {
    // everything that could be to blame: the unchecked code, and any model file a workflow promoted in the same stretch
    const suspects = judged.filter((c) => !c.guardRevert && (c.code || (c.bot && c.protectedFiles.length > 0)));
    const count = suspects.reduce((n, c) => n + c.codeCommits, 0);
    const named = suspects.map((c) => `${c.sha.slice(0, 8)} "${c.subject}"${c.codeCommits > 1 ? ` (a merge of ${c.codeCommits} code commits)` : ""}`).join(", ");
    if (baseTests !== "pass") alerts.push("Tests fail, and they also fail at the last checked commit (or that could not be tested), so no commit here is to blame. Nothing was reverted for the tests: main needs a fix.");
    else if (!suspects.length) alerts.push("Tests fail but no unchecked code commit exists (only data changed). Nothing was reverted for the tests: look at the data.");
    else if (suspects.some((c) => c.unit)) alerts.push("Tests fail, but the new history does not sit on top of the last checked commit (a branch was fast-forwarded), so it is not reverted automatically.");
    else if (count > 1) alerts.push(`Tests fail, and ${count} unchecked code commits could be the cause. The guard only undoes a single one, so nothing was reverted for the tests. Look at: ${named}`);
    else if (suspects[0].tagged) alerts.push("Tests fail after a guard revert. It is never undone automatically: main needs a fix by hand.");
    else if (suspects[0].botMade) alerts.push(`Tests fail and the only unchecked commit was made by a workflow, which is never undone automatically: ${named}`);
    else { forTests = true; revert.add(suspects[0].sha); alerts.push(`Tests fail with this commit and passed before it: ${named}`); }
  }
  const list = judged.filter((c) => revert.has(c.sha)).reverse();   // newest first
  const workflowFiles = [...new Set(judged.filter((c) => c.violation || revert.has(c.sha)).flatMap((c) => c.files.filter(isWorkflow)))];
  return { revert: list.map((c) => c.sha), workflowFiles, alerts, forTests };
}

/* ---------------- git */
export const git = (cwd, args, opts = {}) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 100e6, stdio: ["pipe", "pipe", "pipe"], ...opts });
const lines = (s) => s.split("\n").filter(Boolean);
const changed = (cwd, a, b) => lines(git(cwd, ["diff", "--name-only", "--no-renames", a, b]));
const blob = (cwd, ref, path) => { try { return git(cwd, ["rev-parse", "-q", "--verify", `${ref}:${path}`]).trim(); } catch { return null; } };
const content = (cwd, ref, path) => (blob(cwd, ref, path) ? git(cwd, ["show", `${ref}:${path}`]) : "");
const protectedIn = (cwd, a, b, files, cfg) => files.filter((f) => isProtected(f, cfg) && (!cfg.keyed?.[f] || keyedChange(content(cwd, a, f), content(cwd, b, f), cfg.keyed[f])));
const oneCommit = (cwd, sha, cfg) => {
  const files = changed(cwd, `${sha}^1`, sha);
  const [subject, ...body] = git(cwd, ["show", "-s", "--format=%s%n%B", sha]).split("\n");
  return { sha, subject, message: body.join("\n"), files, protected: protectedIn(cwd, `${sha}^1`, sha, files, cfg) };
};
const meta = (cwd, sha) => {
  const [subject, email, date, parents, ...body] = git(cwd, ["show", "-s", "--format=%s%n%ce%n%cI%n%P%n%B", sha]).split("\n");
  return { sha, subject, email, date, parents: parents.split(" "), message: body.join("\n") };
};

export function readCommits(cwd, base, head, cfg) {
  if (git(cwd, ["rev-parse", head]).trim() === git(cwd, ["rev-parse", base]).trim()) return [];
  // base is not on head's first-parent line (a branch that merged main was fast-forwarded onto it): walking the line would
  // judge main's own, already checked work. Judge the net change as ONE unit, with the new commits' own trailers.
  if (!lines(git(cwd, ["rev-list", "--first-parent", head])).includes(git(cwd, ["rev-parse", base]).trim())) {
    const files = changed(cwd, base, head), top = meta(cwd, git(cwd, ["rev-parse", head]).trim());
    return [{ ...top, unit: true, files, protected: protectedIn(cwd, base, head, files, cfg),
      merged: lines(git(cwd, ["rev-list", "--no-merges", `${base}..${head}`])).map((m) => oneCommit(cwd, m, cfg)) }];
  }
  return lines(git(cwd, ["rev-list", "--first-parent", "--reverse", `${base}..${head}`])).map((sha) => {
    const { parents, ...c } = meta(cwd, sha);
    Object.assign(c, { files: changed(cwd, `${sha}^1`, sha) });
    c.protected = protectedIn(cwd, `${sha}^1`, sha, c.files, cfg);
    if (parents.length > 1) c.merged = lines(git(cwd, ["rev-list", "--no-merges", `${sha}^1..${sha}^2`])).map((m) => oneCommit(cwd, m, cfg));
    const named = [...c.message.matchAll(new RegExp(`^${REVERT_TAG} ([0-9a-f]{40})$`, "gm"))].map((m) => m[1]);
    if (named.length) c.restoresTo = c.protected.every((f) => blob(cwd, sha, f) === blob(cwd, `${named.at(-1)}^1`, f)) ? named.at(-1) : null;   // listed newest first
    return c;
  });
}

/* The first install: the last checked commit has no guard, so there was nothing to hold anyone to. Nothing is judged. */
export const firstInstall = (cwd, base) => !blob(cwd, base, "scripts/ops/guard.mjs");

/* Everything that is code (not data), as one hash: what was tested must be what gets pushed, whatever data arrived since. */
export function codeHash(cwd, rev, cfg) {
  const code = lines(git(cwd, ["ls-tree", "-r", rev])).filter((l) => { const f = l.split("\t")[1]; return !matches(f, cfg.data) || isProtected(f, cfg); });
  return createHash("sha256").update(code.join("\n")).digest("hex");
}

/* Undo the commits (newest first) in a commit on top of the current branch (or `onto`), checked out here; nothing is pushed. Left as
   they are: data files (bots keep writing them) and .github/workflows (GITHUB_TOKEN may not change those). All or
   nothing: a conflict throws. */
const fetchTip = (cwd, remote, branch) => { git(cwd, ["fetch", "-q", remote, `refs/heads/${branch}`]); return git(cwd, ["rev-parse", "FETCH_HEAD"]).trim(); };

export function buildRevert(cwd, shas, cfg, { remote = "origin", branch = BRANCH, onto } = {}) {
  const exclude = [".github/workflows/**", ...cfg.data].map((p) => `:(top,exclude,glob)${p}`);
  git(cwd, ["checkout", "-q", "-f", "--detach", onto ?? fetchTip(cwd, remote, branch)]);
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
  return git(cwd, ["rev-parse", "HEAD"]).trim();
}

/* Push that revert, never forcing, and only if its code is exactly the code whose tests passed (`tested`). */
export function revertAndPush(cwd, shas, cfg, { remote = "origin", branch = BRANCH, tries = 5, tested } = {}) {
  for (let t = 1; t <= tries; t++) {
    const made = buildRevert(cwd, shas, cfg, { remote, branch });
    if (!made) return null;
    if (codeHash(cwd, made, cfg) !== tested) throw new Error("the revert was not tested with this code (main changed since the tests, or they did not pass)");
    try { git(cwd, ["push", "-q", remote, `${made}:refs/heads/${branch}`]); return made; }
    catch (e) { if (t === tries) throw new Error(`could not push the revert after ${tries} tries: ${String(e.stderr ?? e.message).trim().slice(0, 300)}`); }
  }
}

/* Before anything is undone. runTests() runs the checks on what is checked out: 0 pass, 1 fail, anything else = could not
   run. One snapshot of the branch is used for both questions, so both are asked against the same data:
   1. with nothing undone, do the tests still fail? (two goes; a pass on either means nothing is reverted for them)
   2. with the commits undone, do they pass? (only then is `tested` set, and only `tested` code can be pushed) */
export function prepare({ cwd, judged, headTests, baseTests, cfg, runTests, remote = "origin", branch = BRANCH, log = console.log }) {
  let plan = decide(judged, { headTests, baseTests });
  const reverting = cfg.mode === "revert";
  if (!plan.forTests && !(reverting && plan.revert.length)) return { headTests, tested: null };
  const now = fetchTip(cwd, remote, branch);
  const passes = (rev) => {
    git(cwd, ["checkout", "-q", "-f", "--detach", rev]);
    git(cwd, ["clean", "-qfdx"]);
    const rc = runTests();
    if (rc !== 0 && rc !== 1) throw new Error(`the checks could not be set up on ${rev.slice(0, 8)}`);
    return rc === 0;
  };
  if (plan.forTests && (passes(now) || passes(now))) {
    log(`::warning::the tests pass on the newest ${branch} (${now.slice(0, 8)}) with nothing undone: nothing is reverted for them`);
    headTests = "recovered";
    plan = decide(judged, { headTests, baseTests });
  }
  // report mode pushes nothing, so there is no revert to test. A conflict is reported by `act`.
  // code that landed since the tested commit is unchecked too: the one commit is no longer the only one
  const head = judged.at(-1).sha;
  const newer = plan.forTests && readCommits(cwd, head, now, cfg).some((c) => c.files.some((f) => !matches(f, cfg.data) || (c.protected ?? []).includes(f)));
  if (newer) {
    headTests = "superseded";
    plan = decide(judged, { headTests, baseTests });
  }
  if (!reverting || !plan.revert.length) return { headTests, tested: null };
  const build = () => { try { return buildRevert(cwd, plan.revert, cfg, { onto: now }); } catch (e) { log(`::warning::${e.message}`); return null; } };
  let made = build();
  if (!made) return { headTests, tested: null };
  if (passes(made)) return { headTests, tested: codeHash(cwd, made, cfg) };
  log("::error::the tests do not pass on the tree a revert would produce: nothing will be reverted for them");
  if (plan.forTests) {
    headTests = "unexplained";
    plan = decide(judged, { headTests, baseTests });
    // commits without approval are still to be undone, on their own, if that passes
    made = plan.revert.length ? build() : null;
    if (made && passes(made)) return { headTests, tested: codeHash(cwd, made, cfg) };
  }
  return { headTests, tested: null };
}

/* ---------------- GitHub */
export const defaultGh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 50e6 }) || "null");
export function runWindows(repo, gh = defaultGh, now = () => Date.now()) {
  const cache = new Map();
  return (workflow, date) => {
    if (!cache.has(workflow)) cache.set(workflow, gh([`repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(BRANCH)}&per_page=50`]).workflow_runs);
    const t = Date.parse(date);
    return cache.get(workflow).some((r) => t >= Date.parse(r.run_started_at ?? r.created_at) - 60_000 && t <= (r.status === "completed" ? Date.parse(r.updated_at) : now()) + 60_000);
  };
}

export const issueBody = ({ base, head, plan, outcome, runUrl, branch = BRANCH }) => `The guard on ${branch} found a problem in \`${base.slice(0, 8)}..${head.slice(0, 8)}\`.

${plan.alerts.map((a) => `- ${a}`).join("\n")}

**What was done:** ${outcome}
${plan.workflowFiles.length ? `\n**BY HAND, NOW:** these workflow files were changed by the offending commit(s) and the guard is not allowed to change them back: ${plan.workflowFiles.join(", ")}\n` : ""}
Run: ${runUrl}
<!-- guard:${head} -->`;

export function act({ cwd, base, head, cfg, judged, headTests, baseTests, tested, repo, runUrl, branch = BRANCH, gh = defaultGh, run = (a) => execFileSync("gh", a, { encoding: "utf8" }), push = revertAndPush, log = console.log }) {
  const plan = decide(judged, { headTests, baseTests });
  if (!plan.alerts.length) return { bad: false, plan, reverted: null };
  let outcome, reverted = null;
  if (!plan.revert.length) outcome = "Nothing was reverted. The branch is as it was pushed.";
  else if (cfg.mode !== "revert") outcome = `Report only (mode "${cfg.mode}"): nothing was reverted.`;
  else {
    try {
      const files = judged.filter((c) => plan.revert.includes(c.sha)).flatMap((c) => c.files);
      reverted = push(cwd, plan.revert, cfg, { tested, branch });
      outcome = reverted ? `Reverted in ${reverted.slice(0, 8)}. To bring a change back once Brian approves it, commit it again with the trailer.` : "Nothing could be reverted (only workflow or data files were involved).";
      if (reverted) {
        // a push made with GITHUB_TOKEN starts nothing, but a workflow_dispatch made with it does
        for (const wf of ["pages.yml", ...(files.some((f) => f.startsWith("workers/scheduler/")) ? ["deploy-scheduler.yml"] : [])]) {
          if (branch !== "main") { outcome += ` Rehearsal on ${branch}: ${wf} NOT started.`; continue; }
          try { run(["api", "-X", "POST", `repos/${repo}/actions/workflows/${wf}/dispatches`, "-f", "ref=main"]); outcome += ` Started ${wf}.`; }
          catch { outcome += ` COULD NOT start ${wf}: start it by hand, the live site or Worker may still run the reverted code.`; }
        }
      }
    } catch (e) { outcome = `THE REVERT FAILED, ${branch} still holds the change: ${e.message}`; }
  }
  log(`::error title=Guard::${plan.alerts.join(" | ").slice(0, 500)}`);
  log(outcome);
  const real = branch === "main", label = real ? LABEL : REHEARSAL_LABEL;
  const open = gh([`repos/${repo}/issues?state=open&labels=${label}&per_page=100`]);
  if (!open.some((i) => String(i.body ?? "").includes(`<!-- guard:${head} -->`))) {
    run(["api", "-X", "POST", `repos/${repo}/issues`, "-f", `title=${real ? "" : "REHEARSAL "}GUARD: ${plan.revert.length && reverted ? `a push to ${branch} was reverted` : `${branch} needs attention`} (${head.slice(0, 8)})`,
      "-f", `body=${issueBody({ base, head, plan, outcome, runUrl, branch })}`, "-f", `labels[]=${label}`, ...(real ? ["-f", `assignees[]=${repo.split("/")[0]}`] : [])]);
  }
  return { bad: true, plan, reverted };
}

/* ---------------- command line */
function main([cmd, ...rest], env = process.env) {
  const opt = (n) => rest[rest.indexOf(`--${n}`) + 1];
  const cwd = process.cwd(), base = opt("base"), head = opt("head"), repo = env.REPO;
  // these arrive from another job's outputs: take nothing but what they can legitimately be
  for (const [n, v] of [["base", base], ["head", head]]) if (!/^[0-9a-f]{40}$/.test(v ?? "")) { console.log(`::error title=Guard::--${n} is not a commit id`); return 1; }
  const out = (k, v) => { if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`); };
  const cfg = loadConfig();
  // main was rewritten: the last checked commit is no longer in it
  try { git(cwd, ["merge-base", "--is-ancestor", base, head]); }
  catch { console.log("::error title=Guard::the last checked commit is not in main any more: history was rewritten (force push). Check main by hand."); process.exit(1); }
  const inWindow = runWindows(repo);
  if (firstInstall(cwd, base)) console.log("::warning::first install: the last checked commit has no guard, so nothing is judged");
  const judged = firstInstall(cwd, base) ? [] : readCommits(cwd, base, head, cfg).map((c) => judge(c, cfg, inWindow));
  if (cmd === "plan") {
    const code = judged.filter((c) => c.code);
    console.log(`${judged.length} unchecked commit(s), ${code.length} with code, ${judged.filter((c) => c.violation).length} protected without approval`);
    out("needs_tests", code.some((c) => !c.guardRevert));
    return 0;
  }
  const results = { headTests: opt("head-tests"), baseTests: opt("base-tests") };
  if (![results.headTests, results.baseTests].every((r) => ["pass", "fail", "skipped", "recovered", "unexplained", "superseded"].includes(r)) && cmd !== "plan") { console.log("::error title=Guard::unknown test result"); return 1; }
  if (cmd === "prepare") {
    const script = join(dirname(fileURLToPath(import.meta.url)), "guard-tests.sh");
    const clean = { ...env }; delete clean.GH_TOKEN;
    const runTests = () => spawnSync("bash", [script, cwd, base], { stdio: "inherit", env: clean }).status ?? 3;
    const made = prepare({ cwd, judged, ...results, cfg, runTests });
    out("head_tests", made.headTests);
    out("tested", made.tested ?? "");
    return 0;
  }
  const r = act({ cwd, base, head, cfg, judged, ...results, tested: opt("tested"), repo, runUrl: env.RUN_URL });
  out("bad", r.bad);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
