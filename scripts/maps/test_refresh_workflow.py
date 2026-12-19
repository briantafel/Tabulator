#!/usr/bin/env python3
"""The two-wave refresh: the workflow's ordering rules and the publish behaviour they rely on.
    python3 scripts/maps/test_refresh_workflow.py"""
import json
import sys
import tempfile
from pathlib import Path

import yaml

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
import refresh_publish as rpub  # noqa: E402

WF = HERE.parents[1] / ".github/workflows"
y = lambda n: yaml.safe_load((WF / n).read_text())  # noqa: E731
# PyYAML reads the key `on` as True
trig = lambda d: d.get("on", d.get(True))  # noqa: E731

# ---- workflow wiring
main, rnd, pub = y("terrain-refresh.yml"), y("terrain-render.yml"), y("terrain-publish.yml")
assert "workflow_call" in trig(rnd) and "workflow_call" in trig(pub)
J = main["jobs"]
assert set(J) == {"plan", "render-first", "render-rest", "publish-first", "publish-rest"}, set(J)
need = lambda j: [J[j]["needs"]] if isinstance(J[j]["needs"], str) else J[j]["needs"]  # noqa: E731
assert "publish-first" in need("publish-rest"), "the second publish must wait for the first (both force-push terrain-live)"
assert "render-first" in need("publish-first") and "render-rest" in need("publish-rest")
assert "regional" not in J and "regional" not in need("publish-first"), "regional grids no longer wait for (or ride on) the resort renders"
assert "render-rest" not in need("publish-first"), "the anchored publish must NOT wait for the slow wave"
assert "render-first" not in need("render-rest"), "the waves render in parallel"
for j in ("publish-first", "publish-rest"):
    assert "always()" in J[j]["if"], "a failed wave must not stop the other from publishing what is good"
assert J["render-first"]["with"]["prefix"] == J["publish-first"]["with"]["prefix"] == "stage-first"
assert J["render-rest"]["with"]["prefix"] == J["publish-rest"]["with"]["prefix"] == "stage-rest"
outs = set(J["plan"]["outputs"])
for k in ("matrix_first", "count_first", "matrix_rest", "count_rest", "cycle", "anchor"):
    assert k in outs, k
text = (WF / "terrain-refresh.yml").read_text()
assert "needs.render." not in text and "needs.plan.outputs.matrix}" not in text, "old single-wave references left"
assert "ANCHOR_RESORTS: ${{ inputs.anchor || '" in text and " jackson-hole " in text.split("ANCHOR_RESORTS:")[1].split("\n")[0]  # all app resorts (2026-11-22)

# ---- publish: the second wave builds on the first and never undoes it
def stage(root, rid, run):
    d = Path(root) / f"art-{rid}" / rid
    d.mkdir(parents=True)
    for n in rpub.FILES:
        (d / n.format(id=rid)).write_bytes(b"x")
    j = {"snow": {"run": run}, "caption_source": "NOAA NBM", "nosnow": False, "base": [2000, 1.0], "top": [3000, 3.0],
         "inside_range_in": [1.0, 3.0], "app": {"sheet": {"labels": []}, "full": {"px": 1, "ref": 1, "focus": 1, "labels": []}}}
    (d / f"{rid}.json").write_text(json.dumps(j))


with tempfile.TemporaryDirectory() as t:
    t = Path(t)
    live = t / "live"
    live.mkdir()
    (live / "index.json").write_text(json.dumps({"_note": "x", "old": {"run": "2026-11-21T12:00:00+00:00"}}))
    stage(t / "s1", "jackson-hole", "2026-11-22T12:00:00+00:00")                     # wave 1
    done, bad = rpub.publish(live, t / "s1")
    assert done == ["jackson-hole"] and not bad
    stage(t / "s2", "alta", "2026-11-22T12:00:00+00:00")                             # wave 2 on top of wave 1's live
    stage(t / "s2b", "old", "2026-11-20T00:00:00+00:00")                             # older than what is live: refused
    done, bad = rpub.publish(live, t / "s2")
    idx = json.loads((live / "index.json").read_text())
    assert done == ["alta"] and {"jackson-hole", "alta", "old"} <= set(idx), idx.keys()
    assert (live / "jackson-hole-full.webp").exists(), "wave 1's files survive wave 2"
    done, bad = rpub.publish(live, t / "s2b")
    assert bad == ["old"] and idx["old"]["run"] == "2026-11-21T12:00:00+00:00", "an older map never replaces a newer one"
# ---- regional scenes: all three files, never older than live
with tempfile.TemporaryDirectory() as t:
    t = Path(t)
    live = t / "live"; live.mkdir()
    def rstage(root, sid, cyc):
        d = Path(root) / "art" / "regional"; d.mkdir(parents=True)
        (d / f"{sid}.json").write_text(json.dumps({"scene": sid, "nbm_cycle": cyc, "built_at": cyc, "dates": ["2026-12-01"]}))
        for n in (f"{sid}-grid.png", f"{sid}-days.png"):
            (d / n).write_bytes(b"x")
        return d
    rstage(t / "a", "s1", "2026-12-01T12:00:00+00:00")
    assert rpub.publish_regional(live, t / "a") == (["s1"], [])
    assert (live / "regional" / "s1-days.png").exists()
    rstage(t / "b", "s1", "2026-12-01T06:00:00+00:00")
    assert rpub.publish_regional(live, t / "b") == ([], ["s1"]), "an older scene never replaces a newer one"
    d = rstage(t / "c", "s2", "2026-12-01T12:00:00+00:00"); (d / "s2-grid.png").unlink()
    assert rpub.publish_regional(live, t / "c") == ([], ["s2"]), "a scene missing a file is refused"

# ---- regional-map.yml: fast, separate publisher; terrain-live and regional-live never share a writer
rm = y("regional-map.yml")
assert set(trig(rm)) == {"workflow_dispatch"}
assert rm["concurrency"]["group"] == "regional-map" and rm["concurrency"]["cancel-in-progress"] is False
assert rm["concurrency"]["group"] not in ("terrain-refresh", "pages", "blend"), "must not queue behind other work"
rtext = (WF / "regional-map.yml").read_text()
assert "regional-live" in rtext and "pages.yml" in rtext
assert "push" not in rtext.replace("pushed", "").replace("git push -q -f", "").split("on:")[1].split("permissions")[0]
assert rtext.count("git push") == 1 and "terrain-live" not in rtext.replace("`terrain-live`", "").replace("Nothing here touches", ""), "regional-map.yml must never push terrain-live"
assert "regional-live" not in (WF / "terrain-publish.yml").read_text() and "regional-live" not in text, "the slow publisher never writes regional-live"
assert "radar.regionalMap" in rtext, "the switch gates the build"
pg = (WF / "pages.yml").read_text()
assert "regional-live" in pg and pg.index("terrain-live") < pg.index("regional-live") < pg.index("npm run build"), "regional-live is folded in after terrain-live"
for f in ("blend.yml", "forecast.yml"):
    t = (WF / f).read_text()
    assert "regional-map.yml" in t and "radar.regionalMap" in t, f"{f} must start the regional build only while the switch is on"
# regional-only publish: no index.json needed, files land under regional/, an empty result is an error
with tempfile.TemporaryDirectory() as t:
    import subprocess
    t = Path(t); live = t / "live"; live.mkdir()
    d = t / "stage" / "regional"; d.mkdir(parents=True)
    (d / "s1.json").write_text(json.dumps({"scene": "s1", "nbm_cycle": "2026-12-02T06:00:00+00:00", "built_at": "2026-12-02T12:20:00+00:00", "dates": ["2026-12-02"]}))
    for n in ("s1-grid.png", "s1-days.png"):
        (d / n).write_bytes(b"x")
    run = lambda *a: subprocess.run([sys.executable, str(HERE / "refresh_publish.py"), "--regional-only", *a], capture_output=True, text=True).returncode  # noqa: E731
    assert run(str(live), str(t / "stage")) == 0 and (live / "regional" / "s1.json").exists() and not (live / "index.json").exists()
    assert run(str(live), str(t / "empty")) != 0, "nothing to publish is loud"
print("refresh workflow tests passed")

# ---- freshness measure: oldest app map age, hidden maps listed
from datetime import datetime, timedelta, timezone  # noqa: E402
_now = datetime(2026, 12, 19, 12, 0, tzinfo=timezone.utc)
_iso = lambda h: (_now - timedelta(hours=h)).isoformat()  # noqa: E731
_rows = rpub.freshness({"a": {"run": _iso(3)}, "b": {"run": _iso(41)}, "_refreshed": "x", "archive-only": {"run": _iso(900)}}, {"a", "b", "c"}, _now)
assert [r for _, r in _rows] == ["c", "b", "a"], _rows           # no map at all is the oldest, then the 41 h map
assert _rows[0][0] is None and abs(_rows[1][0] - 41) < 1e-6 and abs(_rows[2][0] - 3) < 1e-6
print("freshness ok")

# ---- render job hardening (2026-12-19)
rt = (WF / "terrain-render.yml").read_text()
assert "packages.microsoft.com" in rt and rt.index("packages.microsoft.com") < rt.index("apt-get update"), "the Microsoft apt source must be removed BEFORE apt-get update"
assert "fetch_osm.py osm" in rt and "curl -fsSL --retry 5" not in rt, "OpenSkiMap exports must go through the validating downloader"
assert 'OSM_OK:-1}" = "0"' in rt and 'fails="$fails $id"' in rt, "a failed OpenSkiMap download must fail every resort of the batch by name"
assert "ijson" in rt.split("- name: Install")[1].split("- name:")[0], "fetch_osm.py needs ijson installed first"
print("render hardening ok")
