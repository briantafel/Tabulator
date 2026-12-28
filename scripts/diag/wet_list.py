"""Read-only: which station stands for which resort. Prints ids only, no amounts, no forecasts. For freezing the lists in the pre-registration."""
import sys, duckdb
p, w = sys.argv[1:3]
c = duckdb.connect()
print("LIST pairs newest day", c.execute(f"SELECT max(local_date) FROM read_parquet('{p}') WHERE obs_swe_gain_mm IS NOT NULL").fetchone()[0])
for r in c.execute(f"SELECT DISTINCT region, resort_id, station_id, truth_source FROM read_parquet('{p}') WHERE tier='mid' AND pair_quality='strict' AND NOT paid AND obs_swe_gain_mm IS NOT NULL ORDER BY 1,2,3").fetchall(): print("LIST B", *r, sep="|")
for r in c.execute(f"SELECT DISTINCT region, resort_id, station_id FROM read_parquet('{w}') WHERE truth_source='cocorahs' AND NOT paid AND space='snow' ORDER BY 1,2,3").fetchall(): print("LIST A", *r, sep="|")
