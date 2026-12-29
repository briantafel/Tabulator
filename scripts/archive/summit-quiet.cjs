/* One issue per summit station of the live-season wind test that has stopped sending (wind-obs.js, SUMMIT_WATCH); closed
 * when the station sends again. Run by wind-obs.yml. Station ids and row times only: never a wind value. */
const fs = require("fs");
const LABEL = "wind-summit-quiet";
const title = (id) => `Summit wind station quiet: ${id}`;

module.exports = async ({ github, context, core, manifest = "out/manifest.json" }) => {
  const summits = JSON.parse(fs.readFileSync(manifest, "utf8")).sources["wind-obs"].summits;
  // the collector died before it could tell: that run is already red with its own issue, and nothing is closed here
  if (!summits) return core.warning("wind-obs gave no summit status: not checked this run");
  const { owner, repo } = context.repo;
  const open = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: "open", labels: LABEL, per_page: 100 });
  for (const [id, s] of Object.entries(summits)) {
    const issue = open.find((i) => i.title === title(id));
    if (s.quiet) {
      core.error(`summit wind station ${id}: no gust row since ${s.since}`);
      if (!issue) await github.rest.issues.create({ owner, repo, title: title(id), labels: [LABEL], assignees: [owner],
        body: `No gust row from ${id} since ${s.since} (over 24 h). The live-season wind test needs this station and NWS keeps only about 7 days.\n\nIf it has sent since (look at the source), run the workflow "Recover NWS wind observations" with stations = ${id} and dry_run off; it prints counts only. Do not open the station's readings: they are held until wind-live-season has its final verdicts.\n\nThis issue closes itself when the collector sees the station again.` });
    } else if (issue && s.sent) {
      // "sent" and not just "not quiet": an unreadable state file resets the clock, which must not close an open alert
      await github.rest.issues.update({ owner, repo, issue_number: issue.number, state: "closed", state_reason: "completed" });
    }
  }
};
