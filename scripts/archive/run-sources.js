/* ------------------------------------------------------------------ *
 * Runs the archive's sources one after another for collect.js, each inside a time cap (deadline.js), and keeps
 * <outDir>/manifest.json up to date after EVERY source (atomic write), so a Collect that is killed anyway still leaves a
 * valid manifest of what completed, and the Package/upload steps can send exactly that.
 *
 * A source that runs past its cap is aborted (its fetches throw, its pauses end), recorded as failed with the reason
 * and "aborted: true", and what it had already written stays. It is never silently dropped and never counts as data
 * with zero rows. A source that never got to start because the shared deadline was already spent is recorded the same
 * way ("not run").
 * ------------------------------------------------------------------ */

import { writeFile, rename } from "node:fs/promises";
import { rowSink, sourceContext } from "./common.js";
import { GRACE_MS } from "./deadline.js";

const sec = (ms) => Math.round(ms / 1000);

export function createRunner({ outDir, manifest, budget, wanted = () => true, log = () => {}, now = Date.now, graceMs = GRACE_MS, minRunMs = 1000 }) {
  /* tmp + rename: a reader (or a kill) never sees half a file. Elevations are for the ensembles, not for the record. */
  async function writeManifest() {
    const text = JSON.stringify(manifest, (k, v) => (k === "elevations" ? undefined : v), 1);
    const tmp = `${outDir}/manifest.json.tmp`;
    await writeFile(tmp, text);
    await rename(tmp, `${outDir}/manifest.json`);
  }

  async function run(name, fn) {
    if (!wanted(name)) { log(`  · ${name}: not in this run`); return null; }
    const capMs = budget.capMsFor(name);
    if (capMs < minRunMs) {   // under a second left: not worth starting
      const error = `not run: the collect deadline (${sec(budget.deadlineMs)} s) was already spent when ${name} was due (${sec(budget.elapsedMs())} s used)`;
      log(`  ✗ ${name} — ${error}`);
      manifest.sources[name] = { ok: false, error, notRun: true, rows: 0, seconds: 0 };
      await writeManifest();
      return null;
    }
    manifest.collect.running = name;
    await writeManifest();
    const sink = await rowSink(`${outDir}/rows/${name}.ndjson.gz`);
    const started = now();
    const ac = new AbortController();
    let timer, capped = false, result = null, err = null;
    const work = sourceContext.run({ signal: ac.signal, source: name }, async () => fn(sink, `${outDir}/raw/${name}`, { signal: ac.signal }))   // async: a synchronous throw is a failed source, not a crash
      .then((v) => { result = v; }, (e) => { err = e; });
    // no cap (a job that is not the archive job, deadline.js): never time out (setTimeout(Infinity) would fire at once)
    const timeout = new Promise((resolve) => { if (Number.isFinite(capMs)) timer = setTimeout(() => resolve("cap"), capMs); });
    try {
      if ((await Promise.race([work, timeout])) === "cap") {
        capped = true;
        ac.abort(new Error(`${name} reached its time cap`));
        await Promise.race([work, new Promise((r) => setTimeout(r, graceMs))]);  // let it stop by itself, but never wait long
      }
    } finally { clearTimeout(timer); }
    await sink.close();   // after this a late write by an aborted source is ignored (common.js rowSink)
    const seconds = sec(now() - started);
    const rows = sink.count;
    if (capped) {
      const error = `aborted: ran past its time cap of ${sec(capMs)} s${name === "snow-forecast" ? " (the collect deadline)" : ""} after ${seconds} s; ${rows} rows written before the stop are kept, the source is incomplete`;
      log(`  ✗ ${name} — ${error}`);
      manifest.sources[name] = { ...(result && typeof result === "object" ? result : {}), ok: false, error, aborted: true, partial: rows > 0, capSeconds: sec(capMs), rows, seconds };
    } else if (err) {
      log(`  ✗ ${name} — ${err.message}`);
      manifest.sources[name] = { ok: false, error: err.message, rows, seconds };
    } else {
      manifest.sources[name] = { ...result, rows, seconds };
    }
    manifest.collect.running = null;
    await writeManifest();
    return err ? null : result;   // a capped source that still returned (Snow-Forecast stops cleanly) hands back what it had
  }

  return { run, writeManifest };
}
