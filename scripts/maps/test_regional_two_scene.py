#!/usr/bin/env python3
"""Two-scene animation (no network):  python3 scripts/maps/test_regional_two_scene.py
Synthetic frames for two scenes: the play order, the holds, the hard cut (no cross-fade frames), GIF size and loop, MP4 length."""
import json, shutil, subprocess, sys, tempfile
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
import regional_two_scene as T  # noqa: E402

tmp = Path(tempfile.mkdtemp())
scenes = []
for n, col in ((1, (200, 30, 30)), (2, (30, 30, 200))):
    a = tmp / f"scene-{n}" / "animation"
    for d, px in (("frames-1024", 1024), ("frames-1080", 1080)):
        (a / d).mkdir(parents=True)
        for k in range(5):
            Image.new("RGB", (px, px), (col[0], col[1] + 40 * k, col[2])).save(a / d / f"frame-{k + 1:02d}.png")
    (a / "animation.json").write_text(json.dumps({"dates": [f"2026-12-0{i}" for i in range(1, 6)], "table": [], "issued": {},
                                                   "final_frame_check": {"max_abs_field_diff_vs_static_in": 0.0, "limit_in": 1e-6}}))
    scenes.append({"id": f"w-s{n}", "index": n, "name": f"Scene {n}", "frame_km": 27.0})
(tmp / "scenes.json").write_text(json.dumps({"scenes": scenes}))

seq = T.sequence([sorted((tmp / "scene-1" / "animation" / "frames-1024").glob("*.png")), sorted((tmp / "scene-2" / "animation" / "frames-1024").glob("*.png"))], T.HOLDS_S)
assert [s for s, _, _ in seq] == [0] * 5 + [1] * 5, "scene 1 Dec 1-5 then scene 2 Dec 1-5"
assert [d for _, _, d in seq] == [500, 500, 500, 500, 2000, 500, 500, 500, 500, 2500], "last frames held 1.5 s and 2 s on top of 0.5 s"

if shutil.which("ffmpeg"):
    sys.argv = ["x", str(tmp)]
    T.main()
    g = Image.open(tmp / "two-scene.gif")
    assert g.n_frames == 10 and g.info.get("loop") == 0 and g.size[0] <= 1024
    cols = []
    for i in range(g.n_frames):
        g.seek(i); cols.append(g.convert("RGB").getpixel((5, 5)))
    assert all(c[0] > 150 for c in cols[:5]) and all(c[2] > 150 for c in cols[5:]), "a hard cut: every frame is entirely one scene's colour, no blended frame"
    assert (tmp / "two-scene.mp4").stat().st_size > 1000
    pr = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height,pix_fmt,duration", "-of", "json", str(tmp / "two-scene.mp4")], capture_output=True, text=True)
    st = json.loads(pr.stdout)["streams"][0]
    assert (st["width"], st["height"], st["pix_fmt"]) == (1080, 1080, "yuv420p") and abs(float(st["duration"]) - 8.5) < 0.3, st
    # a scene whose final frame is not its static map stops the build
    bad = json.loads((tmp / "scene-2" / "animation" / "animation.json").read_text())
    bad["final_frame_check"]["max_abs_field_diff_vs_static_in"] = 0.5
    (tmp / "scene-2" / "animation" / "animation.json").write_text(json.dumps(bad))
    try:
        T.main(); raise AssertionError("must fail")
    except SystemExit as e:
        assert "static map" in str(e.code)
else:
    print("ffmpeg not installed here: only the sequence was checked")
shutil.rmtree(tmp)
print("ok")
