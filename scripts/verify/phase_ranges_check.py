#!/usr/bin/env python3
"""Test C: NBM's rain/snow line in the ranges not yet judged. Report only; each range once per stage.

    python3 scripts/verify/phase_ranges_check.py count  r2 <bucket> <account_id> <outDir>              # stage 1, all eight ranges
    python3 scripts/verify/phase_ranges_check.py score  r2 <bucket> <account_id> <outDir> "<ranges>"   # stage 2
    python3 scripts/verify/phase_ranges_check.py stage3 r2 <bucket> <account_id> <outDir> "<ranges>"   # stage 3
    (local: ... local <archiveDir> <outDir> ["<ranges>"])
<ranges>: comma-separated, from RANGE_NAMES. "the Northeast" is run alone.

THE GATES ARE IN claude/prereg-snow-line-tests-2026-12-22.md (commit 950e0e2), "Common rules", "Test C", "Snow boards" and
"Readings of the design". This file builds them and does not restate or change them. Public sources only; nothing is written to the
bucket, the site or a branch. Stage 3 reads slr.json and blend.json at the pinned commit.

count compares no line with any observation: it classifies observations and asks whether each line EXISTS.
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
import sheet_warm_check as SW  # noqa: E402
import snow_level_check as SL  # noqa: E402
import warmcap_far_check as B  # noqa: E402  (pinned inputs, winters, range rule)
import score  # noqa: E402

NE = "the Northeast"
RANGE_NAMES = (NE, "the BC Interior", "the Canadian Rockies", "the Wasatch", "the central Rockies", "the southern Rockies",
               "the northern Rockies", "the Eastern Sierra")
# ECCC days are local standard time; the Eastern zones are added here, the shared table is not edited.
LST = {**SL.LST, "America/Toronto": "Etc/GMT+5", "America/New_York": "Etc/GMT+5"}
LEADS = (1, 2, 3)
BOARD_MAX = 150.0
BOARDS_PER_RESORT = 5        # the prereg's limit; monthly backfills can map more
STAGE2_FILE = B.ROOT / "scripts/verify/phase_stage2.json"   # stage 2 verdicts, entered by hand after each run is read
STAGE3_NBM_WHERE = "hour(issued_at) = 12 AND valid_start < issued_at + INTERVAL 100 HOUR"
SD_COLS = ["station_id", "resort_id", "local_date", "network", "z", "obs", "ours_snow", "nbm_snow"]


# Resorts added to the app after Test C was registered (claude/prereg-snow-line-tests-2026-12-22.md: "the Eastern Sierra (1)").
# They stay out of its population, so what is scored is what was registered (2026-12-23, June Mountain).
ADDED_AFTER_PREREG = frozenset({"june-mountain"})


def range_table(ranges: dict) -> dict:
    """outlook.js RANGES -> {name: resort ids} for the eight ranges (the Rockies and the Sierra go by their sub-range)."""
    out = {n: tuple(sorted(r for r, v in ranges.items() if r not in ADDED_AFTER_PREREG and n in (v.get("range"), v.get("sub")))) for n in RANGE_NAMES}
    empty = [n for n, ids in out.items() if not ids]
    if empty:
        raise SystemExit(f"no resorts for {empty} in RANGES")
    return out


def winter_part(d) -> str | None:
    s = B.season_of(d)
    return "past" if s in B.WINTERS else ("this season" if s else None)


# ============================================================ snow boards (CoCoRaHS)
def km_between(a, b) -> float:
    (la, lo), (lb, lp) = np.radians(a), np.radians(b)
    h = np.sin((lb - la) / 2) ** 2 + np.cos(la) * np.cos(lb) * np.sin((lp - lo) / 2) ** 2
    return float(2 * 6371.0 * np.arcsin(np.sqrt(h)))


def assign_boards(mp, eligible, meta):
    """mp: mapping rows (resort_id, station_id, km, z, lat, lon). The boards are the nearest 5 of each resort within 30 km, as before; each is
    then given to its nearest ELIGIBLE resort (amendment 1: one with both past-winter lines), measured from the station's own
    position, whether or not the archive mapped it to that resort. Dropped if none is within 30 km.
    -> (assigned rows; every chosen board with `nearest`, its resort before the amendment, and `assigned`, NaN if dropped)."""
    mp = mp[mp.km <= 30].sort_values(["km", "resort_id", "station_id"])
    top = mp.groupby("resort_id").head(BOARDS_PER_RESORT)
    nearest = top.drop_duplicates("station_id")[["station_id", "resort_id"]].rename(columns={"resort_id": "nearest"})
    pairs = []
    for s in mp[mp.station_id.isin(nearest.station_id)].drop_duplicates("station_id").itertuples():
        for rid in sorted(eligible):
            at = meta.get(rid, {}).get("latlon")
            d = km_between((s.lat, s.lon), at) if at else np.nan
            if d <= 30:
                pairs.append((rid, s.station_id, d, s.z, s.lat, s.lon))
    got = pd.DataFrame(pairs, columns=["resort_id", "station_id", "km", "z", "lat", "lon"])
    got = got.sort_values(["km", "resort_id", "station_id"]).drop_duplicates("station_id").reset_index(drop=True)
    moves = nearest.merge(got[["station_id", "resort_id"]].rename(columns={"resort_id": "assigned"}), on="station_id", how="left")
    return got, moves.reset_index(drop=True)


def eligible_resorts(om, nbm, meta) -> set:
    """Resorts with a lead-1 line of BOTH kinds on at least one past-winter day. Looks only at whether forecasts exist."""
    ours, theirs = SL.om_days(om, meta), nbm_resort_days(nbm, meta, 1)
    past = [{r for r, d in zip(x.resort_id, x.local_date) if winter_part(d) == "past"} for x in (ours, theirs)]
    return past[0] & past[1]


def days_with_both(om, nbm, meta, ids) -> dict:
    """Past-winter days per resort that have BOTH lines (printed only)."""
    ours, theirs = SL.om_days(om, meta), nbm_resort_days(nbm, meta, 1)
    both = set(zip(ours.resort_id, ours.local_date)) & set(zip(theirs.resort_id, theirs.local_date))
    return {r: sum(1 for x, d in both if x == r and winter_part(d) == "past") for r in sorted(ids)}


def board_losses(moves, obs, before, meta) -> list[dict]:
    """By the board's resort before the amendment: boards and past-winter board-days kept, moved and lost."""
    days = board_days(obs, before, meta)
    days = days[np.array([winter_part(d) == "past" for d in days.local_date], dtype=bool)]
    n = days.groupby("station_id").size().to_dict()
    rows = []
    for rid, g in moves.groupby("nearest"):
        parts = {"kept": g[g.assigned == rid], "moved": g[g.assigned.notna() & (g.assigned != rid)], "lost": g[g.assigned.isna()]}
        rows.append({"resort": rid, **{f"boards_{k}": int(len(x)) for k, x in parts.items()},
                     **{f"days_{k}": int(sum(n.get(v, 0) for v in x.station_id)) for k, x in parts.items()},
                     "moved_to": sorted(parts["moved"].assigned.unique().tolist())})
    return rows


def load_boards(con, base, ids, eligible, meta):
    """-> (assigned mapping: station_id, resort_id, km, z ; observations ; losses by resort)."""
    src = SL.src(base, "cocorahs")
    mp = con.execute(f"""
      SELECT resort_id, station_id, arg_max(value, fetched_at) AS km, arg_max(elevation_m, fetched_at) AS z,
        arg_max(lat, fetched_at) AS lat, arg_max(lon, fetched_at) AS lon FROM {src}
      WHERE kind = 'mapping' AND variable = 'candidate_distance' AND resort_id IN {SL.lit(ids)} GROUP BY ALL""").df()
    every = mp
    mp, moves = assign_boards(every, eligible, meta)
    before = moves.rename(columns={"nearest": "resort_id"}).merge(every[["station_id", "resort_id", "z"]], on=["station_id", "resort_id"])
    sid = SL.lit(moves.station_id) if len(moves) else "('')"
    obs = con.execute(f"""
      SELECT station_id, variable, valid_start, valid_end, value FROM {src}
      WHERE kind = 'observation' AND variable IN ('precip_24h', 'new_snow_24h') AND value IS NOT NULL AND station_id IN {sid}
        AND abs(epoch(valid_end - valid_start) / 3600 - 24) < 0.5
      QUALIFY row_number() OVER (PARTITION BY station_id, variable, valid_start, valid_end ORDER BY fetched_at DESC) = 1""").df()
    losses = board_losses(moves, obs, before, meta)
    return mp, obs[obs.station_id.isin(mp.station_id)], losses


def classify_board(P, S):
    """'snow' / 'rain' / 'mixed' / None: the ECCC manual rule on P (mm) and S (cm); either above 150 (or below 0) is a fault."""
    if not (np.isfinite(P) and np.isfinite(S)) or S < 0 or S > BOARD_MAX:
        return None
    return SL.classify_eccc(P, S)


def board_days(obs, mp, meta):
    """One row per station and window date (the local date of the window's start), with P, S and obs. Both P and S needed."""
    cols = ["station_id", "resort_id", "local_date", "ws", "we", "z", "P", "S", "obs"]
    if obs.empty:
        return pd.DataFrame(columns=cols)
    w = obs.pivot_table(index=["station_id", "valid_start", "valid_end"], columns="variable", values="value", aggfunc="last").reset_index()
    for v in ("precip_24h", "new_snow_24h"):
        if v not in w:
            w[v] = np.nan
    w = w.merge(mp[["station_id", "resort_id", "z"]], on="station_id")
    w = w[w.precip_24h.notna() & w.new_snow_24h.notna() & w.z.notna()].copy()
    w["ws"] = pd.to_datetime(w.valid_start, utc=True)
    w["we"] = pd.to_datetime(w.valid_end, utc=True)
    w["local_date"] = [t.tz_convert(meta[r]["tz"]).date() for t, r in zip(w.ws, w.resort_id)]
    # two windows starting on one local date (a second report that day): the later one is kept
    w = w.sort_values("we").drop_duplicates(["station_id", "local_date"], keep="last")
    w = w.rename(columns={"precip_24h": "P", "new_snow_24h": "S"})
    w["obs"] = [classify_board(p, s) for p, s in zip(w.P, w.S)]
    return w[cols].reset_index(drop=True)


def _ns(values):
    return pd.to_datetime(values, utc=True).values.astype("datetime64[ns]").astype(np.int64)


def board_lines(days, om, nb, meta, lead):
    """days + t, z_fc, nbm_line, ours_snow, nbm_snow. Both lines come from the four 6-hour blocks whose midpoints fall in the
    board's own window; fewer than four, or one without precipitation, = no line. NBM: 12z, `lead` days before the window date."""
    out = days.copy()
    models, cycles, z_fc = {}, {}, {}
    if len(om):
        bl = SL.om_blocks(om)
        bl = bl[bl.precip.notna() & bl.tb.notna()].assign(mid=lambda x: x.vs + pd.Timedelta(hours=3)).sort_values("mid")
        for (rid, model), g in bl.groupby(["resort_id", "model"]):
            models.setdefault(rid, []).append((_ns(g.mid), g.precip.values.astype(float), g.tb.values.astype(float)))
        z_fc = om.groupby("resort_id")["elevation_m"].agg(lambda s: s.dropna().mode().iloc[0] if s.notna().any() else np.nan).to_dict()
    if len(nb):
        w = nb.assign(vs=pd.to_datetime(nb.valid_start, utc=True), iss=pd.to_datetime(nb.issued_at, utc=True))
        w = w.pivot_table(index=["resort_id", "iss", "vs"], columns="variable", values="value", aggfunc="last").reset_index()
        for v in ("precip", "snow_level_min", "snow_level_max"):
            if v not in w:
                w[v] = np.nan
        w["mid"] = w.vs + pd.Timedelta(hours=3)
        for (rid, iss), g in w.sort_values("mid").groupby(["resort_id", "iss"]):
            cycles[(rid, int(iss.timestamp()))] = (_ns(g.mid), g.precip.values.astype(float), g.snow_level_min.values.astype(float),
                                                  g.snow_level_max.values.astype(float))
    cols = {k: [] for k in ("t", "z_fc", "nbm_line", "ours_snow", "nbm_snow")}
    for r in out.itertuples():
        a, b = r.ws.value, r.we.value
        ts = []
        for mid, p, t in models.get(r.resort_id, []):
            i, j = np.searchsorted(mid, a), np.searchsorted(mid, b)
            if j - i == 4:
                ts.append(SL.day_t(list(zip(p[i:j], t[i:j]))))
        t = float(np.mean(ts)) if len(ts) >= 2 else np.nan
        z = z_fc.get(r.resort_id, np.nan)
        z = z if np.isfinite(z) else meta[r.resort_id]["mid_m"]
        z = np.nan if z is None else z
        line = None
        issue = pd.Timestamp(r.local_date, tz="UTC") - pd.Timedelta(days=lead) + pd.Timedelta(hours=12)
        got = cycles.get((r.resort_id, int(issue.timestamp())))
        if got:
            mid, p, lo, hi = got
            i, j = np.searchsorted(mid, a), np.searchsorted(mid, b)
            if j - i == 4 and np.isfinite(p[i:j]).all():
                line = SL.nbm_day_line(list(zip(p[i:j], lo[i:j], hi[i:j])))
        cols["t"].append(t); cols["z_fc"].append(z)
        cols["nbm_line"].append(np.nan if line is None else line)
        cols["ours_snow"].append(bool(SL.ours_snow_at(t, z, r.z)) if np.isfinite(t) and np.isfinite(z) else None)
        cols["nbm_snow"].append(np.nan if line is None else float(r.z >= line))
    for k, v in cols.items():
        out[k] = v
    return out


# ============================================================ loading
def om_lead(con, base, ids, lead):
    return con.execute(f"""
      SELECT resort_id, model, variable, valid_start, valid_end, value, elevation_m FROM {SL.src(base, 'open-meteo-previous-runs')}
      WHERE resort_id IN {SL.lit(ids)} AND period_label = 'previous_day{int(lead)}' AND variable IN ('precip', 'temp_min', 'temp_max', 'temp')
        AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, model, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()


def load_range(con, base, name, ids, meta) -> dict:
    """Stations, gauge truth, temperatures, lead-1 forecasts and NBM of one range. The Northeast: ECCC manual snowfall and boards."""
    SL.LST = LST
    D = SL.load(con, base, list(ids))
    mp = D["map"]
    nbm1 = SL.nbm_days(D["nbm"], meta, 1)
    sn = SL.snotel_days(D["snotel"], mp, meta, nbm1)
    parts = [x for x in ((sn[0] if isinstance(sn, tuple) else pd.DataFrame()), SL.bc_days(D["bc"], mp, meta),
                         SL.eccc_days(D["eccc"], mp, meta)) if len(x)]
    truth = pd.concat(parts, ignore_index=True) if parts else pd.DataFrame(columns=["station_id", "resort_id", "local_date", "network", "P", "dH", "S"])
    out = {"map": mp, "om": {1: D["om"]}, "nbm": D["nbm"], "log": D["log"], "boards": None,
           "align": sn[1] if isinstance(sn, tuple) else "n/a", "tday": SL.station_tday(D["temps"], mp, meta)}
    if name == NE:
        truth = truth[(truth.network == "eccc") & truth["S"].notna()] if "S" in truth else truth.iloc[:0]
        elig = eligible_resorts(D["om"], D["nbm"], meta)
        bmp, bobs, out["board_losses"] = load_boards(con, base, list(ids), elig, meta)
        out["not_eligible"] = sorted(set(ids) - elig)
        out["both_days"] = days_with_both(D["om"], D["nbm"], meta, elig)
        out["boards"] = board_days(bobs, bmp, meta)
        out["log"] = D["log"] + [f"snow boards: {len(bmp)} mapped stations, {len(out['boards'])} station-days with P and S"]
    out["truth"] = truth
    return out


def nbm_resort_days(nb, meta, lead):
    d = SL.nbm_days(nb, meta, lead)
    return d[d.nbm_line.notna()]


# ============================================================ stage 1: counts only
def classified(data, meta) -> pd.DataFrame:
    """Every station-day with an observed class, and whether each line exists for it at lead 1. No line is compared with anything."""
    om1 = data["om"][1]
    have_om = SL.om_days(om1, meta)
    ours = set(zip(have_om.resort_id, have_om.local_date))
    nbm = nbm_resort_days(data["nbm"], meta, 1)
    theirs = set(zip(nbm.resort_id, nbm.local_date))
    cols = ["station_id", "resort_id", "local_date", "network", "z", "obs", "both"]
    parts = []
    if len(data["truth"]):
        x = SL.classify_station_days(data["truth"], data["map"], data["tday"])
        x["both"] = [(r, d) in ours and (r, d) in theirs for r, d in zip(x.resort_id, x.local_date)]
        parts.append(x[cols])
    if data["boards"] is not None and len(data["boards"]):
        x = board_lines(data["boards"], om1, data["nbm"], meta, 1)
        x["both"] = x.t.notna() & x.nbm_line.notna()
        x["network"] = "boards"
        parts.append(x[cols])
    if not parts:
        return pd.DataFrame(columns=cols)
    out = pd.concat(parts, ignore_index=True)
    return out[out.obs.notna()].reset_index(drop=True)


def counts(cl: pd.DataFrame) -> dict:
    """cl: classified() rows. Past winters and this season apart; only the past winters count toward the bar."""
    cl = cl.assign(part=[winter_part(d) for d in cl.local_date])
    out = {}
    for part in ("past", "this season"):
        g = cl[cl.part == part]
        warm = set(g.loc[g.obs.isin(["rain", "mixed"]), "local_date"])
        s = g[g.obs.isin(["snow", "rain"]) & g.local_date.isin(warm)]
        out[part] = {"warm_dates": len(warm), "rain": int((s.obs == "rain").sum()), "snow": int((s.obs == "snow").sum()),
                     "mixed": int((g.obs == "mixed").sum()), "unconfirmed": int((g.obs == "unconfirmed").sum()),
                     "scored": int(len(s)), "scored_with_both_lines": int(s.both.astype(bool).sum()),
                     "stations": {n: {"stations": int(x.station_id.nunique()), "station_days": int(len(x)),
                                      "z_min": float(x.z.min()), "z_median": float(x.drop_duplicates("station_id").z.median()),
                                      "z_max": float(x.z.max())} for n, x in g.groupby("network")}}
    p = out["past"]
    out["enough"] = bool(p["rain"] >= SL.MIN_RAIN and p["snow"] >= SL.MIN_SNOW and p["warm_dates"] >= SL.MIN_DATES)
    return out


# ============================================================ stage 2: phase at the station's height
def station_scores(data, meta, lead) -> pd.DataFrame:
    """Station-days with an observed class and OUR line at `lead` (NBM's where it exists): snow_level_check's method."""
    om = data["om"][lead]
    parts = []
    if len(data["truth"]) and len(om):
        sd, _res = SL.score_snow_level(data["truth"], SL.om_days(om, meta), SL.nbm_days(data["nbm"], meta, lead), data["map"], meta, data["tday"])
        parts.append(sd[SD_COLS])
    if data["boards"] is not None and len(data["boards"]):
        x = board_lines(data["boards"], om, data["nbm"], meta, lead)
        x = x[x.obs.notna() & x.ours_snow.notna()].assign(network="boards")
        parts.append(x[SD_COLS])
    return pd.concat(parts, ignore_index=True) if parts else pd.DataFrame(columns=SD_COLS)


def _hss(c):
    """c: (..., 4) = hits, false alarms, misses, correct rain -> HSS (nan where undefined)."""
    h, f, m, r = c[..., 0], c[..., 1], c[..., 2], c[..., 3]
    n = h + f + m + r
    with np.errstate(invalid="ignore", divide="ignore"):
        exp = ((h + m) * (h + f) + (r + m) * (r + f)) / n
        return np.where(n != exp, (h + r - exp) / (n - exp), np.nan)


def hss_block_range(nbm, ours, o, block, conf, widened, p) -> dict:
    """HSS(nbm) - HSS(ours) with one block-bootstrap range; the draws are shared by both lines."""
    _, b = np.unique(block, return_inverse=True)
    k = int(b.max()) + 1 if len(b) else 0
    if k < 2:
        return {"diff": None, "low": None, "high": None, "blocks": k}
    cells = [np.stack([np.bincount(b, x.astype(float), k) for x in (f & o, f & ~o, ~f & o, ~f & ~o)], axis=1) for f in (nbm, ours)]
    pt = float(_hss(cells[0].sum(0)) - _hss(cells[1].sum(0)))
    if not np.isfinite(pt):
        return {"diff": None, "low": None, "high": None, "blocks": k}
    ind = p["independence"]
    w = np.random.default_rng(ind["seed"]).multinomial(k, np.full(k, 1 / k), ind["draws"])
    d = _hss(w @ cells[0]) - _hss(w @ cells[1])
    ok = np.isfinite(d)
    low, high = score.interval(pt, d[ok], 1 - ok.mean(), k, conf, widened, p)
    return {"diff": pt, "low": low, "high": high, "blocks": k}


def measure_phase(sd: pd.DataFrame) -> dict:
    """sd: station_scores of one range. Past winters, warm-storm dates, station-days observed SNOW or RAIN with both lines."""
    # a boolean array, not a list: an empty list would select no COLUMNS on an empty table (verifier, 2026-12-22)
    sd = sd[np.array([winter_part(d) == "past" for d in sd.local_date], dtype=bool)]
    warm = set(sd.loc[sd.obs.isin(["rain", "mixed"]), "local_date"])
    s = sd[sd.obs.isin(["snow", "rain"]) & sd.local_date.isin(warm) & sd.nbm_snow.notna()]
    o = (s.obs == "snow").values
    ours, nbm = s.ours_snow.values.astype(bool), s.nbm_snow.values.astype(float) == 1
    out = {"rain": int((~o).sum()), "snow": int(o.sum()), "dates": int(s.local_date.nunique()),
           "ours": SL.table(ours, o), "nbm": SL.table(nbm, o), "hss_nbm_minus_ours": {"diff": None, "low": None, "high": None},
           "by_network": {f"{a}/{b}": int(n) for (a, b), n in s.groupby(["network", "obs"]).size().items()}}
    if len(s):
        day = np.array([d.toordinal() for d in s.local_date])
        out["hss_nbm_minus_ours"] = score.widest(
            lambda n, widened: hss_block_range(nbm, ours, o, day // n, B.CONF, widened, B.RANGE_RULE), B.RANGE_RULE)
    return out


def phase_verdict(m: dict) -> str:
    if m["rain"] < SL.MIN_RAIN or m["snow"] < SL.MIN_SNOW or m["dates"] < SL.MIN_DATES:
        return "NOT ENOUGH DATA"
    far, pod, r = m["nbm"]["far"], m["nbm"]["pod"], m["hss_nbm_minus_ours"]
    bars = far <= SL.FAR_MAX + B.EPS and pod >= SL.POD_MIN - B.EPS
    if not bars or (r["high"] is not None and r["high"] < -B.EPS):
        return "FAIL"
    return "PASS" if r["low"] is not None and r["low"] > B.EPS else "UNRESOLVED"


# ============================================================ stage 3: the resort number
def stage3_diff(df):
    day = np.array([d.toordinal() for d in df.local_date])
    r = score.csi_difference(df.cf_veto.values >= 10, df.sheet.values >= 10, df.obs.values >= 10, day, B.CONF, B.RANGE_RULE) \
        if len(df) else {"low": None, "high": None}
    nan = float("nan")
    return (nan if r["low"] is None else r["low"], nan if r["high"] is None else r["high"])


def stage3_range(J) -> dict:
    """J: joined_days of one range, past winters. The all-strata gate of 12-08 with the prereg's range rule."""
    Jn = J[J.nbm_line.notna()]
    groups = {gk: SW.veto_group(Jn[Jn.lead.isin(ls)], diff_range=stage3_diff) for gk, ls in (("L1", (1,)), ("L23", (2, 3)))}
    verdict, _ext = SW.veto_verdict(groups)
    return {"verdict": verdict, "groups": groups, "without_nbm_line": int(len(J) - len(Jn)), "resorts": sorted(Jn.resort_id.unique().tolist())}


# ============================================================ run
def fmt(x, nd=3):
    return B.fmt(x, nd)


def head(title):
    return [f"# {title}", "", f"Generated {datetime.now(timezone.utc):%Y-%m-%d %H:%MZ}. Gates: claude/prereg-snow-line-tests-2026-12-22.md "
            "(commit 950e0e2). Public sources only.", ""]


def write(out, stem, lines, doc):
    txt = "\n".join(lines) + "\n"
    if any(p in txt.lower() for p in SL.PAID):
        raise SystemExit("report names a paid source; refusing to write it")
    (out / f"{stem}.md").write_text(txt)
    (out / f"{stem}.json").write_text(json.dumps(doc, indent=1, default=str))
    print(txt, flush=True)


def run_count(con, base, out, table, meta):
    res = {}
    L = head("Test C stage 1: station counts, no scores")
    L += ["| range | verdict | warm-storm dates | RAIN | SNOW | MIXED | unconfirmed | scored with both lines | this season: dates / RAIN / SNOW |",
          "|---|---|---|---|---|---|---|---|---|"]
    notes = []
    for name, ids in table.items():
        data = load_range(con, base, name, ids, meta)
        c = res[name] = counts(classified(data, meta))
        p, t = c["past"], c["this season"]
        have = set(SL.om_days(data["om"][1], meta).resort_id)
        c["missing_forecast"] = sorted(set(ids) - have)
        L.append(f"| {name} | {'goes to stage 2' if c['enough'] else 'NOT ENOUGH DATA'} | {p['warm_dates']} | {p['rain']} | {p['snow']} | "
                 f"{p['mixed']} | {p['unconfirmed']} | {p['scored_with_both_lines']}/{p['scored']} | {t['warm_dates']} / {t['rain']} / {t['snow']} |")
        notes += [f"- {name}: " + ("; ".join(f"{n} {x['stations']} stations at {x['z_min']:.0f}-{x['z_max']:.0f} m (median {x['z_median']:.0f})"
                                             for n, x in p["stations"].items()) or "no stations")
                  + f"; resorts with no archived forecast: {', '.join(c['missing_forecast']) or 'none'}; SNOTEL day alignment {data['align']}"]
        print(f"counted {name}", flush=True)
    write(out, "phase_count", L + ["", "## Stations and heights by network (past winters)", ""] + notes, res)
    return res


def run_score(con, base, out, table, meta, names):
    res = {}
    L = head("Test C stage 2: phase at the station's own height (lead 1 gated; leads 2 and 3 printed)")
    L += ["| range | lead | verdict | RAIN / SNOW (dates) | NBM FAR / POD | ours FAR / POD | HSS nbm - ours [90%] |", "|---|---|---|---|---|---|---|"]
    for name in names:
        data = load_range(con, base, name, table[name], meta)
        c = counts(classified(data, meta))
        if not c["enough"]:
            res[name] = {"verdict": "NOT ENOUGH DATA", "stage1": c}
            L.append(f"| {name} | 1 | NOT ENOUGH DATA (stage 1) | {c['past']['rain']} / {c['past']['snow']} ({c['past']['warm_dates']}) | | | |")
            continue
        for lead in LEADS[1:]:
            data["om"][lead] = om_lead(con, base, table[name], lead)
        leads = {lead: measure_phase(station_scores(data, meta, lead)) for lead in LEADS}
        res[name] = {"verdict": phase_verdict(leads[1]), "stage1": c, "leads": leads}
        if data.get("board_losses") is not None:
            res[name] |= {k: data[k] for k in ("board_losses", "not_eligible", "both_days")}
        for lead, m in leads.items():
            r, a, b = m["hss_nbm_minus_ours"], m["nbm"], m["ours"]
            L.append(f"| {name} | {lead} | {res[name]['verdict'] if lead == 1 else 'not gated'} | {m['rain']} / {m['snow']} ({m['dates']}) | "
                     f"{fmt(a['far'])} / {fmt(a['pod'])} | {fmt(b['far'])} / {fmt(b['pod'])} | {fmt(r['diff'])} [{fmt(r['low'])}, {fmt(r['high'])}] |")
        print(f"scored {name}", flush=True)
    for name, x in res.items():
        if "board_losses" in x:
            L += ["", f"## Snow boards by nearest resort, past winters ({name}; prereg amendment 1)", "",
                  f"Resorts without both past-winter lines: {', '.join(x['not_eligible']) or 'none'}", "",
                  "Past-winter days with both lines: " + ", ".join(f"{r} {n}" for r, n in x["both_days"].items()), "",
                  "| nearest resort | boards kept / moved / lost | board-days kept / moved / lost | moved to |", "|---|---|---|---|"]
            L += [f"| {r['resort']} | {r['boards_kept']} / {r['boards_moved']} / {r['boards_lost']} | "
                  f"{r['days_kept']} / {r['days_moved']} / {r['days_lost']} | {', '.join(r['moved_to']) or '-'} |" for r in x["board_losses"]]
    write(out, "phase_score", L, res)
    return res


def need_stage2(names, path=None):
    """Stage 3 follows a stage 2 PASS. The verdict is read from phase_stage2.json: {"ranges": {"<range>": {"verdict", "run"}}}."""
    done = json.loads((path or STAGE2_FILE).read_text())["ranges"]
    bad = [n for n in names if (done.get(n) or {}).get("verdict") != "PASS" or not str((done.get(n) or {}).get("run") or "").isdigit()]
    if bad:
        raise SystemExit(f"no stage 2 PASS with a run id in {STAGE2_FILE.name} for: {', '.join(bad)}; stage 3 does not run")


def run_stage3(con, base, out, table, meta, names):
    if NE in names:
        raise SystemExit("the Northeast cannot reach stage 3 (its boards sit in valleys; there are no strict pairs)")
    need_stage2(names)
    params, slr = B.pinned("blend.json"), B.pinned("slr.json")
    res = {}
    L = head("Test C stage 3: the resort number, strict pairs (all-strata gate of 12-08)")
    L += [f"Past winters only. Inputs pinned at {B.PINNED[:7]}.", "",
          "| range | verdict | group | n (dates) | obs >= 10 cm | CSI old -> veto | CSI diff [90%] | FAR old -> veto | cold POD drop |",
          "|---|---|---|---|---|---|---|---|---|"]
    for name in names:
        J, log, _info = SW.joined_days(con, base, list(table[name]), meta, params, slr, LEADS, LEADS, STAGE3_NBM_WHERE)
        J = None if J is None else J[[winter_part(d) == "past" for d in J.local_date]]
        if J is None or J.empty:
            res[name] = {"verdict": "NOT ENOUGH DATA", "why": "no strict pillow pair with forecast and truth", "log": log}
            L.append(f"| {name} | NOT ENOUGH DATA (no strict-pair days) | | | | | | | |")
            continue
        res[name] = stage3_range(J) | {"log": log}
        for gk, g in res[name]["groups"].items():
            v, s = g["veto"]["10"], g["shadow"]["10"]
            L.append(f"| {name} | {res[name]['verdict']} | {gk} | {g['n']} ({g['dates']}) | {g['obs_events10']} | {fmt(s['csi'])} -> {fmt(v['csi'])} | "
                     f"[{fmt(g['csi_diff_ci90'][0])}, {fmt(g['csi_diff_ci90'][1])}] | {fmt(s['far'])} -> {fmt(v['far'])} | {fmt(g['cold_pod_drop'])} |")
    write(out, "phase_stage3", L, res)
    return res


def parse_ranges(text: str) -> list[str]:
    names = [x.strip() for x in text.split(",") if x.strip()]
    bad = [n for n in names if n not in RANGE_NAMES]
    if not names or bad:
        raise SystemExit(f"ranges must be from: {', '.join(RANGE_NAMES)} (got {bad or 'none'})")
    if NE in names and len(names) > 1:
        raise SystemExit("the Northeast runs alone")
    return names


def main(argv):
    if len(argv) < 4 or argv[1] not in ("count", "score", "stage3"):
        print(__doc__)
        raise SystemExit(2)
    kind, mode = argv[1], argv[2]
    n = 5 if mode == "r2" else 4
    names = None if kind == "count" else parse_ranges(argv[n + 1] if len(argv) > n + 1 else "")
    con, base = SL.connect(mode, argv[3:5] if mode == "r2" else argv[3:4])
    out = Path(argv[n])
    out.mkdir(parents=True, exist_ok=True)
    meta = SL.resorts_meta()
    table = range_table(B.node_json("RANGES"))
    SL.RANGES = table            # snow_level_check's range table, from outlook.js
    if kind == "count":
        return run_count(con, base, out, table, meta)
    return (run_score if kind == "score" else run_stage3)(con, base, out, table, meta, names)


if __name__ == "__main__":
    main(sys.argv)
