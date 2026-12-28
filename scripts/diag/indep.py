"""Verifier's own code. One change by forecasting: lead 0 left out (it has no weights and stopped run 52250748047). usage: indep.py pairs.parquet snotel_glob repo_root"""
import sys, json, duckdb, pandas as pd, numpy as np
P,S,R=sys.argv[1:4]
b=json.load(open(R+'/public/blend.json'))
c=duckdb.connect(); c.execute("set timezone='UTC'")
q=c.execute(f"""select resort_id r,region g,local_date d,lead_day l,split sp,split_part(source_label,':',2) m,station_id st,obs_swe_gain_mm s,obs_precip_gain_mm o,fc_amount f
 from '{P}' where source='open-meteo-previous-runs' and not paid and space='liquid' and pair_quality='strict' and tier='mid' and region='California' and lead_day between 1 and 3 and split in('test','live') and local_date<='2026-12-25'""").df()
w=q.pivot_table(index=['r','d','l','sp','st','s','o'],columns='m',values='f').dropna().reset_index()
F=raw=0
for m in ('ecmwf_ifs025','gfs_seamless','gem_seamless'):
    wt=w.l.map(lambda l:b['weights'][str(l)][m]/sum(b['weights'][str(l)].values())); fc=w.l.map(lambda l:b['factors'].get(f'{m}|{l}|California',b['pooled_factors'][f'{m}|{l}']))
    raw=raw+wt*w[m]; F=F+wt*fc*w[m]
w['F'],w['raw']=F,raw; w['d']=pd.to_datetime(w.d)
def rep(t,x):
    y=x[x.F>=50]; ds=np.sort(y.d.unique()); ns=1+(np.diff(ds)>np.timedelta64(2,'D')).sum() if len(ds) else 0
    print(t,len(y),'rows',y[['F','raw','o','s']].mean().round(1).tolist(),'station-days',len(y[['st','d']].drop_duplicates()),'dates',len(ds),'storms',ns)
rep('CA 50+',w); rep('no Bear Valley',w[w.r!='bear-valley']); rep('no Bear/Northstar/Homewood',w[~w.r.isin(['bear-valley','northstar','homewood'])])
rep('no 2025-12-21..26',w[~w.d.between('2025-12-21','2025-12-26')])
# neighbour
n=c.execute(f"""select station_id st,cast(cast(valid_start as timestamptz) as date) d,arg_max(value,fetched_at) v,max(lat) la,max(lon) lo,max(elevation_m) e from read_parquet('{S}',union_by_name=true,hive_partitioning=false)
 where variable='precip_accum' and kind='observation' and period_label='daily' and value is not null and station_id like '%SNTL' group by 1,2""").df()
n['d']=pd.to_datetime(n.d); n=n[n.d<='2026-12-26']
v=n.pivot(index='d',columns='st',values='v'); v=v.reindex(pd.date_range(v.index.min(),v.index.max())); G=v.shift(-1)-v; G=G.where((G>=0)&(G<=150))
L=n.groupby('st')[['la','lo','e']].max(); rad=np.radians
def km(a,b):
    A,B=L.loc[a],L.loc[b]; h=np.sin(rad(A.la-B.la)/2)**2+np.cos(rad(A.la))*np.cos(rad(B.la))*np.sin(rad(A.lo-B.lo)/2)**2; return 12742*np.arcsin(np.sqrt(h))
for area in ('all','CA+NV'):
  T=[s for s in G if area=='all' or s.split(':')[1] in('CA','NV')]
  for lo,hi in ((0,12),(12,25),(25,40)):
    say=[];fell=[];np_=0
    for a in T:
      for z in T:
        if a==z or not lo<=km(a,z)<hi or not abs(L.e[a]-L.e[z])<=300: continue
        x=G[[a,z]].dropna()
        if len(x)<300: continue
        np_+=1; say.append((x[a]*x[z].sum()/x[a].sum()).values); fell.append(x[z].values)
    if not say: continue
    say,fell=map(np.concatenate,(say,fell))
    for t in(25,50): k=say>=t; print(area,lo,hi,'pairs',np_/2,'t',t,'n',k.sum(),'fell/said',round(fell[k].sum()/say[k].sum(),2))
