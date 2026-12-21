#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * archive.yml's reading of the run manifest for the relay trial (round 3, 2026-12-21). One copy of each rule, in
 * sf-route.js, so the workflow never carries its own regex or jq logic for them.
 *
 *   node scripts/archive/sf-route-cli.js prev-relay-failed out/manifest.json   → prints 1 or 0
 *       1 = the retry must not go relay-first. Any doubt (unreadable manifest, Collect killed while the paid source
 *       ran, relay refused or faulted on any page) prints 1. Never fails: an error prints 1.
 *   node scripts/archive/sf-route-cli.js problems out/manifest.json            → the scrubbed ::error lines
 *   node scripts/archive/sf-route-cli.js flag "$PREV_RELAY_FAILED"              → prints 1 or 0 (round 4, L4: only unset,
 *       empty or "0" is 0; "true", "yes", "1 " … are 1). Never fails: an error prints 1.
 * Never prints a secret (none is in the manifest) and never names the paid source.
 * ------------------------------------------------------------------ */
import { readFileSync } from "node:fs";
import { prevRelayFailed, prevRelayFailedFlag, routeProblemLines } from "./sf-route.js";

const [cmd, file] = process.argv.slice(2);
const read = () => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
if (cmd === "prev-relay-failed") {
  let v = "1";
  try { v = prevRelayFailed(read()) ? "1" : "0"; } catch { v = "1"; }
  console.log(v);
} else if (cmd === "flag") {
  let v = "1";
  try { v = prevRelayFailedFlag(file) ? "1" : "0"; } catch { v = "1"; }
  console.log(v);
} else if (cmd === "problems") {
  const m = read();
  if (m) for (const l of routeProblemLines(m)) console.log(l);
} else {
  console.error("usage: sf-route-cli.js prev-relay-failed|problems <manifest.json>  |  sf-route-cli.js flag <value>");
  process.exit(2);
}
