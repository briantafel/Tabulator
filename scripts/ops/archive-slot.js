/* Minutes until the Worker (workers/scheduler) next starts archive.yml. Read from the Worker's own SCHEDULE table, so it cannot drift.
 *
 * Used by the watchdog (.github/workflows/watchdog.yml): after an archive run died in setup (before Collect) the watchdog starts a
 * replacement run, EXCEPT when the Worker is about to start one anyway. Both starting would scrape Snow-Forecast (paid) twice in
 * a row for nothing. Prints whole minutes (rounded up); exits 1 with a message if the schedule has no archive entry.
 * NOW_OVERRIDE (ISO time) exists for tests only. */
import { SCHEDULE, DEFAULT_MINUTE } from "../../workers/scheduler/index.js";

export function minutesToNextSlot(now, { file = "archive.yml", schedule = SCHEDULE } = {}) {
  const entries = schedule.filter((s) => s.file === file);
  if (!entries.length) throw new Error(`${file} is not in the Worker schedule`);
  let best = Infinity;
  const base = new Date(now); base.setUTCMinutes(0, 0, 0);
  for (let k = 0; k <= 24 * 8; k++) {
    const hourStart = base.getTime() + k * 3600_000;
    const d = new Date(hourStart);
    for (const s of entries) {
      if (d.getUTCHours() % s.every !== s.offset % s.every) continue;
      if (s.dow !== undefined && s.dow !== d.getUTCDay()) continue;
      const at = hourStart + (s.minute ?? DEFAULT_MINUTE) * 60_000;
      if (at >= now) best = Math.min(best, at);
    }
  }
  if (!Number.isFinite(best)) throw new Error(`no ${file} slot in the next 8 days`);
  return Math.ceil((best - now) / 60_000);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try { console.log(minutesToNextSlot(process.env.NOW_OVERRIDE ? Date.parse(process.env.NOW_OVERRIDE) : Date.now())); }
  catch (e) { console.error(`::error title=Watchdog cannot find the next archive slot::${e.message}`); process.exit(1); }
}
