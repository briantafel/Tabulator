"""Made-up data only: no 2023-24 reading, no real forecast."""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import anysnow_2024 as A  # noqa: E402
import old_winters as T  # noqa: E402
from test_old_winters import make  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
TZ = "America/Denver"


def rows(start, days, resorts, water, swe, models=T.OM, drop=()):
    """water(rid, day index) mm per local day, spread evenly; swe gains the same or as given."""
    out, fetched = [], pd.Timestamp("2026-01-01", tz="UTC")
    mid = datetime.fromisoformat(start).replace(tzinfo=ZoneInfo(TZ))
    for rid, sta in resorts:
        t = mid.astimezone(timezone.utc) - timedelta(hours=12); t = t.replace(hour=t.hour // 6 * 6)
        while t < (mid + timedelta(days=days)).astimezone(timezone.utc) + timedelta(hours=12):
            hrs = [int(((t + timedelta(hours=h)).astimezone(ZoneInfo(TZ)).date() - mid.date()).days) for h in range(6)]
            v = sum(water(rid, i) / 24 for i in hrs if 0 <= i < days)
            for m in models:
                for lead in range(1, 5):
                    for var, x in (("precip", v), ("temp_min", -6.0), ("temp_max", -2.0)):
                        if (rid, m, lead, t) not in drop:
                            out.append(dict(source=A.SRC, kind="forecast", resort_id=rid, tier="mid", station_id=None, fetched_at=fetched, valid_start=t,
                                            valid_end=t + timedelta(hours=6), period_label=f"previous_day{lead}", variable=var, value=x, model=m))
            t += timedelta(hours=6)
        tot = 100.0
        for i in range(-1, days):          # a date's reading holds what fell up to the end of that date
            tot += swe(rid, i) if i >= 0 else 0
            out.append(dict(source="snotel", kind="observation", resort_id=None, tier=None, station_id=sta, fetched_at=fetched,
                            valid_start=(mid + timedelta(days=i)).astimezone(timezone.utc), valid_end=None, period_label="daily", variable="swe", value=tot, model=None))
    return pd.DataFrame(out)


def save(df, d, name):
    p = Path(d) / name; p.parent.mkdir(parents=True, exist_ok=True)
    c = duckdb.connect(); c.execute("SET TimeZone = 'UTC'"); c.register("df", df)
    text = [k for k in ("resort_id", "tier", "station_id", "model") if k in df]
    c.execute(f"COPY (SELECT * REPLACE ({', '.join(f'CAST({k} AS VARCHAR) AS {k}' for k in text)}, CAST(valid_start AS TIMESTAMPTZ) AS valid_start, CAST(valid_end AS TIMESTAMPTZ) AS valid_end) FROM df) TO '{p}' (FORMAT parquet)")
    return str(p)


def load(p):
    return duckdb.connect().execute(f"SELECT * FROM read_parquet('{p}')").df()


def st(n=1):
    return [dict(resort_id=f"r{i}", region="Utah" if i % 2 else "Colorado", tz=TZ, station_id=f"s{i}") for i in range(n)]


def test_table_splits_blocks_and_reads_the_gauge(tmp_path):
    amt = [0.0, 24.0, 6.0, 0.0]; gain = [0.0, 20.0, -3.0, 200.0]
    f = save(rows("2025-01-10", 4, [("r0", "s0")], lambda r, i: amt[i], lambda r, i: gain[i] if i < 4 else 0), tmp_path, "a.parquet")
    A.table([f], st(), str(tmp_path / "o.parquet"), [("2025-01-10", "2025-01-13")])
    d = load(tmp_path / "o.parquet"); d = d[(d.lead_day == 1) & (d.source_label.str.endswith("gfs_seamless"))].sort_values("local_date")
    assert d.obs.tolist() == [0.0, 20.0, 0.0]                      # a fall is 0; 200 mm is a fault and stays missing
    # blocks run 00-06 UTC and Denver's midnight is 07 UTC, so an hour's share crosses: 1/6 of the first block belongs to the day before
    assert abs(d.fc_amount.sum() - (24 + 6)) < 4.1 and d.fc_amount.iloc[1] > 19 and (d.fc_temp_c == -4).all()


def test_a_day_with_a_missing_block_is_missing(tmp_path):
    gone = datetime(2025, 1, 11, 12, tzinfo=timezone.utc)
    f = save(rows("2025-01-10", 4, [("r0", "s0")], lambda r, i: 5.0, lambda r, i: 5.0, drop={("r0", "gem_seamless", 2, gone)}), tmp_path, "a.parquet")
    A.table([f], st(), str(tmp_path / "o.parquet"), [("2025-01-10", "2025-01-13")])
    d = load(tmp_path / "o.parquet"); d["day"] = pd.to_datetime(d.local_date).dt.day
    g = d[d.source_label.str.endswith("gem_seamless")]
    assert 11 not in g[g.lead_day == 2].day.tolist() and 11 in g[g.lead_day == 1].day.tolist()


@pytest.fixture
def frozen(tmp_path, monkeypatch):
    """A small made-up world: model fitted on made-up old winters, 20 stations in 2024."""
    make(tmp_path / "p.parquet"); T.old_only(str(tmp_path / "p.parquet"), str(tmp_path / "o.parquet"))
    df = A.EM.load(str(tmp_path / "o.parquet"), str(ROOT / "public/blend.json"))
    m = A.EM.fit_event(df, 2.5)["groups"]["1-3"]
    s = {k: (v.tolist() if isinstance(v, np.ndarray) else v) for k, v in m["st"].items()}
    (tmp_path / "model.json").write_text(json.dumps({"w": m["w"].tolist(), "names": m["names"], "st": s, "cuts": m["cuts"]}))
    (tmp_path / "stations.json").write_text(json.dumps({"scored": st(20)}))
    ru = json.loads(A.RULES.read_text()); ru["result"] = None
    ru["pinned"] = {"public/blend.json": A.sha(ROOT / "public/blend.json")}
    (tmp_path / "rules.json").write_text(json.dumps(ru))
    for k, v in (("MODEL", "model.json"), ("STATIONS", "stations.json"), ("RULES", "rules.json")):
        monkeypatch.setattr(A, k, tmp_path / v)
    rng = np.random.default_rng(3); w = {}
    def water(r, i):
        return w.setdefault((r, i), float(rng.gamma(2, 6)) if i % 9 < 3 else 0.0)
    f = rows("2024-02-03", 88, [(x["resort_id"], x["station_id"]) for x in st(20)], water, lambda r, i: water(r, i) * float(rng.lognormal(0, .3)))
    save(f[f.source == A.SRC], tmp_path, "pulled/x.parquet")
    g = f[f.source == "snotel"]
    save(g, tmp_path, "arch/source=snotel/month=2024-02/a.parquet")
    return tmp_path, df


def test_the_saved_model_gives_the_same_calls(frozen):
    d, df = frozen
    x, t = A.arms(df, A.model())
    p, calls = A.EM.apply_event(x, {"groups": {"1-3": A.model(), "4-7": A.model()}}, 2.5)
    assert ((x.trial >= t).to_numpy() == calls).all() and calls.sum() > 50


def test_one_score_only_and_only_the_window(frozen, capsys):
    d, _ = frozen; bj = str(ROOT / "public/blend.json")
    A.score(str(d / "arch"), str(d / "pulled"), bj, str(d / "out.json"))
    r = json.loads((d / "out.json").read_text())
    assert r["rows"] == 20 * 85 * 3 and r["counts"]["usable_percent"] == 100 and r["storms"] >= 6
    assert r["outcome"] in ("PASS", "WORSE", "NO ANSWER") and r["lo"] <= min(v[0] for v in r["ranges"].values())
    with pytest.raises(T.Refused):
        A.score(str(d / "arch"), str(d / "pulled"), bj, str(d / "out.json"))
    ru = json.loads(A.RULES.read_text()); ru["result"] = "done"; A.RULES.write_text(json.dumps(ru))
    with pytest.raises(T.Refused):
        A.score(str(d / "arch"), str(d / "pulled"), bj, str(d / "new.json"))


def test_a_changed_file_is_refused(frozen):
    d, _ = frozen
    ru = json.loads(A.RULES.read_text()); ru["pinned"]["scripts/trials/old_winters.py"] = "0" * 64; A.RULES.write_text(json.dumps(ru))
    with pytest.raises(T.Refused):
        A.score(str(d / "arch"), str(d / "pulled"), str(ROOT / "public/blend.json"), str(d / "out.json"))


def test_outcomes():
    need = json.loads(A.RULES.read_text())["minimums"]; ok = {k: v for k, v in need.items()}
    assert A.outcome({"lo": .001, "hi": .05}, ok, need) == "PASS"
    assert A.outcome({"lo": -.05, "hi": -.001}, ok, need) == "WORSE"
    assert A.outcome({"lo": -.01, "hi": .05}, ok, need) == "NO ANSWER"
    assert A.outcome({"lo": .001, "hi": .05}, ok | {"storms": 5}, need).startswith("NOT ENOUGH DATA")


def test_luck_alone_rarely_passes():
    """No real gain, 7 storms: the widest of three ranges should pass about 2.5% of the time or less."""
    r = np.random.default_rng(1); n = passed = 0
    for _ in range(150):
        k = 7 * 60; storm = np.repeat(np.arange(7), 60); w = r.normal(0, .5, 7)[storm]
        truth = r.gamma(1, 4, k) * np.exp(w)
        x = pd.DataFrame({"trial": truth * r.lognormal(0, .6, k), "blend": truth * r.lognormal(0, .6, k), "obs": truth, "storm": storm,
                          "local_date": pd.Timestamp("2024-02-06") + pd.to_timedelta(storm * 12 + np.tile(np.arange(60) % 4, 7), "D")})
        q = A.judge(x, 2.5, 1, 200); n += 1; passed += q["lo"] > 0
    assert passed / n <= .05, passed


def test_the_frozen_files_are_what_the_rules_pin():
    ru = json.loads(A.RULES.read_text())
    own = {f: h for f, h in ru["pinned"].items() if f.startswith("scripts/trials/")}      # the others may move on; the score runs from the freezing commit
    assert len(own) == 5 and len(ru["pinned"]) == 11
    for f, want in own.items():
        assert A.sha(ROOT / f) == want, f
