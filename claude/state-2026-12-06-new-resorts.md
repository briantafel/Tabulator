# State: 8 resorts added (65 in the app), 2026-12-06

## Changed (commit 78a114d on main)
- Added from the claude.ai doc "Tabulator — Resorts by Region": Whitefish and Ski Santa Fe (Rockies); Stratton, Sugarbush, Gore, Smugglers' Notch, Mount Snow, Pico (Northeast).
- **Slugs and OnTheSnow paths fetched 2026-12-06, all eight loaded.** Three are not the obvious names:

| id | Snow-Forecast slug | SF base / mid / top (m) | OnTheSnow path |
|---|---|---|---|
| whitefish | `Big-Mountain` (Whitefish-Mountain 404s) | 1361 / 1720 / 2078 | montana/whitefish-mountain-resort |
| ski-santa-fe | `Ski-Santa-Fe` (Santa-Fe 404s) | 3156 / 3408 / 3659 | new-mexico/ski-santa-fe |
| stratton | `Stratton-Mountain` | 570 / 876 / 1181 | vermont/stratton-mountain |
| sugarbush | `Sugarbush` | 453 / 856 / 1260 | vermont/sugarbush |
| gore | `Gore-Mountain` | 457 / 777 / 1097 | new-york/gore-mountain |
| smugglers-notch | `Smugglers-Notch` | 314 / 712 / 1109 | vermont/smugglers-notch-resort |
| mount-snow | `Mount-Snow` | 579 / 838 / 1097 | vermont/mount-snow |
| pico | `Pico-Mountain-at-Killington` (Pico-Mountain 404s) | 649 / 929 / 1209 | vermont/pico-mountain-at-killington |

- Files: resorts.json, resort-meta.json (search aliases), sf-elevations.json (seeds = SF mid; the archive run overwrites them), outlook.js RANGES, scripts/model/neighbour_groups.json + the spec table (Vermont five into VT-G, Gore/Whitefish/Ski Santa Fe single-resort), count assertions 57 → 65 (lib.test.js, test_refresh_plan.py, test_neighbour_shrink.py), outlook.test.js (Whitefish now in the northern Rockies and Montana).
- JS 608/608, eslint clean, test_neighbour_shrink.py and test_refresh_plan.py pass.

## Not verified / assumed
- **NWS points are from memory** (Whitefish [48.482, -114.353], Santa Fe [35.795, -105.797], Stratton [43.103, -72.907], Sugarbush [44.138, -72.905], Gore [43.672, -74.004], Smugglers [44.585, -72.793], Mount Snow [42.962, -72.920], Pico [43.662, -72.843]). api.weather.gov is blocked from the sandbox. fetch-weather.js rejects a point whose grid sits below the base and turns the run red, so a wrong point shows up loudly on the first weather run.
- **warnIn:** Northeast 7 (consistent with the VT/NY note); Ski Santa Fe 10 (same NWS office and warning zones as Taos); Whitefish 12 is a guess. None read from the weather.gov snow-criteria layer (the page gave no data to the sandbox). Check these.
- OnTheSnow pages for the eight showed closed-for-season stamps from October; the first live reports arrive as they open (Mount Snow, Pico Dec 11).
- Neighbour-group placement is a default, not an analysis. The five Vermont resorts have no truth like the rest of VT-G, so no group estimate moves.

## Not done (needs Brian's go-ahead: costs Actions minutes or Open-Meteo allowance)
- **First forecast run:** the scheduled forecast.yml at 21:07Z picks the new resorts up. A manual dispatch was blocked by the session's permission check, so none was made. Check that run's `failures` is empty and the weather step is green.
- resort-elevations.json: OpenSkiMap is blocked here. Run "Resort elevations (one-off)" and copy only the eight new rows from the `resort-elevations` branch.
- wind-stations.json: the W0 probe (wind-probe.yml) lists stations per resort; the eight have no stations yet, so no wind-obs for them.
- History refill, as for Park City: `backfill.yml` input `resorts` = the eight ids, and add them to src/data/history-refill.json for the dynamical-history second pass (remove each when its summary says HISTORY COMPLETE). Roughly 190 Open-Meteo calls per resort in refill mode, so about 1,500 for eight. Until then the blend is pooled/uncalibrated for them.
- Terrain maps / regional scenes for the new resorts; station pairs for truth (not looked at; the Northeast has no SNOTEL truth, as for Stowe and Whiteface).
- Reminder from the doc: "Resorts by Region" lists these eight as "new, not yet in the app". Update its table when the first forecast run is green.

## Update 2026-12-06 evening (elevations, terrain, refill)
- **Elevations done** (8036bfb): 8 rows merged into src/data/resort-elevations.json from the resort-elevations workflow (OpenSkiMap, matched 0.1-1.1 km). Check: whitefish base_m 1037 vs lift_base_m 1364 (probably a run to town, not the base); ski-santa-fe name match is weak (sim 0.5) but 0.17 km away.
- **Terrain planner fix** (8036bfb): refresh_plan.py now plans a first map for an app resort named in `--only` that is absent from the index (it was silently skipped). Test added.
- **Terrain maps NOT built.** Dispatch 47694172720 was cancelled: terrain-refresh's concurrency group keeps one pending run, and the hourly scheduler run (20:19Z) replaced it. The 19:17Z hourly run was still running at 20:56Z (~100 min, all render jobs green).
- **Refill run 1** (47693738400): 274 pieces, ~897 calls = ~600 refill budget + ~297 live-pass budget (separate OM_LIVE_BUDGET); stopped at the budget as designed, so the run shows red. Runs 2 and 3 not yet started (planned: tomorrow after the 08:07Z ensemble pass).
- history-refill.json now lists the 8 (c49ecd8): hourly dynamical-history second pass, Actions minutes only.
- **Wind stations not done**: wind-probe needs the 8 in public/forecast.json (first forecast run after 19:5xZ push, 21:07Z).
