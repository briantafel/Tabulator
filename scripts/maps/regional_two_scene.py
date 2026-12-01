#!/usr/bin/env python3
"""One animation from the scenes' animations (pilot, 2026-12-01): scene 1 day by day (running total), a hard cut, scene 2 day by day,
loop. Inputs are each scene's own frames (regional_anim.py: scene-N/animation/frames-1024, frames-1080, animation.json); nothing is
redrawn here, so a frame is exactly what that scene's animation shows and its last frame is that scene's static map (asserted there).

  python3 regional_two_scene.py OUTDIR      (OUTDIR holds scenes.json and scene-N/ folders)
Writes OUTDIR/two-scene.gif (1024 px, <= 8 MB: palette ladder, then a smaller size, said in the json), OUTDIR/two-scene.mp4 (1080 square
H.264 yuv420p), OUTDIR/two-scene.json and README-two-scene.md."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from PIL import Image

FPS = 2
HOLDS_S = [1.5, 2.0]            # the last frame of scene 1, then of scene 2 (extra time on top of the one frame)
GIF_MAX_MB = 8.0
GIF_SIZES = [1024, 900, 800]
MP4_PX = 1080


def sequence(scene_frames, holds):
    """[(scene index, frame path, duration ms)] for every frame in play order; the last frame of each scene is held (extra)."""
    seq = []
    for si, frames in enumerate(scene_frames):
        for k, f in enumerate(frames):
            seq.append((si, f, int(1000 / FPS) + (int(holds[min(si, len(holds) - 1)] * 1000) if k == len(frames) - 1 else 0)))
    return seq


def save_gif(seq, path):
    best = None
    for px in GIF_SIZES:
        ims = [Image.open(f).convert("RGB").resize((px, px), Image.LANCZOS) for _, f, _ in seq]
        for colors, dither in ((256, Image.FLOYDSTEINBERG), (192, Image.FLOYDSTEINBERG), (128, Image.FLOYDSTEINBERG), (96, Image.NONE), (64, Image.NONE)):
            pal = [im.quantize(colors=colors, method=Image.MEDIANCUT, dither=dither) for im in ims]
            pal[0].save(path, save_all=True, append_images=pal[1:], duration=[d for _, _, d in seq], loop=0, optimize=True, disposal=1)
            mb = Path(path).stat().st_size / 1e6
            best = {"px": px, "colors": colors, "mb": round(mb, 2)}
            if mb <= GIF_MAX_MB:
                return best
    raise SystemExit(f"GIF is {best['mb']} MB even at {best['px']} px, {best['colors']} colours (limit {GIF_MAX_MB} MB)")


def save_mp4(seq, path, work):
    work = Path(work); work.mkdir(parents=True, exist_ok=True)
    n = 0
    for _, f, d in seq:
        for _ in range(max(1, round(d / 1000 * FPS))):
            n += 1
            (work / f"s{n:03d}.png").write_bytes(Path(str(f).replace("frames-1024", "frames-1080")).read_bytes())
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", str(work / "s%03d.png"), "-vf", f"scale={MP4_PX}:{MP4_PX},format=yuv420p",
           "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode or not Path(path).exists():
        raise SystemExit(f"ffmpeg failed: {r.stderr[-800:]}")
    for f in work.glob("s*.png"):
        f.unlink()
    work.rmdir()
    return n / FPS


def main():
    out = Path(sys.argv[1])
    sc = json.loads((out / "scenes.json").read_text())["scenes"]
    frames, anims = [], []
    for s in sc:
        a = out / f"scene-{s['index']}" / "animation"
        info = json.loads((a / "animation.json").read_text())
        fs = sorted((a / "frames-1024").glob("frame-*.png"))
        if len(fs) != len(info["dates"]):
            raise SystemExit(f"scene {s['index']}: {len(fs)} frames for {len(info['dates'])} days")
        if info["final_frame_check"]["max_abs_field_diff_vs_static_in"] > info["final_frame_check"]["limit_in"]:
            raise SystemExit(f"scene {s['index']}: final frame is not the static map")
        frames.append(fs); anims.append(info)
    if len({tuple(i["dates"]) for i in anims}) != 1:
        raise SystemExit("the scenes have different days")
    seq = sequence(frames, HOLDS_S)
    gif = save_gif(seq, out / "two-scene.gif")
    secs = save_mp4(seq, out / "two-scene.mp4", out / "work")
    info = {"order": [s["name"] for s in sc], "frames": len(seq), "hold_s": HOLDS_S, "fps": FPS, "cut": "hard (no transition)", "gif": gif,
            "mp4": {"px": MP4_PX, "codec": "h264 veryfast yuv420p", "seconds": secs, "mb": round((out / "two-scene.mp4").stat().st_size / 1e6, 2)},
            "scenes": [{"id": s["id"], "name": s["name"], "frame_km": s["frame_km"], "final_frame_check": a["final_frame_check"], "table": a["table"],
                        "issued": a["issued"]} for s, a in zip(sc, anims)]}
    (out / "two-scene.json").write_text(json.dumps(info, indent=1, default=float))
    (out / "README-two-scene.md").write_text(
        "# Wasatch two-scene animation (pilot)\n\nVisual pilot; the terrain downscale is NOT scored against SNOTEL. Blend + public NBM only.\n\n"
        f"Play order: {' -> '.join(info['order'])}, each Dec 1-5 as a running total, a hard cut between, loop. `two-scene.gif` {gif['px']} px, {gif['colors']} colours, "
        f"{gif['mb']} MB; `two-scene.mp4` {MP4_PX} px H.264 yuv420p, {secs:.1f} s. Last frame held {HOLDS_S[0]} s (scene 1) and {HOLDS_S[1]} s (scene 2).\n")
    print(json.dumps({k: info[k] for k in ("order", "frames", "gif", "mp4")}))


if __name__ == "__main__":
    main()
