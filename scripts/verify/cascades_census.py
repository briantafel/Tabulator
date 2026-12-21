"""Cascades station census (read-only). AWDB SNOTEL WA+OR, last 5 winters. Writes nothing. Prints between markers."""
import json, math, sys, urllib.request, urllib.parse, datetime as dt
API = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1"
SC = {
 "cascades-stevens": ((-121.177,47.597,-121.003,47.850), [("stevens-pass",47.737,-121.084)]),
 "cascades-crystal": ((-121.575,46.791,-121.405,47.044), [("crystal",46.933,-121.490)]),
 "cascades-baker":   ((-121.761,48.716,-121.583,48.969), [("mt-baker",48.859,-121.671)]),
 "cascades-bachelor":((-121.761,43.844,-121.599,44.097), [("mt-bachelor",43.986,-121.678)]),
 "cascades-hood":    ((-121.762,45.239,-121.670,45.380), [("meadows",45.331,-121.664),("timberline",45.331,-121.711),("skibowl",45.304,-121.768)]),
}
def km(a,b,c,d):
    r=math.pi/180; x=math.sin((c-a)*r/2); y=math.sin((d-b)*r/2)
    return 12742*math.asin(math.sqrt(x*x+math.cos(a*r)*math.cos(c*r)*y*y))
def get(path, params):
    url=API+path+"?"+urllib.parse.urlencode(params)
    req=urllib.request.Request(url,headers={"Accept":"application/json","User-Agent":"tabulator-census"})
    with urllib.request.urlopen(req,timeout=90) as r: return json.load(r)
def probe(u):
    try:
        with urllib.request.urlopen(urllib.request.Request(u,headers={"User-Agent":"tabulator-census"}),timeout=25) as r:
            return r.status, r.read(300).decode("utf8","replace").replace("\n"," ")
    except Exception as e: return "ERR", str(e)[:120]
sts=get("/stations",{"stationTriplets":"*:WA:SNTL,*:OR:SNTL","returnForecastPointMetadata":"false"})
print("AWDB stations WA+OR:",len(sts))
cand=[]
for s in sts:
    lat,lon=s["latitude"],s["longitude"]
    for sc,(bb,chips) in SC.items():
        dn=min((km(lat,lon,c[1],c[2]),c[0]) for c in chips)
        inf=bb[0]<=lon<=bb[2] and bb[1]<=lat<=bb[3]
        if dn[0]<=25 or inf:
            cand.append(dict(scene=sc,id=s["stationTriplet"],name=s["name"],lat=lat,lon=lon,elev_m=round(s["elevation"]*0.3048),elev_ft=s["elevation"],
              begin=s.get("beginDate"),end=s.get("endDate"),d_km=round(dn[0],1),chip=dn[1],in_frame=inf,heldout=dn[0]>=3))
ids=sorted({c["id"] for c in cand})
print("candidate stations:",len(ids))
W0="2021-10-01"; W1=dt.date.today().isoformat()
data={}
for i in range(0,len(ids),10):
    ch=ids[i:i+10]
    res=get("/data",{"stationTriplets":",".join(ch),"elements":"SNWD,WTEQ","duration":"DAILY","beginDate":W0,"endDate":W1,"periodRef":"END"})
    for r in res:
        t=r["stationTriplet"]
        for d in r.get("data",[]):
            el=d["stationElement"]["elementCode"]
            data.setdefault(t,{}).setdefault(el,{}).update({v["date"]:v.get("value") for v in d["values"]})
def wy(d):
    return d.year+1 if d.month>=10 else d.year
def events(t):
    sw=data.get(t,{}).get("SNWD",{}); we=data.get(t,{}).get("WTEQ",{}); out={}
    for ds,v in sw.items():
        d=dt.date.fromisoformat(ds); p=(d-dt.timedelta(days=1)).isoformat()
        if v is None or sw.get(p) is None: continue
        g=v-sw[p]
        if g>=30: continue   # fault
        gw=None
        if we.get(ds) is not None and we.get(p) is not None: gw=we[ds]-we[p]
        out[d]=(g,gw)
    return out
EV={t:events(t) for t in ids}
def storms(daymax,hasge4):
    ds=sorted(d for d,v in daymax.items() if v>=1)  # >=1 in
    runs=[];cur=[]
    for d in ds:
        if cur and (d-cur[-1]).days==1: cur.append(d)
        else:
            if cur: runs.append(cur)
            cur=[d]
    if cur: runs.append(cur)
    return [r for r in runs if any(hasge4.get(d) for d in r)]
def summarize(rows,label):
    sid=sorted({r["id"] for r in rows})
    cnt={}; dm={}; h4={}; ev_by={}
    for t in sid:
        for d,(g,gw) in EV[t].items():
            if g>=1: dm[d]=max(dm.get(d,0),g)
            if g>=4:
                cnt.setdefault(wy(d),set()).add((t,d)); h4[d]=True
    st=storms(dm,h4)
    nst=0; n5=0
    for r in st:
        us=[t for t in sid if all(d in EV[t] for d in r)]
        nst+=1; n5+= len(us)>=5
    per_wy={w:len(v) for w,v in sorted(cnt.items())}
    tot=sum(per_wy.values()); 
    # sensitivity: SNWD>=4in AND SWE gain>=0.1in
    tot2=sum(1 for t in sid for d,(g,gw) in EV[t].items() if g>=4 and gw is not None and gw>=0.1)
    return dict(label=label,stations=len(sid),held=sum(1 for t in sid if any(r["id"]==t and r["heldout"] for r in rows)),
                held_with_ge4=0,per_wy=per_wy,station_dates_ge4=tot,station_dates_ge4_with_swe=tot2,storms=nst,storms_ge5st=n5)
out=[]
for sc in SC:
    rows=[c for c in cand if c["scene"]==sc]
    for c in rows:
        c["n_ge4_5wy"]=sum(1 for d,(g,gw) in EV[c["id"]].items() if g>=4 and wy(d)<=2026)
        c["n_days_with_data"]=len(EV[c["id"]])
    print("\nSCENE",sc)
    for c in sorted(rows,key=lambda c:c["d_km"]):
        print("  STN",json.dumps(c))
    fr=[c for c in rows if c["in_frame"] and c["d_km"]<=25]
    r25=[c for c in rows if c["d_km"]<=25]
    for nm,rr in (("IN_FRAME_AND_25KM",fr),("WITHIN_25KM_ANY_FRAME",r25)):
        s=summarize(rr,nm); 
        s["held_with_ge4"]=sum(1 for c in rr if c["heldout"] and c["n_ge4_5wy"]>0)
        print("  SUM",sc,json.dumps(s)); out.append((sc,nm,rr))
# pooled
for nm in ("IN_FRAME_AND_25KM","WITHIN_25KM_ANY_FRAME"):
    rows=[]; seen=set()
    for sc,n,rr in out:
        if n==nm:
            for c in rr:
                if c["id"] not in seen: seen.add(c["id"]); rows.append(c)
    s=summarize(rows,nm); s["held_with_ge4"]=sum(1 for c in rows if c["heldout"] and c["n_ge4_5wy"]>0)
    print("  POOLED",json.dumps(s))
print("\nPROBES")
for u in ["https://api.nwac.us/v2/","https://nwac.us/data-portal/","https://api.tripcheck.com/","https://www.wcc.nrcs.usda.gov/","https://api.mesowest.net/","https://wsdot.com/travel/real-time/mountainpasses","https://www.ncei.noaa.gov/access/services/data/v1?dataset=daily-summaries&stations=USC00450729&startDate=2025-01-01&endDate=2025-01-03&format=json"]:
    print("  PROBE",u,probe(u))
