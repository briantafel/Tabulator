#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * The text of the archive-failure issue comment, built from the run's manifest (out/manifest.json), so it says WHICH
 * sources failed and whether the paid source was fine. Before 2026-12-21 it always said "a gap in the archive cannot be
 * refilled later", even when only ECCC (which later runs re-read) failed and the paid snapshot was safe.
 *
 *   RUN_URL=... node scripts/archive/alert-text.js out/manifest.json   (prints Markdown)
 *   other facts come from env: COLLECT_OUTCOME, HINDCAST_OUTCOME, MANIFEST_OUTCOME, PROJCOMMIT_OUTCOME, PACKAGE_OUTCOME,
 *   UPLOAD_OUTCOME (the workflow's step outcomes).
 *
 * The paid source is called "the paid source" and its error text is never quoted: the issue is public (same rule as the
 * run annotations in collect.js).
 * ------------------------------------------------------------------ */
import { readFileSync } from "node:fs";

export const PAID = "snow-forecast";
/* What a later run covers again, so a failed read is not a permanent hole unless the source stays down longer than this.
   Only sources whose code re-reads a rolling window (snotel.js: 36 h hourly + 3 d daily; eccc-daily.js: LIVE_DAYS 30;
   bc-asws.js: the season file). Everything else is a snapshot as issued: a missed one stays missed. */
export const REFETCHABLE = { snotel: "3 days", "eccc-daily": "30 days", "bc-asws": "the whole season file" };

const clean = (t, n = 300) => String(t ?? "").replace(/[\r\n]+/g, " ").slice(0, n);

export function alertBody({ runUrl, manifest, outcomes = {} }) {
  const lines = ["Run: " + runUrl, ""];
  const src = manifest?.sources ?? null;
  const failedUpload = [];
  if (outcomes.manifest === "failure") failedUpload.push("the run manifest could not be uploaded to R2, so this attempt is NOT recorded in runs/");
  if (outcomes.package === "failure") failedUpload.push("packaging failed, so nothing from this run reached R2");
  if (outcomes.upload === "failure") failedUpload.push("the upload to R2 failed, so nothing from this run is in the bucket");
  if (outcomes.hindcast === "failure") failedUpload.push("the hindcast import failed (the files stay in imports/ to retry)");
  if (outcomes.projcommit === "failure") failedUpload.push("pushing sf-elevations.json to main failed after 3 tries (no data is lost; the next run pushes it)");

  if (!src) {
    lines.push("No manifest was written, so what Collect did is unknown: treat the paid source as NOT collected.",
      "A gap in the archive cannot be refilled later. If the run shows as cancelled, the job hit its time limit (or someone cancelled it by hand).");
  } else {
    const paid = src[PAID];
    const failed = Object.entries(src).filter(([n, s]) => n !== PAID && !s.ok);
    const okNames = Object.entries(src).filter(([, s]) => s.ok).map(([n]) => n);
    if (manifest.collect?.complete === false) lines.push(`Collect did NOT finish (it was stopped while running "${manifest.collect.running ?? "?"}"); the sources below are those that completed.`);
    if (!paid) lines.push("The paid source: not part of this run.");
    else if (paid.ok) lines.push(`The paid source: OK (${paid.attempt?.pagesOk ?? "?"}/${paid.attempt?.pagesTotal ?? "?"} pages, status ${paid.attempt?.status ?? "ok"}). Its snapshot is safe in this run.`);
    else lines.push(`The paid source FAILED (status ${paid.attempt?.status ?? "unknown"}, ${paid.attempt?.pagesOk ?? 0}/${paid.attempt?.pagesTotal ?? "?"} pages ok). Its snapshot for this cycle is missing; a retry may have been started (see the run).`);
    if (failed.length) {
      lines.push("", "Other sources that failed:");
      for (const [n, s] of failed) lines.push(`- ${n}: ${clean(s.error ?? (s.failures?.length ? s.failures.slice(0, 2).join(" | ") : "returned ok=false"))}${REFETCHABLE[n] ? ` (re-read by later runs: ${REFETCHABLE[n]})` : " (a snapshot as issued: cannot be refilled)"}`);
    }
    if (okNames.length) lines.push("", "Sources that succeeded: " + okNames.join(", "));
    lines.push("");
    const permanent = failed.filter(([n]) => !REFETCHABLE[n]).map(([n]) => n);
    if ((paid && !paid.ok) || permanent.length) {
      lines.push(`A gap in the archive cannot be refilled later (${[...(paid && !paid.ok ? ["the paid source"] : []), ...permanent].join(", ")}), so this is worth a look.`);
    } else if (failed.length) {
      lines.push("Only sources that later runs re-read failed, and the paid source is fine: this is a gap only if the source stays down longer than the window above.");
    }
  }
  if (failedUpload.length) lines.push("", "Also: " + failedUpload.join("; ") + ".");
  lines.push("", "If the run shows as cancelled, the job hit its time limit (or someone cancelled it by hand). The Collect step lists which source failed and why; the manifest in the bucket under runs/ has the details. A failed upload means the secrets or the bucket, not the sources.");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let manifest = null;
  try { manifest = JSON.parse(readFileSync(process.argv[2], "utf8")); } catch { /* none: the text says so */ }
  const e = process.env;
  console.log(alertBody({ runUrl: e.RUN_URL ?? "", manifest, outcomes: { collect: e.COLLECT_OUTCOME, hindcast: e.HINDCAST_OUTCOME, manifest: e.MANIFEST_OUTCOME, projcommit: e.PROJCOMMIT_OUTCOME, package: e.PACKAGE_OUTCOME, upload: e.UPLOAD_OUTCOME } }));
}
