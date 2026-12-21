# Cascades ground-truth station inventory (2026-12-21, data-engineer, read-only) — CENSUS DONE (section 'Census' at the end)

**Status: the sandbox could not reach AWDB; the census was then run on an Actions runner (see 'Census' at the end; this earlier text is kept for the repo facts).** Nothing below about stations
(ids, names, elevations, distances, snow-day counts) is from memory; where a number needs the source it is left blank on purpose.
What is here is what the repo itself proves, the arithmetic the Tahoe gate implies, and the exact job to run from an Actions runner.

## Blocked sources (HTTP 403 from the agent proxy, "network settings don't allow this host")
wcc.sc.egov.usda.gov (NRCS AWDB, SNOTEL list and data), api.nwac.us and nwac.us (NWAC), api.tripcheck.com (ODOT), www.nrcs.usda.gov,
www.ncei.noaa.gov, api.synopticdata.com, www.nohrsc.noaa.gov, api.weather.gov, mesowest.utah.edu, data.cocorahs.org.
R2 is also unreadable here (no account id), so the archive's SNOTEL `mapping` rows (the station list per resort) were not read.
Same blocks as the Tahoe census noted on 2026-12-11; that census had to run in Actions (run 48984471807).

## Reused (nothing re-fetched)
- Tahoe gate: `claude/plan-tahoe-map-gate-2026-12-11.md` (branch `tahoe-map-gate`): census method, E1-E4, T1-T7, census result sec 6a.
  `claude/plan-regional-maps-accuracy-2026-12-08.md` is a Project doc, not in the repo; not read (no Projects tool). `claude/state-2026-12-21-mt-hood-resorts.md` is also not in the repo; not read.
- `scripts/archive/snotel.js`: the archive keeps at most **3 active SNOTEL stations within 30 km of each resort** (`PER_RESORT = 3`, `RADIUS_KM = 30`).
- `public/season.json` (generated 2026-12-21T16:55Z): one station per resort ("the highest of up to three within 30 km with a current reading").
- `public/regional/scenes.json`, `src/data/resorts.json`: frames and chip positions (below).

## Scene frames and chips (from scenes.json; chip lat/lon computed from dot_css and bbox, within 1.5 km of the resorts.json point)
| scene | bbox W,S,E,N | frame | chips (lat, lon) |
|---|---|---|---|
| cascades-stevens | -121.177, 47.597, -121.003, 47.850 | 13.0 x 28.3 km | stevens-pass 47.737, -121.084 |
| cascades-crystal | -121.575, 46.791, -121.405, 47.044 | 13.0 x 28.3 km | crystal 46.933, -121.490 |
| cascades-baker | -121.761, 48.716, -121.583, 48.969 | 13.0 x 28.3 km | mt-baker 48.859, -121.671 |
| cascades-bachelor | -121.761, 43.844, -121.599, 44.097 | 13.0 x 28.3 km | mt-bachelor 43.986, -121.678 |
| cascades-hood | -121.762, 45.239, -121.670, 45.380 | 7.25 x 15.8 km | meadows 45.334, -121.674; timberline 45.336, -121.710; skibowl 45.295, -121.754 |

Hood resorts in resorts.json: Meadows 45.331, -121.664; Timberline 45.331, -121.711; Skibowl 45.304, -121.768 (match the brief). Hood is not in season.json (no station yet in that file).

## Stations the repo does name (season.json; coordinates NOT in repo, so frame membership and held-out status are unknown)
| scene | station (id, name, elev) | km from resort (as archived) |
|---|---|---|
| stevens | 1338:WA:SNTL Icicle Creek, 1387 m | 22.31 |
| crystal | 418:WA:SNTL Corral Pass, 1771 m | 9.83 |
| baker | 998:WA:SNTL Easy Pass, 1609 m | 17.05 |
| bachelor | 815:OR:SNTL Three Creeks Meadow, 1731 m | 17.98 |
| hood | none in repo | |
These are the highest of the three archived per resort, not the nearest. The other two per resort live only in R2.
With a frame half-width of 6.5 km (3.6 km for Hood), a station 10-22 km from the chip is outside the frame unless it lies due north or south (half-height 14 km): **all four are probably outside their frames**; coordinates are needed to settle it.

## What the gate arithmetic already says (derivable without station data)
1. **Frame is the binding constraint, not the 25 km radius.** Tahoe frames were large (Tahoe census: 13 and 7 stations per scene). Cascades frames are 13 x 28 km (368 km2) and Hood 7 x 16 km (114 km2). SNOTEL sites are typically tens of km apart, so expect 0-2 stations per frame. E1 (>= 8 held-out stations) and E4 (>= 3 per scene) **cannot be met per scene with the gate's "inside a frame" rule.**
2. **The existing archive caps it further:** at most 3 stations per resort, so a single-chip scene has at most 3 archived stations (<= 30 km), a ceiling equal to E4's minimum with none left over. Hood has at most 9 (3 resorts), fewer after de-duplication. E1's 8 is out of reach for the four single-chip scenes even before frame and strict-pair (<= 300 m of mid) filters.
3. "Held-out >= 3 km from every chip" is easy with one chip and a station 10+ km away; it only matters for Hood (3 chips in 7 km).
4. Verdict by scene on the Tahoe minimums (as thresholds are written): **NOT ENOUGH DATA for all five** on E1; E4 unresolved without coordinates. The shortfall is of stations, not winters: truth history on AWDB reaches back many winters (Tahoe census used 2020-26 truth), but more winters add storms and station-dates, never stations. Counts for E2 (60 station-dates >= 4 in) and E3 (12 storms) are unmeasured; they need the census.
5. Hood has a second shortfall: it was added on 2026-12-21, so the paired sample (proxy sheet + NBM line) must be rebuilt for past winters, and the archive's SNOTEL mapping rows for Hood start at the first snotel run after the add. Truth for any SNOTEL station can still be pulled back from AWDB.
6. No NBM grid exists for any Cascades scene (the Tahoe backfill plan sized only Tahoe), so no map can be hindcast for these yet.

## Needs a decision (Opus / forecasting, Brian)
The Tahoe gate cannot be applied scene by scene here. Options: (a) pool all five scenes into one Cascades gate (E1 >= 8 stations across scenes, E4 dropped); (b) score per region with stations outside the frame but <= 25 km from a chip (frame rule dropped; the map is built on a 13 x 28 km frame, so a station outside it cannot be read from the map, and would need the NBM-wide field); (c) accept NOT ENOUGH DATA and launch with the "pattern not scored" caption. Gate thresholds are forecasting's call; not changed here.

## Open-data candidates to check from a runner (unverified: none reached from here)
- SNOTEL via AWDB REST (already used: `${API}/stations?stationTriplets=*:*:SNTL`, `${API}/data?...`): list WA and OR, filter by frame and 25 km. Daily SNWD, WTEQ, PREC, TOBS. Open, machine readable, all winters (1990s on for most sites).
- NWAC station network (Washington and Oregon Cascades, includes Hood areas): has a public data portal and API; availability, terms and history length unchecked. Hourly snow depth at several sites; treat as a candidate, not confirmed.
- ODOT TripCheck road weather stations (Hood, Santiam, Willamette passes): API needs a key; snow depth coverage unknown.
- WSDOT / ODOT pass sensors, CoCoRaHS (daily new snow, volunteer, point quality varies), NWS COOP: all unchecked.

## Job to run (read-only, no R2 writes), model: Sonnet 5.5
Extend `tahoe_map_gate.py census` (branch `tahoe-map-gate`, not on main) to the five scenes, with the station list taken from the AWDB `/stations` call for WA and OR (not the 3-per-resort archive list), so id, name, lat, lon, elevation and endDate come from the source. Output per scene: stations inside frame and <= 25 km, km to nearest chip, >= 3 km held-out flag, |H - z| <= 150 m, station-dates >= 4 in by water year, storms. Do not run the 3-nearest filter. Expected cost: one stations call plus daily data for perhaps 20-30 stations, minutes.

## Memory notes for the main session (none saved here)
- Cascades frames are 13 x 28 km; the Tahoe station minimums are structurally unreachable per scene.
- The archive keeps 3 SNOTEL stations per resort; a station census for Cascades must query AWDB directly.

---
# Census (run 50916616512, 2026-12-21)
Workflow `regional-checks.yml` (id 444272809, registered), dispatched on throwaway ref `tmp-cascades-census` (script `scripts/verify/cascades_census.py`, AWDB only, no R2, no writes; the ref is deleted-on-request). (An earlier dispatch, run 50913999296, ran the unmodified regional-checks body by mistake and was cancelled.)
**Source:** AWDB `/stations` WA+OR (161 stations: id, name, lat, lon, elevation, dates from the source) and daily SNWD/WTEQ 2021-10-01 to 2026-12-21. New snow day = SNWD gain >= 4 in vs the previous day (both present; gain >= 30 in dropped as a fault; missing is missing). Count excludes the partial 2026-27 winter (WY2027 shown separately in the log). Storm = run of consecutive dates with a >= 1 in gain at any station, containing a >= 4 in station-day.
**Not applied:** the strict-pair (<= 300 m of the resort mid) and |H - z| <= 150 m terrain checks (no DEM for these scenes yet), and the proxy-sheet / NBM-line pairing. So these are upper bounds. A station outside the frame cannot be read from the map.
Held-out = >= 3 km from every chip. "Events" = station-days >= 4 in, WY2022-26.

| scene | station | name | lat, lon | elev | km to chip | in frame | held-out | events |
|---|---|---|---|---|---|---|---|---|
| stevens | 791:WA:SNTL | Stevens Pass | 47.746, -121.093 | 1201 m | 1.2 | Y | N | 102 |
| stevens | 478:WA:SNTL | Fish Lake | 47.536, -121.086 | 1049 m | 22.4 | N | Y | 73 |
| stevens | 1338:WA:SNTL | Icicle Creek | 47.594, -120.883 | 1387 m | 21.9 | N | Y | 0 (114 days of record) |
| crystal | 642:WA:SNTL | Morse Lake | 46.906, -121.483 | 1646 m | 3.1 | Y | Y | 166 |
| crystal | 1085:WA:SNTL | Cayuse Pass | 46.870, -121.534 | 1603 m | 7.8 | Y | Y | 174 |
| crystal | 418:WA:SNTL | Corral Pass | 47.019, -121.465 | 1771 m | 9.7 | Y | Y | 128 |
| crystal | 928:WA:SNTL | Huckleberry Creek | 47.066, -121.588 | 686 m | 16.5 | N | Y | 12 |
| crystal | 375:WA:SNTL | Bumping Ridge | 46.810, -121.331 | 1402 m | 18.3 | N | Y | 87 |
| baker | 999:WA:SNTL | Marten Ridge | 48.763, -121.698 | 1073 m | 10.9 | Y | Y | 142 |
| baker | 909:WA:SNTL | Wells Creek | 48.866, -121.790 | 1231 m | 8.7 | N | Y | 120 |
| baker | 998:WA:SNTL | Easy Pass | 48.859, -121.439 | 1609 m | 17.0 | N | Y | 219 |
| baker | 1011:WA:SNTL | MF Nooksack | 48.824, -121.929 | 1506 m | 19.3 | N | Y | 143 |
| bachelor | 815:OR:SNTL | Three Creeks Meadow | 44.144, -121.641 | 1731 m | 17.8 | N | Y | 52 |
| hood | 651:OR:SNTL | Mt Hood Test Site | 45.321, -121.716 | 1640 m | 1.2 (timberline) | Y | N | 166 |
| hood | 655:OR:SNTL | Mud Ridge | 45.254, -121.737 | 1241 m | 6.1 (skibowl) | Y | Y | 73 |
| hood | 1314:OR:SNTL | Fifteenmile | 45.353, -121.530 | 1820 m | 10.7 | N | Y | 98 |
| hood | 401:OR:SNTL | Clear Lake | 45.188, -121.692 | 1161 m | 14.2 | N | Y | 54 |
| hood | 712:OR:SNTL | Red Hill | 45.464, -121.704 | 1344 m | 14.8 | N | Y | 128 |
| hood | 351:OR:SNTL | Blazed Alder | 45.429, -121.856 | 1116 m | 15.5 | N | Y | 107 |
| hood | 398:OR:SNTL | Clackamas Lake | 45.097, -121.754 | 1036 m | 23.1 | N | Y | 46 |

Per scene vs the Tahoe minimums (E4 >= 3 held-out stations per scene; E2 60 station-dates):
| scene | frame rule: stations (held-out) / events | short on E4 | within 25 km, any frame: stations (held-out) / events | short on E4 |
|---|---|---|---|---|
| stevens | 1 (0) / 102 | 3 | 3 (2; 1 with events) / 177 | 1-2 |
| crystal | 3 (3) / 468 | none | 5 (5) / 567 | none |
| baker | 1 (1) / 142 | 2 | 4 (4) / 624 | none |
| bachelor | 0 / 0 | 3 | 1 (1) / 52 | 2 (events 52: 8 short of 60) |
| hood | 2 (1) / 223 | 2 | 7 (6) / 672 | none |
Pooled, five scenes (stations de-duplicated): frame rule 7 stations, 5 held-out, 951 events: E1 short 3 stations (needs 8); E2 and E3 clear. Within 25 km any frame: 20 stations, 18 held-out, 17 with events, about 1,990 events: E1, E2, E3 clear (storms counted region-wide: 83 to 120, a loose count that pools WA and OR; per-scene storm counts of 41 to 132 use one to seven stations and are not comparable to Tahoe's).
**Reading:** pooled, the Cascades clears every minimum only if stations outside the 13 x 28 km frames count. Under the Tahoe frame rule only Crystal passes per scene and the pool is 3 held-out stations short. The data is not the limit; the frame width is. Hood has seven stations within 25 km, but the 7 x 16 km frame holds two.
**Other open sources, probed from the runner (reachability only, no station data pulled or verified):** NWAC data portal page 200 (api.nwac.us did not resolve), WSDOT pass page 200 (HTML), NCEI daily-summaries API 200 (one Washington COOP returned PRCP only; snow elements not checked), TripCheck SSL error, NRCS www host 403, MesoWest 401. None added stations to the table.
