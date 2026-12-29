/* The backfill's done markers (backfill/done/<key>.json). Wind jobs keep tens of thousands of markers under the same
   prefix, so the listing goes to a file: execFileSync's 1 MB output buffer overflowed on 2026-12-24, the error was
   swallowed, and two runs refetched everything. A listing that fails throws. It never means "nothing done". */
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "backfill/done/";

/** The keys that have a marker. `aws s3api list-objects-v2` follows every page itself and exits 0 on an empty prefix. */
export function listDoneKeys({ bucket, endpoint }) {
  const dir = mkdtempSync(join(tmpdir(), "done-"));
  try {
    const file = join(dir, "keys.json");
    const fd = openSync(file, "w");
    try {
      execFileSync("aws", ["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", PREFIX, "--query", "Contents[].Key",
        "--output", "json", "--endpoint-url", endpoint], { stdio: ["ignore", fd, "pipe"] });
    } finally { closeSync(fd); }
    const out = readFileSync(file, "utf8").trim();
    const keys = (out ? JSON.parse(out) : null) ?? [];
    return new Set(keys.filter((k) => k.endsWith(".json")).map((k) => k.slice(PREFIX.length, -5)));
  } catch (e) {
    throw new Error(`could not list the done markers (${PREFIX}), so nothing is fetched: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
