#!/usr/bin/env python3
"""Per-day anchoring and the final-frame equality (no network, no Blender):  python3 scripts/maps/test_regional_anim.py"""
import math, sys, tempfile
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
import regional_anim as AN  # noqa: E402
import regional_anchor as RA  # noqa: E402
import regional_map as RM  # noqa: E402

W = AN.synthetic_world()
args = (W["A"], W["rec"], W["bl"], W["slr"], W["samples"], W["dem"], W["fbox"], 2.0, W["px_m"])
frames = AN.build_frames(*args)
assert len(frames) == 5

# every day: the field at each chip is the blend's RUNNING total through that day, exactly, and chips are its rounding
for k, fr in enumerate(frames):
    for i, r in enumerate(fr["rec"]):
        want_cm = sum(d["snow"] for d in W["bl"]["resorts"][r["id"]]["days"][:k + 1])
        assert abs(r["total_cm"] - round(want_cm, 2)) < 1e-9
        assert abs(fr["res"][i]) < RA.TOL_IN, (k, r["id"], fr["res"][i])
        assert r["totalIn"] == int(math.floor(want_cm / 2.54 + 0.5))
        assert abs(float(fr["F"][fr["chip_ij"][i]]) - r["total_in"]) < RA.TOL_IN
# running totals never fall; increments are the blend's own per-day values (day 1 and 3 are true zeros, not gaps)
for i in range(5):
    tots = [fr["rec"][i]["total_in"] for fr in frames]
    assert all(b >= a - 1e-12 for a, b in zip(tots, tots[1:]))
    inc = [fr["rec"][i]["inc_cm"] for fr in frames]
    assert inc[0] == 0.0 and inc[2] == 0.0 and inc[3] > inc[1] > 0
    assert abs(sum(inc) - W["rec"][i]["total_cm"]) < 0.011
# chip pixels do not move between frames (the animation would jitter otherwise)
assert all(fr["chip_ij"] == frames[0]["chip_ij"] for fr in frames)

# final frame == the static whole-window path
Fs, _, chip_s, _, _, _, _ = RM.build_field(W["A"], W["rec"], W["bl"], W["slr"], W["samples"][-1], W["dem"], W["fbox"], 2.0, W["px_m"])
d = AN.assert_final_equals_static(frames, Fs, chip_s, [r["totalIn"] for r in W["rec"]])
assert d <= AN.FINAL_TOL_IN
# ...and the assertion bites: a different static field, other chips or other numbers all fail loudly
for bad in (lambda: AN.assert_final_equals_static(frames, Fs + 0.01, chip_s, [r["totalIn"] for r in W["rec"]]),
            lambda: AN.assert_final_equals_static(frames, Fs, chip_s, [r["totalIn"] + 1 for r in W["rec"]]),
            lambda: AN.assert_final_equals_static(frames, Fs, [(0, 0)] * 5, [r["totalIn"] for r in W["rec"]])):
    try:
        bad(); raise AssertionError("must fail")
    except SystemExit:
        pass

# a day the blend has no value for fails loudly (missing is never zero)
M = AN.synthetic_world(drop_day=3)
try:
    AN.build_frames(M["A"], M["rec"], M["bl"], M["slr"], M["samples"], M["dem"], M["fbox"], 2.0, M["px_m"])
    raise AssertionError("a missing blend day must raise")
except SystemExit:
    pass

# frames compose and the GIF/MP4 writers produce what they promise (ffmpeg only if present)
with tempfile.TemporaryDirectory() as t:
    t = Path(t)
    rel = np.full((512, 512, 3), 235, "uint8")
    facts = {"title": "T", "window": {"from": W["dates"][0], "to": W["dates"][-1]}, "dates": W["dates"],
             "issued": {"blendFetchedAt": "2026-12-01T11:11:17Z"}, "paragraph": {"status": "n/a", "check": []}}
    nbm = {"caption": RM.CAPTION, "nbm_cycle": "2026-12-01T06:00:00+00:00", "nbm_age_h": 1.0}
    ims = []
    for k, fr in enumerate(frames):
        _, im = RM.compose(t, "x", rel, fr["F"], W["fbox"], W["side_m"], fr["chip_ij"], fr["rec"], facts, nbm, {}, 512, svg=False,
                           window_text="Running total", day=AN.day_text(fr["rec"], k, W["dates"]))
        ims.append(im.resize((256, 256)))
    assert not list(t.glob("*.svg")), "frames write no svg"
    mb = AN.save_gif(ims, t / "a.gif")
    g = Image.open(t / "a.gif"); assert g.n_frames == 5 and g.info["loop"] == 0
    durs = []
    for i in range(g.n_frames):
        g.seek(i); durs.append(g.info["duration"])
    assert durs[:4] == [500] * 4 and durs[4] == 500 + int(AN.HOLD_S * 1000), durs
    import shutil
    if shutil.which("ffmpeg"):
        fd = t / "f"; fd.mkdir()
        for i, im in enumerate(ims):
            im.resize((1080, 1080)).save(fd / f"frame-{i + 1:02d}.png")
        secs = AN.save_mp4(fd, 5, t / "a.mp4", t / "w")
        assert secs == 5 / AN.FPS + AN.HOLD_S and (t / "a.mp4").stat().st_size > 1000
        print("mp4 ok", secs, "s")
    else:
        print("ffmpeg not installed here: mp4 writer not run (the workflow runs it)")
print("ok")
