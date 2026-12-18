/**
 * Failure-issue planning for .github/workflows/regional-eps.yml (2026-12-18). Pure functions, tested in
 * test/regional-eps-issue.test.js; the workflow step only does the GitHub calls.
 *
 * One open issue while the collection fails. A failure whose kind is already on the issue edits the body (silent,
 * no email). A new kind adds one comment. Every LOST line (a run never archived and now gone from the server:
 * permanent loss) always adds a comment; regional_eps.py reports each LOST run exactly once.
 */

const INTRO = "A regional ensemble run (DWD or MeteoSwiss) could not be collected. These files are deleted after ~24 h, " +
  "so a run not collected in time is lost. Each run summary lists which model run failed and why. This issue gets a " +
  "comment for a new kind of failure and for every LOST run; it closes itself on the next green run.";

/** Mask only what changes between repeats of the SAME problem: timestamps, run keys (YYYYMMDDHH), 5+ digit numbers.
 * Status codes (403 vs 404), leads and levels are kept, so different problems never merge. */
export const mask = (l) => l
  .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}(:\d{2})?(:\d{2})?Z?/g, "<time>")
  .replace(/\b\d{10}\b/g, "<run>")
  .replace(/\b\d{5,}\b/g, "#");

export const isLost = (l) => /: LOST\b/.test(l);

const block = (seen, n, runUrl) =>
  `${INTRO}\n\nLatest failing run: ${runUrl}\nFailing runs since this opened: ${n}\n\n` +
  `<!-- seen-failures\n${seen.join("\n")}\nseen-failures -->`;

/** lines: the run's failures (work/failures.txt). issueBody: the open issue's body, or null if none is open.
 * → { create, body, comment } (comment null = no comment). */
export function planIssue(lines, issueBody, runUrl) {
  if (!lines.length) lines = ["the job was cancelled or crashed before writing its summary (see the run log)"];
  const sigs = [...new Set(lines.filter((l) => !isLost(l)).map(mask))];
  const list = (ls) => ls.map((l) => "- " + l).join("\n");
  if (issueBody == null) {
    return { create: true, body: block(sigs, 1, runUrl) + "\n\nFailures:\n" + list(lines), comment: null };
  }
  const m = issueBody.match(/<!-- seen-failures\n([\s\S]*?)\nseen-failures -->/);
  const seen = m ? m[1].split("\n").filter(Boolean) : [];
  const n = parseInt((issueBody.match(/Failing runs since this opened: (\d+)/) || [])[1] || "1", 10) + 1;
  const fresh = lines.filter((l) => isLost(l) || !seen.includes(mask(l)));
  const tail = issueBody.includes("\n\nFailures:\n") ? issueBody.slice(issueBody.indexOf("\n\nFailures:\n")) : "";
  return {
    create: false,
    body: block([...new Set([...seen, ...sigs])], n, runUrl) + tail,
    comment: fresh.length ? `New failure in ${runUrl}:\n` + list(fresh) : null,
  };
}
