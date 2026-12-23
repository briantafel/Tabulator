"""chain_read.py on a small synthetic archive (made-up numbers): a month edge, a missing source, an unreadable one."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).parent))
import chain_read  # noqa: E402

NOW = "2026-12-02T12:00:00Z"   # 3 days back reaches into November
COLS = ["source", "resort_id", "tier", "station_id", "issued_at", "fetched_at", "valid_start", "valid_end", "period_label",
        "variable", "value", "unit", "model", "member"]


def write(root: Path, source: str, month: str, name: str, rows: list[dict]):
    d = root / f"source={source}" / f"month={month}"
    d.mkdir(parents=True, exist_ok=True)
    nd = d / f"{name}.ndjson"
    nd.write_text("".join(json.dumps({c: r.get(c) for c in COLS} | {"source": source}) + "\n" for r in rows))
    types = {c: "VARCHAR" for c in COLS}
    types.update(issued_at="TIMESTAMPTZ", fetched_at="TIMESTAMPTZ", valid_start="TIMESTAMPTZ", valid_end="TIMESTAMPTZ",
                 value="DOUBLE", member="SMALLINT")
    cols = "{" + ", ".join(f"'{k}': '{v}'" for k, v in types.items()) + "}"
    duckdb.connect().execute(f"COPY (SELECT * FROM read_json('{nd}', format='newline_delimited', columns={cols})) "
                             f"TO '{d / (name + '.parquet')}' (FORMAT parquet)")
    nd.unlink()


def row(**kw):
    base = dict(resort_id="alta", fetched_at="2026-11-30T06:45:00Z", valid_start="2026-12-02T15:00:00Z",
                valid_end="2026-12-02T21:00:00Z", variable="wind_speed", value=40.0, unit="km/h")
    return base | kw


def run(tmp_path: Path, archive: Path):
    out = tmp_path / "out"
    code = chain_read.main([str(out), "--archive", str(archive), "--now", NOW])
    f = out / "wind-sources.json"
    return code, json.loads(f.read_text()) if f.exists() else None


def test_month_edge_missing_source_and_filters(tmp_path, capsys):
    a = tmp_path / "archive"
    write(a, "nws", "2026-11", "2026-11-30T0645Z-1", [row(), row(variable="wind_gust", value=60.0), row(resort_id="not-an-app-resort")])
    write(a, "nws", "2026-12", "2026-12-01T2145Z-2", [row(fetched_at="2026-12-01T21:45:00Z", value=50.0), row(variable="temp", unit="C")])
    write(a, "nws", "2026-11", "2026-11-20T0645Z-3", [row(value=99.0)])   # older than the 3 days looked back
    write(a, "snow-forecast", "2026-12", "2026-12-01T0645Z-4", [
        row(tier="top", station_id="Alta", period_label="am", value=None),
        row(tier="bot", station_id="Alta", period_label="am", value=5.0),
        row(tier="top", station_id="Alta", period_label="pm", value=30.0)])
    write(a, "noaa-hrrr", "2026-12", "2026-12-01T1200Z-hrrr-prof-5", [row(model="hrrr", variable="wind_speed_max")])  # not a -sfc file
    code, doc = run(tmp_path, a)
    assert code == 0
    nws = [s for s in doc["series"] if s["source"] == "nws"]
    assert sorted((s["variable"], s["blocks"][0][2]) for s in nws) == [("wind_gust", 60.0), ("wind_speed", 40.0), ("wind_speed", 50.0)]
    assert {s["resort"] for s in doc["series"]} == {"alta"}
    paid = [s for s in doc["series"] if s["source"] == "snow-forecast"]
    assert {(s["tier"], s["period"], s["blocks"][0][2]) for s in paid} == {("top", "am", None), ("top", "pm", 30.0)}   # null stays null
    assert doc["reads"]["nws"] == {"ok": True, "files": 2, "series": 3, "error": None}
    assert doc["reads"]["nbm"]["files"] == 0 and doc["reads"]["noaa-hrrr"]["files"] == 0
    assert max(s["fetched"] for s in nws) == int(datetime(2026, 12, 1, 21, 45, tzinfo=timezone.utc).timestamp())
    assert "::warning title=wind read empty::nbm" in capsys.readouterr().out


def test_one_unreadable_source_is_a_warning_and_the_paid_name_is_not_printed(tmp_path, capsys):
    a = tmp_path / "archive"
    write(a, "nws", "2026-12", "2026-12-01T2145Z-2", [row()])
    bad = a / "source=snow-forecast" / "month=2026-12"
    bad.mkdir(parents=True)
    (bad / "2026-12-01T0645Z-9.parquet").write_bytes(b"not parquet")
    code, doc = run(tmp_path, a)
    assert code == 0 and doc["reads"]["snow-forecast"]["ok"] is False
    out = capsys.readouterr().out
    assert "a paid source could not be read" in out and "snow-forecast" not in out


def test_nothing_readable_exits_1_and_removes_an_old_file(tmp_path, capsys):
    (tmp_path / "out").mkdir()
    (tmp_path / "out" / "wind-sources.json").write_text("{}")
    code, doc = run(tmp_path, tmp_path / "empty")
    assert code == 1 and doc is None
    assert "::error title=wind read::" in capsys.readouterr().out
