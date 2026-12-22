"""Cascades PAIRED census (read-only). Station facts from AWDB; pairing from the archive (R2, read only) or, if R2 fails, from git history.
Writes nothing. Prints between markers. Rules: claude/plan-cascades-scoring-decision-2026-12-21.md (C1, C2 strict pair, W1-W3)."""
import json, math, sys, os, urllib.request, urllib.parse, datetime as dt
from pathlib import Path
import numpy as np, pandas as pd
sys.path.insert(0, str(Path(__file__).parent))
import snow_level_check as SL
import sheet_warm_check as SW

API = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1"
SC = {
 "crystal": ((-121.575,46.791,-121.405,47.044), [("crystal",46.933,-121.490)], ["crystal"]),
 "baker":   ((-121.761,48.716,-121.583,48.969), [("mt-baker",48.859,-121.671)], ["mt-baker"]),
 "hood":    ((-121.762,45.239,-121.670,45.380), [("meadows",45.331,-121.664),("timberline",45.331,-121.711),("skibowl",45.304,-121.768)],
             ["mt-hood-meadows","timberline","mt-hood-skibowl"]),
 "stevens": ((-121.177,47.597,-121.003,47.850), [("stevens-pass",47.737,-121.084)], ["stevens-pass"]),
 "bachelor":((-121.761,43.844,-121.599,44.097), [("mt-bachelor",43.986,-121.678)], ["mt-bachelor"]),
}
C1_LO, C1_HI, DZ, STRICT_KM = 3.0, 17.5, 300.0, 25.0
FT = 0.3048
def km(a,b,c,d):
    r=math.pi/180; x=math.sin((c-a)*r/2); y=math.sin((d-b)*r/2)
    return 12742*math.asin(math.sqrt(x*x+math.cos(a*r)*math.cos(c*r)*y*y))
def get(path, params):
    url=API+path+"?"+urllib.parse.urlencode(params)
    with urllib.request.urlopen(urllib.request.Request(url,headers={"Accept":"application/json","User-Agent":"tabulator-census"}),timeout=90) as r:
        return json.load(r)
def wy(d): return d.year+1 if d.month>=10 else d.year

meta = SL.resorts_meta()
sts = get("/stations",{"stationTriplets":"*:WA:SNTL,*:OR:SNTL","returnForecastPointMetadata":"false"})
print("AWDB stations WA+OR:", len(sts))
cand = []
for s in sts:
    lat, lon = s["latitude"], s["longitude"]; z = s["elevation"]*FT
    for sc,(bb,chips,rids) in SC.items():
        dn = min((km(lat,lon,c[1],c[2]),c[0]) for c in chips)
        pr = [(r, km(lat,lon,*meta[r]["latlon"]), abs(z-meta[r]["mid_m"])) for r in rids if r in meta]
        strict = [r for r,d,dz in pr if d<=STRICT_KM and dz<=DZ+2]  # +2 m only to SHOW a borderline station; flagged below
        if C1_LO<=dn[0]<=C1_HI and strict and sc in ("crystal","baker","hood"):
            cand.append(dict(scene=sc,id=s["stationTriplet"],name=s["name"],lat=lat,lon=lon,z=round(z,1),z_ft=s["elevation"],begin=s.get("beginDate"),end=s.get("endDate"),
                 d_chip=round(dn[0],2),chip=dn[1],in_frame=bb[0]<=lon<=bb[2] and bb[1]<=lat<=bb[3],
                 borderline=all(dz>DZ for r,d,dz in pr if r in strict),pairs=[dict(resort=r,km=round(d,1),mid=meta[r]["mid_m"],dz=round(dz,2)) for r,d,dz in pr if r in strict]))
print("CANDIDATES (C1 3-17.5 km + strict pair):", len(cand), "by scene", {sc: sum(1 for c in cand if c["scene"]==sc) for sc in SC})
for c in cand: print("  STN", json.dumps(c))

ids = sorted({c["id"] for c in cand}); data = {}
res = get("/data",{"stationTriplets":",".join(ids),"elements":"SNWD","duration":"DAILY","beginDate":"2021-10-01","endDate":dt.date.today().isoformat(),"periodRef":"END"})
for r in res:
    for d in r.get("data",[]):
        data.setdefault(r["stationTriplet"],{}).update({v["date"]:v.get("value") for v in d["values"]})
EV = {}
for t in ids:
    sw = data.get(t,{}); out = {}
    for ds,v in sw.items():
        d = dt.date.fromisoformat(ds); p = (d-dt.timedelta(days=1)).isoformat()
        if v is None or sw.get(p) is None: continue
        g = v-sw[p]
        if g>=30: continue
        out[d] = g
    EV[t] = out
for t in ids: print("  DATA", t, "days with a gain value:", len(EV[t]), "first", min(EV[t]) if EV[t] else None)

# ---------------------------------------------------------------- forecast side: archive
rids = sorted({p["resort"] for c in cand for p in c["pairs"]})
fcd = {}  # lead -> set of (resort, date) with proxy sheet AND NBM line
mode = "archive (R2, read only)"
cov = {}
try:
    con, base = SL.connect("r2", [os.environ["R2_BUCKET"], os.environ["R2_ACCOUNT_ID"]])
    ids_sql = SL.lit(rids)
    labels = SL.lit([f"previous_day{l}" for l in (1,2,3)])
    om = con.execute(f"""SELECT resort_id, model, period_label, variable, valid_start, value, elevation_m FROM {SL.src(base,'open-meteo-previous-runs')}
      WHERE resort_id IN {ids_sql} AND period_label IN {labels} AND variable IN ('precip','temp_min','temp_max','temp')
        AND model IN {SL.lit(SL.OM_MODELS)} AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, model, period_label, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    nb = con.execute(f"""SELECT resort_id, issued_at, variable, valid_start, valid_end, value FROM {SL.src(base,'nbm')}
      WHERE resort_id IN {ids_sql} AND parser_version = 'nbm-3' AND ({SW.AS_NBM_WHERE})
        AND variable IN ('precip','snow_level_min','snow_level_max') AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    print("R2 rows: om-prev", len(om), "nbm", len(nb))
    for r in rids:
        cov[r] = dict(om_rows=int((om.resort_id==r).sum()), nbm_rows=int((nb.resort_id==r).sum()))
    print("ARCHIVE COVERAGE", json.dumps(cov))
    params = json.loads((SW.ROOT/"public/blend.json").read_text()); slr = json.loads((SW.ROOT/"public/slr.json").read_text())
    z_fc = om.groupby("resort_id")["elevation_m"].agg(lambda s: s.dropna().mode().iloc[0] if s.notna().any() else np.nan).to_dict()
    md = SW.om_model_days(om, meta); fc = SW.sheet_proxy(md, meta, params, slr, z_fc) if len(md) else pd.DataFrame()
    nbl = SW.nbm_days_leads(nb, meta, (1,2,3))
    if len(fc):
        fc = SW.add_counterfactuals(fc, nbl)
        fc = fc[fc.nbm_line.notna()]
        for l in (1,2,3):
            g = fc[fc.lead==l]; fcd[l] = set(zip(g.resort_id, g.local_date))
    print("PAIRED FORECAST resort-days with proxy sheet + NBM line, by resort and lead:")
    for r in rids:
        print("  FCDAYS", r, {l: sum(1 for (rr,d) in fcd.get(l,()) if rr==r) for l in (1,2,3)},
              "range", (min(d for l in fcd for (rr,d) in fcd[l] if rr==r) if any(rr==r for l in fcd for (rr,d) in fcd[l]) else None),
              (max(d for l in fcd for (rr,d) in fcd[l] if rr==r) if any(rr==r for l in fcd for (rr,d) in fcd[l]) else None))
except Exception as e:  # noqa: BLE001 - loud, then fall back and label it
    print("!!! R2 / ARCHIVE UNREACHABLE OR FAILED:", repr(e)[:300])
    mode = "FALLBACK: git history of public/blend-forecast.json (as issued, nbmLine rows only); NOT the archive"
    sys.path.insert(0, str(Path(__file__).parent)); import nbm_line_check as NL
    df, info = NL.issued_days()
    print("fallback info", info)
    if len(df):
        df = df[(df.src=="nbm")&df.lead.isin([1,2,3])]
        for l in (1,2,3):
            g = df[df.lead==l]; fcd[l] = set(zip(g.resort_id, g.local_date))

# ---------------------------------------------------------------- pairing
print("\nPAIRING MODE:", mode)
anyfc = {}  # (resort,date) -> True if any lead 1-3
for l in fcd:
    for k in fcd[l]: anyfc[k] = True
rows = []
for c in cand:
    rs = [p["resort"] for p in c["pairs"]]
    for d,g in EV[c["id"]].items():
        if g < 4: continue
        p_any = any((r,d) in anyfc for r in rs); p1 = any((r,d) in fcd.get(1,()) for r in rs)
        rows.append(dict(border=c["borderline"],id=c["id"],name=c["name"],scene=c["scene"],date=d,wy=wy(d),gain=g,paired_any=p_any,paired_l1=p1,block=d.toordinal()//7))
E = pd.DataFrame(rows)
E.to_csv("cascades-paired-events.csv", index=False)
print("events >= 4 in, all winters, all 11 stations:", len(E))
print("\nTABLE per station (events = station-days >= 4 in; paired = a lead-1..3 proxy sheet + NBM line exists for a strictly paired resort that day)")
for c in cand:
    e = E[E.id==c["id"]] if len(E) else E
    byw = {int(w): [int(((e.wy==w)).sum()), int(((e.wy==w)&e.paired_any).sum()), int(((e.wy==w)&e.paired_l1).sum())] for w in sorted(e.wy.unique())} if len(e) else {}
    print("  ROW", c["scene"], c["id"], c["name"], "z", c["z"], "d_chip_km", c["d_chip"], "in_frame", c["in_frame"],
          "pairs", [(p["resort"], p["km"], p["dz"]) for p in c["pairs"]], "events_all", len(e), "paired_any", int(e.paired_any.sum()) if len(e) else 0,
          "paired_l1", int(e.paired_l1.sum()) if len(e) else 0, "by_WY[events,paired1-3,paired_l1]", json.dumps(byw))
P = E[E.paired_any] if len(E) else E
print("\nPOOLED (paired, >= 4 in)")
for w in sorted(E.wy.unique()) if len(E) else []:
    q = P[P.wy==w]
    print("  WY", int(w), "events_all", int((E.wy==w).sum()), "station-dates paired", len(q), "stations with >=1", q.id.nunique(), "blocks", q.block.nunique(),
          "by scene", {s:int((q.scene==s).sum()) for s in ("crystal","baker","hood")}, "unpaired-by-no-forecast", int(((E.wy==w)&~E.paired_any).sum()))
print("  ALL station-dates paired:", len(P), "stations with >=1:", P.id.nunique() if len(P) else 0, "storm blocks (distinct 7-day blocks):", P.block.nunique() if len(P) else 0)
sc_ct = {s:int((P.scene==s).sum()) for s in ("crystal","baker","hood")} if len(P) else {}
print("  by scene station-dates:", sc_ct, "stations per scene with >=1:", {s:int(P[P.scene==s].id.nunique()) for s in ("crystal","baker","hood")} if len(P) else {},
      "in-frame stations with >=1:", int(P[P.id.isin([c['id'] for c in cand if c['in_frame']])].id.nunique()) if len(P) else 0)
W1 = (P.id.nunique() >= 8) if len(P) else False
print("VERDICT W1 stations>=8:", P.id.nunique() if len(P) else 0, "| W2 station-dates>=60:", len(P), "| W3 blocks>=30:", P.block.nunique() if len(P) else 0)

print("\nSTRICT-RULE VERDICT (borderline station(s) with |z-mid| > 300 m EXCLUDED):", [c["name"] for c in cand if c["borderline"]])
Q = P[~P.border] if len(P) else P
print("  stations paired with >=1:", Q.id.nunique() if len(Q) else 0, "of", sum(1 for c in cand if not c["borderline"]), "| station-dates:", len(Q), "| blocks:", Q.block.nunique() if len(Q) else 0,
      "| by scene", {s_:int((Q.scene==s_).sum()) for s_ in ("crystal","baker","hood")} if len(Q) else {}, "| in-frame stations", Q[Q.id.isin([c['id'] for c in cand if c['in_frame']])].id.nunique() if len(Q) else 0)
for w in sorted(E.wy.unique()) if len(E) else []:
    q = Q[Q.wy==w]; print("  STRICT WY", int(w), "station-dates", len(q), "blocks", q.block.nunique(), "stations", q.id.nunique())
H = E[(E.scene=="hood")&(E.date>=dt.date(2024,11,2))&(E.date<=dt.date(2026,12,19))] if len(E) else E
print("  Hood events inside the archive window 2024-11-02..2026-12-19 (what a Hood rebuild could add, upper bound):", len(H), "stations", H.id.nunique() if len(H) else 0, "blocks", H.block.nunique() if len(H) else 0)
if len(E):
    Qh = pd.concat([Q, H]) ; print("  Strict + Hood rebuilt (upper bound): stations", Qh.id.nunique(), "station-dates", len(Qh), "blocks", Qh.block.nunique())
