#!/usr/bin/env python3
"""Refresh planning rules:  python3 scripts/maps/test_refresh_plan.py"""
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import refresh_plan as rp  # noqa: E402

D = lambda s: datetime.fromisoformat(s).replace(tzinfo=timezone.utc)  # noqa: E731
now = D("2026-11-22T07:30:00")
assert rp.floor12(now - rp.timedelta(hours=3)) == D("2026-11-22T00:00:00")
assert rp.newest_ifs(now) == D("2026-11-21T12:00:00"), "07:30Z: the 00Z IFS is not up yet (8 h)"
assert rp.newest_ifs(D("2026-11-22T08:30:00")) == D("2026-11-22T00:00:00")

nbm_c, ifs_c = D("2026-11-22T00:00:00"), D("2026-11-21T12:00:00")
idx = {
    "_note": "x",
    "old-nbm": {"run": "2026-11-21T12:00:00+00:00", "label": "NOAA NBM • Tabulator terrain-adjusted"},
    "new-nbm": {"run": "2026-11-22T00:00:00+00:00", "label": "NOAA NBM"},
    "old-ifs": {"run": "2026-11-21T00:00:00+00:00", "label": "ECMWF IFS • Tabulator terrain-adjusted"},
    "new-ifs": {"run": "2026-11-21T12:00:00+00:00", "label": "ECMWF IFS • Tabulator terrain-adjusted"},
    "no-run": {"label": "NOAA NBM"},
}
due, batches = rp.plan(idx, now, nbm_c, ifs_c)
assert due == ["no-run", "old-ifs", "old-nbm"], due
assert sorted(" ".join(batches).split()) == due and all(batches)
assert rp.plan(idx, now, nbm_c, ifs_c, force=True)[0] == sorted(k for k in idx if k != "_note")
assert rp.plan(idx, now, nbm_c, ifs_c, only=["old-nbm", "new-nbm"])[0] == ["old-nbm"]
assert rp.plan({"a": {"run": "2026-11-22T00:00:00+00:00", "label": "NOAA NBM"}}, now, nbm_c, ifs_c) == ([], []), "nothing due -> no batches"
many = {f"r{i:03d}": {"run": "2026-11-20T12:00:00+00:00", "label": "NOAA NBM"} for i in range(106)}
d, b = rp.plan(many, now, nbm_c, ifs_c, batch=6)
assert len(d) == 106 and all(len(x.split()) <= 6 for x in b) and len(b) == 18, (len(b), [len(x.split()) for x in b])
assert rp.plan(idx, now, nbm_c, ifs_c, only=["new-nbm"], anchored={"new-nbm"})[0] == ["new-nbm"], "anchored: always due"

# --- archive-only resorts are not redrawn (nothing in the app shows them); an explicit --only still can
app = {"old-nbm", "new-nbm", "old-ifs"}
assert rp.plan(idx, now, nbm_c, ifs_c, app_ids=app)[0] == ["old-ifs", "old-nbm"], "no-run (archive-only) skipped"
assert rp.plan(idx, now, nbm_c, ifs_c, only=["no-run"], app_ids=app)[0] == ["no-run"], "--only overrides"
f = rp.plan(idx, now, nbm_c, ifs_c, force=True, app_ids=app)[0]
assert f == ["new-nbm", "old-ifs", "old-nbm"], f

# --- two waves: anchored first (one job each), the rest after; together exactly the due set
first, rest, due = rp.plan_waves(idx, now, nbm_c, ifs_c, anchored={"new-nbm"}, app_ids=app)
assert first == ["new-nbm"], first                       # anchored is due even when its run is the newest
assert sorted(" ".join(rest).split()) == ["old-ifs", "old-nbm"], rest
assert sorted(first + " ".join(rest).split()) == sorted(due)
f2, r2, d2 = rp.plan_waves(idx, now, nbm_c, ifs_c, anchored=set(), app_ids=app)
assert f2 == [] and sorted(" ".join(r2).split()) == d2, "no anchored resorts: one wave"
f3, r3, _ = rp.plan_waves({"a": {"run": "2026-11-22T00:00:00+00:00", "label": "NOAA NBM"}}, now, nbm_c, ifs_c, app_ids={"a"})
assert f3 == [] and r3 == [], "nothing due: nothing in either wave"
# --- a newly added resort has no index entry yet: --only plans its first map; a typo or an unlisted id does not
assert rp.plan(idx, now, nbm_c, ifs_c, only=["brand-new"], app_ids={"brand-new"})[0] == ["brand-new"], "new resort: first map planned"
assert rp.plan(idx, now, nbm_c, ifs_c, only=["typo"], app_ids={"brand-new"})[0] == [], "unknown id: nothing planned"
assert rp.plan(idx, now, nbm_c, ifs_c)[0] == ["no-run", "old-ifs", "old-nbm"], "no app_ids: absent ids are never invented"
assert rp.plan(idx, now, nbm_c, ifs_c, app_ids={"old-nbm", "brand-new"})[0] == ["brand-new", "old-nbm"], "no --only: an app resort missing from the index gets its first map"
# --- known-bad resorts: left out of the plan unless named; other resorts untouched; the real skip file is well formed
assert rp.plan(idx, now, nbm_c, ifs_c, skip={"old-nbm"})[0] == ["no-run", "old-ifs"], "skipped resort is not planned"
assert rp.plan(idx, now, nbm_c, ifs_c, only=["old-nbm"], skip={"old-nbm"})[0] == ["old-nbm"], "--only still tries it"
f4, r4, d4 = rp.plan_waves(idx, now, nbm_c, ifs_c, anchored={"new-nbm", "old-nbm"}, app_ids=app, skip={"old-nbm"})
assert f4 == ["new-nbm"] and "old-nbm" not in d4 and "old-ifs" in d4, (f4, d4)
sk = rp.load_skips()
assert all(e["reason"] and e["since"] for e in sk.values()), sk   # the list may be empty; an entry always says why and since when
real = rp.app_resorts()
assert "jackson-hole" in real and "chamonix" not in real and len(real) == 70, len(real)
# --- June and Bear are either anchored or held, never neither (unanchored) or both (never drawn)
wf = (Path(__file__).parents[2] / ".github/workflows/terrain-refresh.yml").read_text()
listed = set(wf.split("ANCHOR_RESORTS: ${{ inputs.anchor || '")[1].split("'")[0].split())
for r in ("june-mountain", "bear-valley"):
    assert (r in listed) != bool(sk.get(r, {}).get("needs_anchor")), f"{r} must be exactly one of anchored / held"

# --- main(): naming a held resort without an anchor is refused; with the anchor input it is planned (and only it)
import json, os, tempfile  # noqa: E401,E402
with tempfile.TemporaryDirectory() as t:
    index, outp = Path(t) / "index.json", Path(t) / "out"
    index.write_text("{}")
    os.environ.update(GITHUB_OUTPUT=str(outp), GITHUB_STEP_SUMMARY=str(Path(t) / "summary"))
    rp.newest_nbm = lambda now: nbm_c
    rp.load_skips = lambda: {"june-mountain": {"reason": "x", "since": "2026-12-23", "needs_anchor": True}}

    def run(anchor, *only):
        os.environ["ANCHOR_RESORTS"] = anchor
        sys.argv = ["refresh_plan.py", str(index), *(["--only", *only] if only else [])]
        outp.write_text("")
        rp.main()
        return dict(x.split("=", 1) for x in outp.read_text().splitlines())

    try:
        run("alta", "june-mountain")
        raise AssertionError("a held resort must not be planned without its anchor")
    except SystemExit as e:
        assert "unanchored" in str(e.code), e.code
    o = run("june-mountain", "june-mountain")
    assert o["matrix_first"] == '["june-mountain"]' and o["count_rest"] == "0", o
    o = run("alta")
    assert "june-mountain" not in o["matrix_first"] + o["matrix_rest"], o
print("refresh plan tests passed")
