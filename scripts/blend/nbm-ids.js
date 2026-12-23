/* Resort id lists for the blend job's two NBM reads (2026-12-22).
 *
 *   node scripts/blend/nbm-ids.js veto <publicDir>     the resorts the NBM veto covers (the live read)
 *   node scripts/blend/nbm-ids.js record <publicDir>   every other app resort (the record-only read)
 *
 * Prints comma-separated ids, or nothing when forecast.nbmSnowLine is not on. Problems with snow-line.json go to stderr
 * (stdout is the list and nothing else). With the two new switches off, "veto" equals nbmLineResorts().
 */
import { readFile } from "node:fs/promises";
import { vetoScope } from "./nbm-line.js";
import { parseFlags, resolveFlags } from "../../src/lib/flags.js";

const [kind, pub] = process.argv.slice(2);
if (!["veto", "record"].includes(kind) || !pub) { console.error("usage: nbm-ids.js veto|record <publicDir>"); process.exit(2); }
const readJson = async (p) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return null; } };

const on = resolveFlags(parseFlags(await readJson(`${pub}/flags.json`)));
if (on["forecast.nbmSnowLine"]) {
  const wide = on["forecast.snowLineWide"] === true;
  const scope = vetoScope({ far: on["forecast.snowLineFar"] === true, wide, wideDoc: wide ? await readJson(`${pub}/snow-line.json`) : null });
  for (const why of scope.problems) console.error(`::warning title=blend: snow-line.json::${why}`);
  let ids = [...scope.leads.keys()].sort();
  if (kind === "record") {
    const { resorts } = JSON.parse(await readFile(new URL("../../src/data/resorts.json", import.meta.url), "utf8"));
    ids = resorts.filter((r) => !r.archiveOnly && !scope.leads.has(r.id)).map((r) => r.id).sort();
  }
  if (ids.length) console.log(ids.join(","));
}
