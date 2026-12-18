/* Issue de-duplication for the collector failure issues (wind-obs-failure, extra-models-failure).
 * A failure line becomes a signature "<scope>|<state>": scope is who failed (resort, or model-cycle), state is how bad
 * (recoverable / lost / truncated / ...). The issue step posts a comment only for signatures NOT already posted anywhere
 * on the issue (body or any comment), so a repeat is silent but an escalation (recoverable -> LOST) is always posted.
 * CommonJS so actions/github-script can require() it. */
"use strict";

const STATES = [
  [/LOST for good|LOST:|is lost|NOT AVAILABLE|MISSING FILES|WITH \d+ MISSING/i, "lost"],
  [/truncated/i, "truncated"],
  [/no record of when/i, "no-baseline"],
  [/not a network blip|4xx/i, "client-error"],
  [/uncovered since|unreachable|source unreachable/i, "unreachable"],
  [/time limit|time budget/i, "time"],
];

function failureSignature(line) {
  const text = String(line).replace(/^[\s✗-]+/, "");
  const scope = (text.match(/^(?:eccc|nws)\s+([^:\s]+)/) ?? text.match(/^((?:hrrr|hrdps|aigefs)-\d{10})/) ?? [null, text.split(":")[0]])[1];
  const state = (STATES.find(([re]) => re.test(text)) ?? [null, "other"])[1];
  return `${scope}|${state}`;
}

const MARK = /<!--\s*sigs:(\[.*?\])\s*-->/g;
/** Signatures already posted in the given texts (issue body and all comment bodies). */
function postedSignatures(texts) {
  const out = new Set();
  for (const t of texts) for (const m of String(t).matchAll(MARK)) { try { for (const s of JSON.parse(m[1])) out.add(s); } catch { /* ignore a damaged marker */ } }
  return out;
}
/** Signatures in `current` that no earlier post carries. Empty means: stay silent. */
function newSignatures(current, texts) {
  const posted = postedSignatures(texts);
  return [...new Set(current)].filter((s) => !posted.has(s));
}
const marker = (sigs) => `<!-- sigs:${JSON.stringify([...new Set(sigs)].sort())} -->`;

module.exports = { failureSignature, postedSignatures, newSignatures, marker };
