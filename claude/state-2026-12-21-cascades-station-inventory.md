# Cascades ground-truth station inventory (2026-12-21, data-engineer, read-only) — INCOMPLETE: sources blocked

**Status: the per-station inventory could NOT be built from the data source in this sandbox.** Nothing below about stations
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
