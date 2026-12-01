"""Regional map ANIMATION pilot: the Wasatch map's running total, one frame per local day (Dec 1..5), as GIF + MP4.

  python3 regional_anim.py OUTDIR --facts facts.json --relief wasatch-cottonwoods-relief.png [--region ...] [--px 3072]
  python3 regional_anim.py selftest OUTDIR

Frame k = the RUNNING TOTAL through day k, drawn exactly as the static map (regional_map.py: same look, caption, fixed
2-32 in ramp, chips). Per day, no number is invented:
  amount   the blend's own per-day snow: S_k(H) = sum over days <= k of s_d(H) (anchor.height_profile, the same rule as the
           static map), so a chip's total is the blend's running total through that day
  pattern  NBM's 6 h blocks summed over the local days <= k, terrain-downscaled on that sum (sketch.downscale), exactly as the
           static map does for the whole window; for the last day the NBM sum IS the static map's sum
  anchor   solved per day, exact at the chips (regional_anchor.anchored_field)
A day the blend has no value for, or a day with no NBM block, fails loudly (missing is never zero).
The last frame must equal the static map's field and chips; that is asserted, and the build fails if it does not hold.
Per-day increment: not drawn per resort (clutter). Each frame says, under the day label, the range of what was added that day at
the chips; the full day x resort table is in animation.json and README-animation.md.
Not scored against anything: a visual pilot, the terrain downscale is not scored against SNOTEL.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
import regional_anchor as RA  # noqa: E402
import regional_map as RM  # noqa: E402

CM_PER_IN = 2.54
GIF_PX = 1024
MP4_PX = 1080
FPS = 2                    # frames per second (500 ms per day)
HOLD_S = 2.0               # extra time on the last frame
GIF_MAX_MB = 8.0
FINAL_TOL_IN = 1e-6        # final frame vs the static field


def cumulative_recs(A, rec, bl):
    """[rec_k]: each chip with the sheet's days up to k, the blend's running total (cm, in), the rounded chip, and the day's
    own increment. Raises (anchor.blend_total_cm) when the blend lacks a day."""
    dates = rec[0]["dates"]
    out = []
    for k in range(len(dates)):
        rk = []
        for r in rec:
            ds = dates[:k + 1]
            cm = A.blend_total_cm(bl, r["id"], ds)
            prev = A.blend_total_cm(bl, r["id"], dates[:k]) if k else 0.0
            tin = cm / CM_PER_IN
            rk.append({**r, "dates": ds, "total_cm": cm, "total_in": tin, "totalIn": int(math.floor(tin + 0.5)), "totalCm": cm,
                       "inc_cm": round(cm - prev, 2), "inc_in": (cm - prev) / CM_PER_IN})
        out.append(rk)
    return out


def build_frames(A, rec, bl, slr, samples, dem_f, fbox, sig_px, px_m):
    """One anchored field per day. samples[k](LA, LO, dem_m) = NBM's terrain-downscaled running total through day k (inches).
    Returns [{F, a, res, chip_ij, snaps, prof, rec}]."""
    if len(samples) != len(rec[0]["dates"]):
        raise SystemExit(f"{len(samples)} NBM samples for {len(rec[0]['dates'])} days")
    frames = []
    for k, rk in enumerate(cumulative_recs(A, rec, bl)):
        low = max(r["total_in"] for r in rk) < RM.FIXED_LEVELS_IN[0]
        F, N, chip_ij, snaps, prof, a, res = RM.build_field(A, rk, bl, slr, samples[k], dem_f, fbox, sig_px, px_m, check_range=not low)
        frames.append({"F": F, "N": N, "a": a, "res": res, "chip_ij": chip_ij, "snaps": snaps, "prof": prof, "rec": rk, "under_floor": low})
    return frames


def assert_final_equals_static(frames, static_F, static_chip_ij, chips_int):
    """The last frame IS the static map: same field, same chip pixels, same chip numbers, field exact at the chips."""
    last = frames[-1]
    d = float(np.abs(last["F"] - static_F).max())
    if d > FINAL_TOL_IN:
        raise SystemExit(f"final frame != static map: max |field difference| {d:.2e} in (limit {FINAL_TOL_IN:g})")
    if list(last["chip_ij"]) != list(static_chip_ij):
        raise SystemExit("final frame chips sit on different pixels than the static map's")
    got = [r["totalIn"] for r in last["rec"]]
    if got != list(chips_int):
        raise SystemExit(f"final frame chips {got} != static chips {list(chips_int)}")
    if float(np.abs(last["res"]).max()) > RA.TOL_IN:
        raise SystemExit(f"final frame field at the chips is off the blend by {np.abs(last['res']).max():.4f} in")
    return d


def nbm_day_samples(A, tz, start, end, wide, dates):
    """Per-day cumulative NBM samplers + the whole-window one. Same machinery as regional_map.nbm_pattern."""
    import terrain_pilot as tp
    import sketch as sk
    tp.set_box(wide, 1400)
    run, lat, lon, total, blocks = sk.latest_nbm_snow(leads_for=lambda cycle: A.nbm_leads(cycle, start, end))
    age_h = (RM.utcnow() - run).total_seconds() / 3600
    if age_h > RM.NBM_MAX_AGE_H:
        raise SystemExit(f"the newest usable NBM cycle ({run:%Y-%m-%d %HZ}) is {age_h:.1f} h old (limit {RM.NBM_MAX_AGE_H:.0f} h): not drawing")
    to_in = sk.nbm_interp(lat, lon)
    dem_w = tp.dem_wide(wide, sk.W_PX, sk.H_PX, rid="regional")
    day_leads = []
    for d in dates:
        a, b = A.window_utc([d], tz)
        sel = [l for l, _ in blocks if a <= run + timedelta(hours=l - 3) < b]
        if not sel:
            raise SystemExit(f"NBM {run:%Y-%m-%d %HZ} has no 6 h block on {d}; a day is never drawn as zero")
        day_leads.append(sel)
    allowed = {l for sel in day_leads for l in sel}
    if allowed != {l for l, _ in blocks}:
        raise SystemExit("NBM blocks outside the sheet's days were fetched; refusing")
    samples, flats, tots = [], [], []
    for k in range(len(dates)):
        upto = {l for sel in day_leads[:k + 1] for l in sel}
        tk = None
        for l, v in blocks:                        # lead order, the same sequential sum as sketch.latest_nbm_snow
            if l in upto:
                tk = v.copy() if tk is None else tk + v
        tots.append(tk)
        fine_w, grad_w = sk.downscale(dem_w, lat, lon, tk, to_in)
        info = {"caption": RM.CAPTION}
        grad_w = tp._usable_grad(grad_w, info)
        flats.append("terrain_adjusted" in info)
        samples.append(tp._sampler(fine_w, grad_w, dem_w, wide))
    if not np.array_equal(np.nan_to_num(tots[-1], nan=-1), np.nan_to_num(total, nan=-1)):
        raise SystemExit("the last day's running NBM sum differs from the whole-window sum")
    log_ = RM.log
    log_(f"NBM {run:%Y-%m-%d %HZ} ({age_h:.1f} h old); blocks per day {[len(s) for s in day_leads]}; flat (no gradient) days {[d for d, f in zip(dates, flats) if f]}")
    return samples, flats, {"nbm_cycle": run.isoformat(), "nbm_age_h": round(age_h, 1), "blocks_per_day": [len(s) for s in day_leads],
                            "nbm_box_max_in_whole_window": round(float(to_in(total).max()), 2)}


def day_text(rec_k, k, dates):
    d = datetime.fromisoformat(dates[k])
    d0 = datetime.fromisoformat(dates[0])
    incs = [int(math.floor(r["inc_in"] + 0.5)) for r in rec_k]
    big = f"{d:%b} {d.day}"
    sub = "Running total, " + (f"{d0:%b} {d0.day}" if k == 0 else f"{d0:%b} {d0.day} to {d.day}" if d.month == d0.month else f"{d0:%b} {d0.day} to {d:%b} {d.day}")
    add = f'Added this day at the chips: {min(incs)}"' + (f'–{max(incs)}"' if max(incs) != min(incs) else "")
    return (big, sub, add)


def save_gif(frames_1024, path):
    best = None
    for colors, dither in ((256, Image.FLOYDSTEINBERG), (192, Image.FLOYDSTEINBERG), (128, Image.FLOYDSTEINBERG), (96, Image.NONE), (64, Image.NONE)):
        pal = [im.quantize(colors=colors, method=Image.MEDIANCUT, dither=dither) for im in frames_1024]
        dur = [int(1000 / FPS)] * len(pal)
        dur[-1] += int(HOLD_S * 1000)
        pal[0].save(path, save_all=True, append_images=pal[1:], duration=dur, loop=0, optimize=True, disposal=1)
        mb = Path(path).stat().st_size / 1e6
        best = (colors, mb)
        if mb <= GIF_MAX_MB:
            return best
    raise SystemExit(f"GIF is {best[1]:.1f} MB even at {best[0]} colours (limit {GIF_MAX_MB} MB)")


def save_mp4(frames_dir, n, path, work):
    """frames-1080/frame-NN.png at 2 fps, last frame held HOLD_S more, H.264 veryfast yuv420p, 1080 square (even)."""
    work = Path(work); work.mkdir(parents=True, exist_ok=True)
    seq = [i + 1 for i in range(n)] + [n] * int(HOLD_S * FPS)
    for j, i in enumerate(seq):
        dst = work / f"s{j + 1:03d}.png"
        dst.write_bytes((Path(frames_dir) / f"frame-{i:02d}.png").read_bytes())
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", str(work / "s%03d.png"), "-vf", f"scale={MP4_PX}:{MP4_PX},format=yuv420p",
           "-r", "30", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode or not Path(path).exists():
        raise SystemExit(f"ffmpeg failed: {r.stderr[-800:]}")
    for f in work.glob("s*.png"):
        f.unlink()
    return len(seq) / FPS


def render_frames(out, region, frames, facts, relief, fbox, side_m, nbm, flats, px):
    out = Path(out)
    f1080, f1024 = out / "frames-1080", out / "frames-1024"
    f1080.mkdir(parents=True, exist_ok=True); f1024.mkdir(exist_ok=True)
    dates = frames[0]["rec"][0]["dates"][:0] or [None]
    dates = facts["dates"]
    ims = []
    for k, fr in enumerate(frames):
        d0, dk = datetime.fromisoformat(dates[0]), datetime.fromisoformat(dates[k])
        info = {**nbm, "caption": RM.CAPTION_FLAT if flats[k] else RM.CAPTION}
        wtext = "Running total " + RM.fmt_window(dates[0], dates[k]) if k else f"Snow on {d0:%b} {d0.day}"
        _, im = RM.compose(out, region, relief, fr["F"], fbox, side_m, fr["chip_ij"], fr["rec"], facts, info, {}, px,
                           svg=False, window_text=wtext, day=day_text(fr["rec"], k, dates))
        im.resize((MP4_PX, MP4_PX), Image.LANCZOS).save(f1080 / f"frame-{k + 1:02d}.png", optimize=True)
        im1024 = im.resize((GIF_PX, GIF_PX), Image.LANCZOS)
        im1024.save(f1024 / f"frame-{k + 1:02d}.png", optimize=True)
        ims.append(im1024)
        RM.log(f"frame {k + 1}/{len(frames)} {dates[k]}: chips {[(r['name'], r['totalIn']) for r in fr['rec']]}")
    return ims


def table(frames, dates):
    rows = []
    for k, fr in enumerate(frames):
        for i, r in enumerate(fr["rec"]):
            rows.append({"date": dates[k], "id": r["id"], "name": r["name"], "running_in_exact": round(r["total_in"], 3),
                         "running_chip_in": r["totalIn"], "increment_in_exact": round(r["inc_in"], 3), "increment_cm": r["inc_cm"],
                         "field_at_chip_in": round(float(fr["F"][fr["chip_ij"][i]]), 3), "field_minus_blend_in": round(float(fr["res"][i]), 5),
                         "scale_a": round(float(fr["a"][i]), 3)})
    return rows


def md_table(rows, dates, names):
    head = "| Day | " + " | ".join(names) + " |\n|---|" + "---|" * len(names)
    lines = [head]
    for d in dates:
        cells = []
        for n in names:
            r = next(x for x in rows if x["date"] == d and x["name"] == n)
            cells.append(f"{r['running_chip_in']}\" (+{r['increment_in_exact']:.1f})")
        lines.append(f"| {d} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def run(out, region, facts_path, relief_path, px):
    t0 = datetime.now()
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    facts = json.loads(Path(facts_path).read_text())
    relief = np.asarray(Image.open(relief_path).convert("RGB"))
    if relief.shape != (px, px, 3):
        raise SystemExit(f"relief is {relief.shape}, expected {(px, px, 3)}")
    cfg = RM.regions()[region]
    fbox, side_m = RM.frame_for(cfg["bbox"])
    A, fc, bl, slr, blend_age_h = RM.load_inputs(facts)
    chips, outside = RM.chips_in_frame(facts, fbox)
    rec, tz, start, end = RM.anchor_inputs(A, fc, bl, slr, chips, facts)
    wide = (fbox[0] - 0.16, fbox[1] - 0.12, fbox[2] + 0.16, fbox[3] + 0.12)
    samples, flats, nbm = nbm_day_samples(A, tz, start, end, wide, facts["dates"])
    import terrain_pilot as tp
    lat_c, lon_c = (fbox[1] + fbox[3]) / 2, (fbox[0] + fbox[2]) / 2
    rbox = RM.box_for(lon_c, lat_c, side_m + 2 * RM.MARGIN_M)
    dem, lon0, lat1, res, dem_info = tp.load_dem_native(rbox, lat_c, lon_c, fine=False, rid=region)
    sn = px // 2
    s_lat = fbox[3] - (np.arange(sn) + 0.5) * (fbox[3] - fbox[1]) / sn
    s_lon = fbox[0] + (np.arange(sn) + 0.5) * (fbox[2] - fbox[0]) / sn
    dem_f = RM.dem_at(dem, lon0, lat1, res, s_lat, s_lon)
    px_m = side_m / sn
    sig = max(1.0, 60.0 / px_m)
    frames = build_frames(A, rec, bl, slr, samples, dem_f, fbox, sig, px_m)
    # the static map's own path: the whole window in one go (regional_map.build_field), the thing the last frame must equal
    Fs, _, chip_s, _, _, _, res_s = RM.build_field(A, rec, bl, slr, samples[-1], dem_f, fbox, sig, px_m)
    diff = assert_final_equals_static(frames, Fs, chip_s, [r["totalIn"] for r in rec])
    RM.log(f"final frame == static map: max |field difference| {diff:.2e} in; chips {[r['totalIn'] for r in frames[-1]['rec']]}; "
           f"field at chips minus blend max {np.abs(frames[-1]['res']).max():.5f} in")
    static_json = Path(out).parent / f"{region}.json"
    cmp_static = "static json not found next to the animation folder"
    if static_json.exists():
        sj = json.loads(static_json.read_text())
        if sj["issued"]["nbm_cycle"] == nbm["nbm_cycle"] and sj["issued"]["blendFetchedAt"] == facts["issued"]["blendFetchedAt"]:
            sc = {c["id"]: c for c in sj["chips"]}
            worst = max(abs(sc[r["id"]]["field_at_chip_in"] - float(frames[-1]["F"][frames[-1]["chip_ij"][i]])) for i, r in enumerate(rec))
            ints = all(sc[r["id"]]["chip_in"] == r["totalIn"] for r in frames[-1]["rec"])
            if worst > 1e-3 or not ints:
                raise SystemExit(f"final frame differs from the published static map ({static_json}): field {worst:.4f} in, chips equal {ints}")
            cmp_static = f"matches the published static map {static_json.name}: chips identical, field at chips within {worst:.1e} in"
        else:
            cmp_static = "published static map is from another NBM cycle or blend; compared in-process only"
    RM.log(cmp_static)
    ims = render_frames(out, region, frames, facts, relief, fbox, side_m, nbm, flats, px)
    gif = out / f"{region}.gif"
    colors, mb = save_gif(ims, gif)
    held = save_mp4(out / "frames-1080", len(frames), out / f"{region}.mp4", out / "work")
    (out / "work").rmdir()
    rows = table(frames, facts["dates"])
    names = [r["name"] for r in rec]
    info = {"region": region, "dates": facts["dates"], "px_render": px, "gif": {"px": GIF_PX, "colors": colors, "mb": round(mb, 2), "fps": FPS, "hold_s": HOLD_S},
            "mp4": {"px": MP4_PX, "codec": "h264 veryfast yuv420p", "seconds": held, "mb": round((out / f"{region}.mp4").stat().st_size / 1e6, 2)},
            "issued": {**facts["issued"], "nbm_cycle": nbm["nbm_cycle"], "nbm_age_h_at_render": nbm["nbm_age_h"], "blend_age_h_at_render": round(blend_age_h, 2),
                       "rendered_at": RM.utcnow().isoformat()},
            "nbm": nbm, "flat_days_not_terrain_adjusted": [d for d, f in zip(facts["dates"], flats) if f],
            "frames_under_colour_floor": [d for d, f in zip(facts["dates"], frames) if f["under_floor"]],
            "final_frame_check": {"max_abs_field_diff_vs_static_in": diff, "limit_in": FINAL_TOL_IN, "chips": {r["name"]: r["totalIn"] for r in frames[-1]["rec"]},
                                  "max_abs_field_at_chip_minus_blend_in": round(float(np.abs(frames[-1]["res"]).max()), 6), "published_static": cmp_static},
            "table": rows, "not_in_frame_but_in_paragraph_region": [r["name"] for r in outside],
            "method": {"amount": "blend per-day snow, height profile summed over days <= k; no Snow-Forecast data",
                       "pattern": "NBM 6 h blocks summed over local days <= k, terrain-downscaled on that sum",
                       "scored": "NO: not scored against SNOTEL; visual pilot"},
            "seconds": round((datetime.now() - t0).total_seconds())}
    (out / "animation.json").write_text(json.dumps(info, indent=1, default=float))
    (out / "README-animation.md").write_text(f"""# Wasatch regional map animation (pilot)

Visual pilot. **The terrain downscale is NOT scored against SNOTEL**; no accuracy claim. Blend + public NBM only; Snow-Forecast data is never read.

- `{region}.gif` {GIF_PX} px, {colors} colours, {mb:.1f} MB, {FPS} fps, last frame held {HOLD_S:g} s, loops. `{region}.mp4` {MP4_PX} px H.264 veryfast yuv420p. `frames-1080/`, `frames-1024/`, `animation.json`.
- Frame k = running total through day k (same look, caption and fixed 2-32 in ramp as the static map). Chip = the blend's running total at that resort.
- NBM cycle {nbm['nbm_cycle']}; Tabulator blend fetched {facts['issued']['blendFetchedAt']}.
- Final frame vs static map: max field difference {diff:.1e} in; {cmp_static}.
- Frames whose biggest total is under 2 in (nothing coloured): {info['frames_under_colour_floor'] or 'none'}; days drawn "not terrain-adjusted" (no snow-vs-height gradient in NBM): {info['flat_days_not_terrain_adjusted'] or 'none'}.

Running total at each chip, and what that day added (blend, inches, exact):

{md_table(rows, facts['dates'], names)}
""")
    RM.log(f"animation done: gif {mb:.1f} MB, mp4 {info['mp4']['mb']} MB, {info['seconds']} s")
    return info


# ---------------------------------------------------------------- synthetic world (tests, no network)
def synthetic_world(px=512, days=5, drop_day=None):
    from scipy.ndimage import gaussian_filter
    import anchor as A
    fbox = (-111.97, 40.436, -111.38, 40.864)
    side_m = 47600.0
    sn = px // 2
    s_lat = fbox[3] - (np.arange(sn) + 0.5) * (fbox[3] - fbox[1]) / sn
    s_lon = fbox[0] + (np.arange(sn) + 0.5) * (fbox[2] - fbox[0]) / sn
    LA, LO = np.meshgrid(s_lat, s_lon, indexing="ij")
    base = gaussian_filter(np.random.default_rng(5).normal(0, 1, LA.shape), 14)
    dem = 1500 + 1100 * np.exp(-((LO + 111.62) / 0.08) ** 2 - ((LA - 40.60) / 0.07) ** 2) + 500 * np.exp(-((LO + 111.52) / 0.07) ** 2 - ((LA - 40.64) / 0.05) ** 2) + 160 * base
    dates = [f"2026-12-0{i + 1}" for i in range(days)]
    chips = [("snowbird", "Snowbird", 40.582, -111.6562, 2858, 45.7), ("alta", "Alta", 40.58, -111.63, 2986, 47.0),
             ("brighton", "Brighton", 40.592, -111.585, 2934, 51.9), ("solitude", "Solitude", 40.612, -111.598, 2746, 49.6),
             ("park-city", "Park City", 40.638, -111.528, 2574, 40.7)]
    shape = np.array([0.0, 0.1, 0.0, 0.7, 0.2])[:days]      # a day with exactly 0 snow is a value, not a gap
    bl = {"resorts": {}}
    rec = []
    for rid, name, la, lo, z, cm in chips:
        w = shape / shape.sum() * cm
        bl["resorts"][rid] = {"days": [{"date": d, "snow": round(float(v), 2), "water": round(float(v) / 12 * 10, 2), "t": -6.0, "lead": i}
                                       for i, (d, v) in enumerate(zip(dates, w))]}
        tot = round(sum(x["snow"] for x in bl["resorts"][rid]["days"]), 2)
        rec.append({"id": rid, "name": name, "lat": la, "lon": lo, "tz": "America/Denver", "z_m": float(z), "dates": dates,
                    "total_cm": tot, "total_in": tot / CM_PER_IN, "totalIn": int(math.floor(tot / CM_PER_IN + 0.5)), "totalCm": tot})
    if drop_day is not None:
        bl["resorts"]["alta"]["days"][drop_day]["snow"] = None
    slr = {"a": 14.0, "b": -0.6, "clamp": [5, 25]}
    cum_nbm = np.cumsum(shape / shape.sum())

    def sampler(k):
        f = float(cum_nbm[k])
        return lambda LA_, LO_, dem_m: np.clip(f * (9 + 5 * np.exp(-((LO_ + 111.6) / 0.15) ** 2) + 3.0 * (dem_m * 3.28084 / 1000.0 - 6.0)), 0, None)
    return {"A": A, "rec": rec, "bl": bl, "slr": slr, "dem": dem, "fbox": fbox, "side_m": side_m, "px_m": side_m / sn,
            "samples": [sampler(k) for k in range(days)], "dates": dates}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--region", default="wasatch-cottonwoods")
    ap.add_argument("--facts")
    ap.add_argument("--relief")
    ap.add_argument("--px", type=int, default=3072)
    a = ap.parse_args()
    out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    try:
        if not (a.facts and a.relief):
            raise SystemExit("--facts and --relief are required")
        run(out, a.region, a.facts, a.relief, a.px)
    except BaseException as e:   # noqa: BLE001
        if isinstance(e, SystemExit) and e.code in (0, None):
            raise
        (out / "FAILED.txt").write_text(f"{type(e).__name__}: {e}\n\n{traceback.format_exc()}")
        for f in list(out.glob("*.gif")) + list(out.glob("*.mp4")) + list(out.glob("frames-*/*.png")):
            f.unlink(missing_ok=True)       # never leave an animation next to a failure
        print(f"FAILED: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
