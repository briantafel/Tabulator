"""Which of the 28 frozen gauges have daily snow-water readings in the pinned February-April 2024 copies? Counts and dates only: no reading, forecast or score."""
import json, os, sys, tempfile
from pathlib import Path
import duckdb
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "issued"))
from r2 import Store  # noqa: E402
s = Store(f"s3://{os.environ['R2_BUCKET']}"); d = Path(tempfile.mkdtemp())
files = [str(s.get(k, d / k)) for k in s.list("trials/any-snow-2024/gauges/")]
n = {r[0]: r[1:] for r in duckdb.execute(f"SELECT station_id, count(DISTINCT CAST(valid_start AS DATE)), min(CAST(valid_start AS DATE)), max(CAST(valid_start AS DATE)) FROM read_parquet({files}, union_by_name = true, hive_partitioning = false) WHERE source = 'snotel' AND kind = 'observation' AND period_label = 'daily' AND variable = 'swe' AND value IS NOT NULL GROUP BY 1").fetchall()}
meta = {x["stationTriplet"]: x for x in json.loads(s.get("elevwater/ewg-1/meta/stations.json", d / "m.json").read_text())}
for x in json.loads((HERE / "anysnow_2024_stations.json").read_text())["scored"]:
    m = meta.get(x["station_id"], {}); b = [e.get("beginDate") for e in m.get("stationElements") or [] if e.get("elementCode") == "WTEQ" and e.get("durationName") == "DAILY"]
    print("GAUGE", x["resort_id"], x["station_id"], m.get("name"), "days", *(str(v) for v in n.get(x["station_id"], (0, None, None))), "| station begins", m.get("beginDate"), "| snow water begins", b)
