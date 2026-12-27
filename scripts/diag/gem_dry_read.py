import duckdb
q = "read_parquet('up/archive/**/*.parquet', union_by_name=true, hive_partitioning=false)"
con = duckdb.connect(); con.execute("SET TimeZone='UTC'")
for r in con.execute(f"""SELECT source, resort_id, variable, count(*), min(valid_start)::VARCHAR, max(valid_end)::VARCHAR, round(min(value),2), round(max(value),2),
  any_value(period_label), any_value(lat), any_value(lon), any_value(elevation_m) FROM {q} WHERE variable IN ('precip','precip_1h','temp') GROUP BY 1,2,3 ORDER BY 1,2,3""").fetchall():
    print(*r)
print("hourly vs 6h water mismatches:", con.execute(f"""SELECT count(*) FROM (SELECT source, resort_id, valid_start, valid_end, value FROM {q} WHERE variable='precip') b
  WHERE abs(b.value - (SELECT sum(value) FROM {q} h WHERE h.variable='precip_1h' AND h.source=b.source AND h.resort_id=b.resort_id AND h.valid_start>=b.valid_start AND h.valid_end<=b.valid_end)) > 0.01""").fetchone()[0])
