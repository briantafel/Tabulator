/* CLI for scripts/ops/publish-whole-file-lib.js (read that header). Used by forecast.yml and blend.yml.
 *
 * This file does nothing but run the CLI, unconditionally: there is no "am I the entry point?" check, so no way to load
 * it and exit 0 having done nothing (2026-12-21: such a check was skipped when run via a symlink or a path with spaces).
 * Every run ends in exactly one of: "no change" (exit 0), a publish (exit 0, pushed=true), or ::error:: (exit 1/2).
 *
 *   node scripts/ops/publish-whole-file.js --message MSG [--what SUFFIX] [--tries N] PATH...
 *   --what: appended to the ::error:: text, e.g. " — today's blend is NOT live".
 *   PUBLISH_RETRY_SLEEP_S: seconds between tries (default 10).
 */
import { publish } from "./publish-whole-file-lib.js";

const args = process.argv.slice(2);
let message = null, what = "", tries = 3;
const paths = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--message") message = args[++i];
  else if (args[i] === "--what") what = args[++i] ?? "";
  else if (args[i] === "--tries") tries = Number(args[++i]);
  else paths.push(args[i]);
}
if (!message || !paths.length || !(tries >= 1)) {
  console.log("::error::usage: publish-whole-file.js --message MSG [--what SUFFIX] [--tries N] PATH...");
  process.exit(2);
}
const sleepS = process.env.PUBLISH_RETRY_SLEEP_S === undefined ? 10 : Number(process.env.PUBLISH_RETRY_SLEEP_S);
let r;
try { r = publish({ paths, message, what, tries, sleepS }); }
catch (e) { console.log(`::error::publish-whole-file crashed, nothing published${what}: ${String(e.message).split("\n")[0]}`); process.exit(1); }
process.exit(r.failed ? 1 : 0);
