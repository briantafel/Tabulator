# State, 2026-12-19: terrain refresh hardening

What was broken: "Terrain maps refresh" had 131 red runs since 12-08 (all self-healed; green since 12-17). Three causes.

1. Blender/apt step. ubuntu-latest is now Ubuntu 26.04 and carries a packages.microsoft.com apt source that intermittently answers 403, so `apt-get update` exited 100 and killed the whole job even when the relief was cached. FIXED in terrain-render.yml: the Microsoft source is removed before update (confirmed in the log: microsoft-prod.list removed, update ok), update retries 3x with backoff, and a failure is a loud warning, not a job kill.
2. OpenSkiMap truncated downloads (fernie, kimberley, brighton, blue-mountain, breckenridge on 12-17: `curl -f` accepted a cut-short 200). FIXED: scripts/maps/fetch_osm.py downloads each export, checks Content-Length and parses the WHOLE file (ski_areas 12375 / lifts 33479 / runs 233373 features, about 1 min), retries 5x with backoff and a cache-busting query, deletes any bad file. If it still fails, every resort in the batch is marked failed by name ("NOT redrawn: the OpenSkiMap export failed its completeness check") and keeps its last good map; the job still fails and the alert issue opens. resort_map.stream_features also turns a parse error into one plain sentence.
3. Mont-Sainte-Anne: OpenSkiMap re-keyed it to a POINT feature (id c3223bf0f420e74e051ce4b09ea498c8dd80c847) 2.2 km from the stored location, just outside the 2 km fallback. resort-elevations.json updated; full render proven green (run 50495676093), skip-list entry removed. The not-found error now prints the nearest OpenSkiMap areas.

Freshness: refresh_publish.py writes "Oldest map: <resort>, N h old" plus every map the app is hiding (older than 30 h) to the job summary, with a warning per unexpected one.

Rule kept: any resort failing outside terrain-skip.json still fails the job and opens the alert.

Not done: other workflows still run bare `apt-get update` on ubuntu-latest (terrain-pilot, resort-map, hero-render, regional-scenes-build, storm-type, forecast-flow-probe); same risk. test_terrain_pilot.py needs Blender (bpy) so it cannot run in the plain sandbox.
