"""D2 as a newcomer to the live wind test. NOT IN FORCE while PIN is None: every real use refuses.
Rules: live-d2-DRAFT.json now, live-d2.json once locked. No network, no bucket, no reading.

    python3 scripts/wind/newcomer_d2.py odds                      the chances, on made-up weather only (about 6 min)
    python3 scripts/wind/newcomer_d2.py lock --run N --log FILE   writes live-d2.json and its pin from the log of a
                                                                  `week` run; refuses unless its (e) line for D2 holds"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import re
import sys
from pathlib import Path
from statistics import NormalDist

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import live_core as live  # noqa: E402
import wind_core as c  # noqa: E402

DRAFT, FINAL = HERE / "live-d2-DRAFT.json", HERE / "live-d2.json"
PIN: str | None = None
NEED_WINDY = 20


def check(rules: dict) -> dict:
    if rules["base"]["sha256"] != live.PREREG_SHA256:
        raise c.Refused("D2's rules do not build on the locked live rules")
    return rules


def draft() -> dict:
    return check(json.loads(DRAFT.read_text()))


def load_rules(path: Path = FINAL, pin: str | None = None) -> dict:
    """The rules in force, or a refusal."""
    pin = pin or PIN
    if pin is None:
        raise c.Refused("D2's rules are a draft: not in force, nothing may be counted or scored")
    sha = hashlib.sha256(path.read_bytes()).hexdigest()
    if sha != pin:
        raise c.Refused(f"D2's rules sha256 is {sha}, not the pinned {pin}")
    rules = check(json.loads(path.read_text()))
    if "DRAFT" in rules:
        raise c.Refused("a draft cannot be in force")
    return rules


def multiplier(rules: dict, station: str, model_ground_m: float) -> float:
    """D2's number for one station: what HRRR's gust is multiplied by."""
    x, (ground, share) = rules["candidate"], rules["stations"][station]
    if model_ground_m is None or not math.isfinite(model_ground_m):
        raise c.Stop(f"{station}: no HRRR ground")
    low, high = x["gap_km_held_between"]
    gap = min(max((ground - model_ground_m) / 1000, low), high)
    return x["m"] * math.exp(x["b"] * gap + x["c"] * share)


def judge(rules: dict, data: c.Data, factors: list[float], regions: list[str] | None = None) -> dict:
    """rules: the locked live rules. factors: D2's multiplier over the locked one, per station of data. The main test's
    judgement of D2, then its range against plain HRRR on the same rows."""
    mine = copy.copy(data)
    mine.f = data.f * np.asarray(factors, float).reshape(-1, 1, 1, 1)
    out = live.judge(rules, mine, regions)
    if "tables" not in out:   # sample rules not met: nothing is scored
        return out
    rows, _ = c.samples(rules, data, "judge")
    own, _ = c.samples(rules, mine, "judge")
    if not all(np.array_equal(rows[k], own[k]) for k in ("s", "w", "d", "o")):
        raise c.Stop("D2 and HRRR are not on the same rows")
    m = rules["candidate"]["multiplier"]
    d = c.difference(rules, c.calls(rules, own["f"], m), c.calls(rules, rows["f"], m), rows)
    out["against_hrrr"] = d
    out["verdict"], out["why"] = verdict(out["verdict"], out["why"], d)
    return out


def verdict(main: str, why: list[str], d: dict) -> tuple[str, list[str]]:
    if main == "FAIL":
        return main, why
    if d["high"] is not None and d["high"] < 0:
        return "FAIL", ["the high end against plain HRRR is below 0"]
    if main == "PASS" and not (d["low"] is not None and d["low"] > 0):
        return "UNRESOLVED", ["the low end against plain HRRR is not above 0"]
    return main, why


# ---------------------------------------------------------------- locking it in
def e_line(log: str) -> dict:
    """D2's deciding line in the log of a `week` run: season so far, open stations, both readings."""
    lines, at = [re.sub(r"^.*?\d{4}-\d\d-\d\dT[\d:.]+Z ", "", x).rstrip() for x in log.splitlines()], None
    for i, x in enumerate(lines):
        if x.startswith("season so far, open stations:"):
            at = i
    if at is None:
        raise c.Refused("no 'season so far, open stations' in this log")
    both = False
    for x in lines[at + 1:]:
        if not x.startswith(" "):
            break
        if x.startswith("  ") and x[2] != " ":
            both = x.strip().startswith("both readings")
        m = re.match(r"\s+D2: .*?(\d+) station-days, (\d+) windy; .*gain on D0R (\S+) \[(\S+), (\S+)\].*\(e\) (\w+)", x)
        if both and m:
            num = lambda v: None if v == "None" else float(v)
            return {"station_days": int(m[1]), "windy": int(m[2]), "gain": num(m[3]), "low": num(m[4]), "high": num(m[5]), "state": m[6]}
    raise c.Refused("no line for D2 in the table of both readings")


def final(rules: dict, run: int, e: dict) -> dict:
    """The draft with its entry filled in. The line must say 'holds' and carry what that needs."""
    if e["state"] != "holds" or e["windy"] < NEED_WINDY or e["low"] is None or e["high"] is None or e["high"] < 0:
        raise c.Refused(f"(e) does not hold for D2: {e}")
    if rules["lucky_pass"]["table"] is None:
        raise c.Refused("the lucky-pass table is not filled in")
    out = {k: v for k, v in rules.items() if k != "DRAFT"}
    out["freeze"] = ("From the moment this file is on main it never changes. A fault is handled as live-prereg.json freeze says.")
    out["entry"] = {**rules["entry"], "run": run, "line": e, "means": "No clear harm was seen this winter. Not a gain."}
    return out


def lock(run: int, log: str) -> str:
    if PIN is not None or FINAL.exists():
        raise c.Refused("D2 is already locked")
    body = json.dumps(final(draft(), run, e_line(log)), indent=2) + "\n"
    FINAL.write_text(body)
    sha, me = hashlib.sha256(body.encode()).hexdigest(), Path(__file__)
    me.write_text(me.read_text().replace("PIN: str | None = None\n", f'PIN: str | None = "{sha}"\n', 1))
    return sha


# ---------------------------------------------------------------- the odds: made-up weather only
def guess(rules: dict, stations: list[str], gap_km: float | list[float]) -> list[float]:
    """D2's multiplier over the locked one when HRRR's ground is gap_km below each station (the true gaps are not read)."""
    m, gaps = live.load_rules()["candidate"]["multiplier"], gap_km if isinstance(gap_km, list) else [gap_km] * len(stations)
    return [multiplier(rules, s, rules["stations"][s][0] - 1000 * g) / m for s, g in zip(stations, gaps)]


def if_right(windy: list[float], factors: list[float]) -> list[float]:
    """Plain HRRR's calls over windy days in a world where D2 is exactly right (its own calls match events at each station)."""
    z = NormalDist()
    return [(1 - z.cdf(z.inv_cdf(1 - w) + math.log(k) / 0.35)) / w for w, k in zip(windy, factors)]   # 0.35: made_up's spread


FOUR = ["KCPW", "KCCU", "K0CO", "KC99"]
ELEVEN = ["HDP", "SB2", "UTPW3", "UTPWD", "JHS", "GTFM", "SIBSV", "SUMAM", "SCTAM", "MTH03", "STORM"]
SAME = 0.45                 # skill of 'same as today'
CASES = [   # name, stations, windy shares, plain HRRR's calls over windy days, skill, regions, gap in km
    ("Colorado four as in the past, HRRR ground 370 m low", FOUR, *live.COLORADO, 0.77, None, 0.37),
    ("Colorado four as in the past, HRRR ground 100 m low", FOUR, *live.COLORADO, 0.77, None, 0.10),
    ("Colorado four, no better than same as today", FOUR, *live.COLORADO, SAME, None, 0.37),
    *[(f"New summits, 10% windy, HRRR calls {r} per windy day, ground {round(1000 * g)} m low", ELEVEN, [0.10] * 11, [r] * 11, 0.77, live.PLACES, g)
      for r in (0.6, 0.94, 1.4) for g in (0.0, 0.37)],
    *[(f"New summits, 10% windy, no better than same as today, ground {round(1000 * g)} m low", ELEVEN, [0.10] * 11, [1.0] * 11, SAME, live.PLACES, g)
      for g in (0.0, 0.37)],
    ("New summits, 10% windy, D2 exactly right, HRRR ground 0 to 370 m low", ELEVEN, [0.10] * 11, None, 0.77, live.PLACES, [0.0, 0.37] * 5 + [0.0]),
]


def odds(replicates: int = 400, cases: list | None = None, say=print) -> list[dict]:
    quick, d2, out = copy.deepcopy(live.load_rules()), draft(), []
    quick["independence"]["draws"] = 1000
    for i, (name, stations, windy, ratio, r, region, gap) in enumerate(cases or CASES):
        k, names = guess(d2, stations, gap), None if region is None else [str(x) for x in region]
        ratio = ratio or if_right(windy, k)
        n, diff = {"PASS 1": 0, "FAIL 1": 0, "PASS 2": 0, "FAIL 2": 0}, []
        for j in range(replicates):
            data = live.made_up(quick, np.random.default_rng([20261230, i, j]), windy, ratio, r, region)
            one, look = judge(quick, live.first_winter(data), k, names), 1
            if one["verdict"] == "UNRESOLVED":
                one, look = judge(quick, data, k, names), 2
            if "against_hrrr" in one:
                diff.append(one["against_hrrr"]["diff"])
            if one["verdict"] != "UNRESOLVED":
                n[f"{one['verdict']} {look}"] += 1
        p = {a: v / replicates for a, v in n.items()}
        out.append({"case": name, "D2 over HRRR": [round(min(k), 3), round(max(k), 3)], "CSI gain on HRRR, middle": round(float(np.median(diff)), 3) if diff else None,
                    "PASS at look 1": round(p["PASS 1"], 3), "PASS in the end": round(p["PASS 1"] + p["PASS 2"], 3),
                    "FAIL in the end": round(p["FAIL 1"] + p["FAIL 2"], 3)})
        say(json.dumps(out[-1]))
    return out


def main(a: list[str]) -> int:
    if a == ["odds"]:
        odds()
    elif len(a) == 5 and a[0] == "lock" and a[1] == "--run" and a[3] == "--log":
        print("live-d2.json written, sha256", lock(int(a[2]), Path(a[4]).read_text()))
        print("Not in force until the verifier passed it and it is on main. Next: the test-list entry (status bound, file and hash).")
    else:
        raise SystemExit("usage: newcomer_d2.py odds | lock --run N --log FILE")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
