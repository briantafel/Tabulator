# dry runs on real data: nothing is uploaded (no secrets in this workflow)
node --test test/wind-world.test.js 2>&1 | tail -8
echo "@@ CHECK"; node scripts/archive/wind-world-tmp-check.js
echo "@@ BACKFILL January 2025"; WW_MODE=backfill WW_DRY=true WW_FROM=2025-01-01 WW_TO=2025-02-01 WW_STATION=mch:gor,imis:ZER1,imis:FOU2,gsa:14308,gsa:14305,mf:73257003,bz:00700WS,smhi:188850,iem:LIMH,jma:16217,ghcnh:NON0SN25115 node scripts/archive/wind-world-run.js bf || echo "exit $?"
echo "@@ BACKFILL Lombardy"; WW_MODE=backfill WW_DRY=true WW_NET=lomb WW_FROM=2026-10-01 WW_TO=2026-11-01 WW_STATION=lomb:848 node scripts/archive/wind-world-run.js bfl || echo "exit $?"
echo "@@ BACKFILL older winter"; WW_MODE=backfill WW_DRY=true WW_FROM=2020-10-01 WW_TO=2020-12-01 WW_STATION=imis:ZER1,mch:gor,gsa:14308,mf:73257003,bz:00700WS,jma:16217 node scripts/archive/wind-world-run.js bf0 || echo "exit $?"
echo "@@ LIVE all"; WW_MODE=live WW_DRY=true node scripts/archive/wind-world-run.js live || echo "exit $?"
echo "@@ PARQUET"; python3 - <<'P'
import duckdb
for d in ["bf","bfl","bf0","live"]:
    try:
        q=f"read_parquet('{d}/flush/pq/**/*.parquet')"
        print(d, duckdb.sql(f"select split_part(station_id,':',1) net, variable, count(*) n, count(distinct station_id) st, round(min(value),1) mn, round(avg(value),1) av, round(max(value),1) mx, min(valid_end) a, max(valid_end) b from {q} where kind='observation' group by 1,2 order by 1,2").fetchall())
    except Exception as e: print(d, e)
P
du -sh bf live bf0 2>/dev/null
