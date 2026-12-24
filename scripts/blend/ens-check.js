/* "More snow than every ensemble member" check (Brian approved 2026-12-23; switch forecast.ensembleWarning).
 *
 * Reads the per-day member extremes scripts/projections/build_dyn.py writes (public/projections-dyn.json,
 * resorts.<id>.extent.<date> = { min, max, n, models }; 51 ECMWF + 31 GEFS members) and marks each sheet day of
 * our blend. It changes no number, ranking or veto: it only ADDS `ens` to days and `ensCheck` to the file.
 *
 *   day.ens = { min, max, n, over }   checked; over = our snow is ABOVE the highest member (equal is not over)
 *   day.ens = { missing: "<why>" }    not checked. Never 0, never to be read as passed.
 *   no day.ens                        not a sheet day (past the sheet's last date), or the switch is off.
 *
 * There is no fallback to any other ensemble file (projections.json). */
export const ENS_MODELS = Object.freeze(["ecmwf_ifs_ens", "gefs"]);
export const ENS_MAX_AGE_H = 36;

/** The oldest of the two models' run times, or why the file cannot be used at all. */
function fileState(doc, nowMs) {
  if (!doc?.resorts || typeof doc.resorts !== "object") return { init: null, why: "projections-dyn.json is missing or unreadable" };
  const absent = ENS_MODELS.filter((m) => !Number.isFinite(Date.parse(doc.inits?.[m])));
  if (absent.length) return { init: null, why: `${absent.join(" and ")} not in the ensemble run` };
  const init = ENS_MODELS.map((m) => doc.inits[m]).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  if (!((nowMs - Date.parse(init)) / 3600e3 <= ENS_MAX_AGE_H)) return { init, why: `ensemble run is over ${ENS_MAX_AGE_H} h old` };
  if (!Object.values(doc.resorts).some((r) => r?.extent)) return { init, why: "projections-dyn.json has no member extremes yet" };
  return { init, why: null };
}

function checkDay(day, resort, why) {
  if (why) return { missing: why };
  if (!resort) return { missing: "resort not in the ensemble file" };
  const e = resort.extent?.[day.date];
  if (!e) return { missing: "day not complete in the ensemble run" };
  const absent = ENS_MODELS.filter((m) => !e.models?.includes(m));
  if (absent.length) return { missing: `${absent.join(" and ")} missing for this day` };
  if (![e.min, e.max].every(Number.isFinite) || !(e.n > 0)) return { missing: "member extremes unreadable" };
  if (!Number.isFinite(day.snow)) return { missing: "no snow number of ours" };
  return { min: e.min, max: e.max, n: e.n, over: day.snow > e.max };
}

/** Adds day.ens to the sheet days of out.resorts and returns { ensCheck, reasons, overDays }.
 *  forecast: public/forecast.json, whose dates are the sheet's days. Without it the sheet days are unknown, so every
 *  day is written as missing. */
export function ensCheck(out, doc, forecast, nowMs) {
  const sheet = new Map((forecast?.resorts ?? []).map((r) => [r.id, (r.days ?? []).map((d) => d.date).filter(Boolean).sort()]));
  const lastAnywhere = [...sheet.values()].map((d) => d.at(-1)).filter(Boolean).sort().at(-1) ?? null;
  const state = fileState(doc, nowMs);
  const why = lastAnywhere ? state.why : "forecast.json is not readable, so the sheet's days are unknown";
  let checked = 0, missing = 0;
  const reasons = {}, overDays = [];
  for (const [id, r] of Object.entries(out.resorts)) {
    // A resort Snow-Forecast does not list still has a sheet as long as everyone else's.
    const last = sheet.get(id)?.at(-1) ?? lastAnywhere;
    for (const day of r.days) {
      if (last && day.date > last) continue;
      day.ens = checkDay(day, doc?.resorts?.[id], why);
      if (day.ens.missing) { missing++; reasons[day.ens.missing] = (reasons[day.ens.missing] ?? 0) + 1; continue; }
      checked++;
      if (day.ens.over) overDays.push({ resort: id, date: day.date, snow: day.snow, max: day.ens.max });
    }
  }
  const status = !checked ? "unchecked" : missing ? "partial" : "ok";
  return { ensCheck: { status, init: state.init, checked, over: overDays.length, missing }, reasons, overDays };
}
