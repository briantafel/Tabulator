# dry runs on real data: nothing is uploaded (no secrets in this workflow)
echo "@@ CHECK"; node scripts/archive/wind-world-tmp-check.js
echo "@@ BACKFILL full winter"; date -u
WW_MODE=backfill WW_DRY=true WW_FROM=2023-10-01 WW_TO=2024-10-01 WW_STATION=mch:gor,imis:ZER1,gsa:14308,mf:73257003,bz:00700WS,smhi:188850,iem:LIMH,jma:16217,ghcnh:NON0SN25115 node scripts/archive/wind-world-run.js bf || echo "exit $?"
date -u
echo "@@ PARQUET"; python3 - <<'P'
import duckdb
q="read_parquet('bf/flush/pq/**/*.parquet')"
for r in duckdb.sql(f"select split_part(station_id,':',1) net, variable, count(*) n, round(min(value),1) mn, round(avg(value),1) av, round(max(value),1) mx from {q} where kind='observation' group by 1,2 order by 1,2").fetchall(): print(r)
P
du -sh bf/flush/pq bf/raw bf/cache
