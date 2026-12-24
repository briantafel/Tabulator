/* The "Wind missing at some resorts" issue (label wind-missing). Spec: claude/wind-veto-spec-2026-12-22.md, section 7.
 *
 *   REPO=owner/name RUN_URL=... node scripts/wind/alert.js [--count] [path to wind.json]
 *
 * Run by wind.yml after a publish. Opens on the first published run with a gap; at most one comment a day while gaps
 * last; comments and closes on the first published run with none. A count run does nothing. Resorts and dates only.
 * Any failure is thrown: the run goes red, the file stays published. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { allPages, defaultGh, defaultPost } from "../ops/cancelled-runs.js";

export const LABEL = "wind-missing";
export const TITLE = "Wind missing at some resorts";
export const MARK = "<!-- wind-missing -->";
export const COMMENT_EVERY_MS = 24 * 3600e3;
const LIST_MAX = 500;

export function gapsOf(doc) {
  if (!doc?.resorts || typeof doc.resorts !== "object") throw new Error("wind.json has no resorts");
  return Object.entries(doc.resorts).flatMap(([resort, r]) => r.days.filter((d) => d.windMax === null).map((d) => ({ resort, date: d.date })));
}

/* Pure. comments oldest first. */
export function decide({ gaps, issue, comments = [], now }) {
  if (!gaps) return issue ? "close" : "none";
  if (!issue) return "create";
  const mine = comments.filter((c) => String(c.body ?? "").includes(MARK));
  const last = Date.parse(mine.length ? mine[mine.length - 1].created_at : issue.created_at);
  return now - last >= COMMENT_EVERY_MS ? "comment" : "none";
}

export function body(gaps, runUrl) {
  const listed = gaps.slice(0, LIST_MAX).map((g) => `- ${g.resort} ${g.date}`);
  if (gaps.length > LIST_MAX) listed.push(`- and ${gaps.length - LIST_MAX} more`);
  return `Run: ${runUrl}\n\nNo source had wind for these ${gaps.length} resort-days. The app shows dashes and does not name these resorts the pick.\n\n${listed.join("\n")}\n\n${MARK}`;
}

const defaultClose = (path) => execFileSync("gh", ["api", "-X", "PATCH", path, "-f", "state=closed"], { encoding: "utf8" });

export function alert({ doc, repo, runUrl, count = false, now = Date.now(), gh = defaultGh, post = defaultPost, close = defaultClose, log = console.log }) {
  if (count) { log("count run: the wind-missing issue is not touched"); return "none"; }
  const gaps = gapsOf(doc);
  const issue = gh([`repos/${repo}/issues?state=open&labels=${LABEL}&per_page=1`])?.[0] ?? null;
  const comments = issue && gaps.length ? allPages(gh, `repos/${repo}/issues/${issue.number}/comments`) : [];
  const act = decide({ gaps: gaps.length, issue, comments, now });
  if (act === "create") post(`repos/${repo}/issues`, { title: TITLE, body: body(gaps, runUrl), labels: [LABEL] });
  else if (act === "comment") post(`repos/${repo}/issues/${issue.number}/comments`, { body: body(gaps, runUrl) });
  else if (act === "close") {
    post(`repos/${repo}/issues/${issue.number}/comments`, { body: `Run: ${runUrl}\n\nEvery resort-day has wind again. Closing.\n\n${MARK}` });
    close(`repos/${repo}/issues/${issue.number}`);
  }
  log(`wind-missing issue: ${act} (${gaps.length} gaps)`);
  return act;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--")) ?? fileURLToPath(new URL("../../public/wind.json", import.meta.url));
  const count = args.includes("--count") || args.includes("--count=true");
  const repo = process.env.REPO || process.env.GITHUB_REPOSITORY;
  if (!count && !repo) { console.log("::error title=wind alert::REPO is not set"); process.exit(2); }
  alert({ doc: count ? null : JSON.parse(readFileSync(file, "utf8")), repo, runUrl: process.env.RUN_URL ?? "(no run link)", count });
}
