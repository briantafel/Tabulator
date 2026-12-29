# Result: wind gusts on past winters (2026-12-29)

**HRRR: PASS. NBM: UNRESOLVED.** One official run, judge run 52545381813 (counts 52542696847, pull 52524421024, freeze 52524203829). Rules: `scripts/wind/prereg.json`, sha256 45509d62..., unchanged from freeze to judge. The verifier confirmed on 2026-12-29 that both verdicts stand. It could not read the private rows, so it did not recompute the 90% ranges or rebuild truth from raw reports.

| | HRRR, 1 day ahead | NBM, days 1 to 3 together |
|---|---|---|
| Judged on | winters 2023-24 to 2025-26 | winter 2025-26 |
| Windy station-days, storms | 377, 60 | 178, 14 |
| Multiplier (fitted on earlier winters) | 1.0348000285775523 | 1.1269915966386557 |
| CSI | 0.466 | 0.412 |
| Persistence CSI, random CSI | 0.310, 0.174 | 0.349, 0.194 |
| Gain on persistence (90% range) | +0.156 (+0.114 to +0.199) | +0.063 (-0.030 to +0.149) |
| Windy rows caught (POD), false alarms (FAR) | 63%, 36% | 48%, 25% |
| Calls / windy rows (0.67 to 1.5 allowed) | 0.98 | 0.64 |

Windy = a gust over 45 mph (72.42 km/h) at 08:00-16:00 local.

## What may be said
On three past winters, November to April, the HRRR forecast from the evening before called days with lift-hour gusts over 45 mph better than "same as today" and better than chance, at Wolf Creek Pass, Copper Mountain's top, Berthoud Pass (Mines Peak) and Dakota Hill. Berthoud is left out of 2024-25 and Copper out of 2025-26 (too little data). A source no better than "same as today" passes a test like this by luck about 7 to 10 times in 100 (approximate: simulated at up to 17% windy days, the real rate was 22%).

NBM has no verdict: neither a pass nor a fail. That winter is used up.

## What it does not show
Any other resort, summit or state; HRRR beyond one day; that HRRR beats NBM; NBM 5.0, the version running now; how we compare with the paid wind forecast; that it works this winter; that the 45 mph veto is ready.

## Cautions for later work (verifier)
- One multiplier does not fit every station: HRRR misses 46% of windy days at Berthoud (bias 0.60) and over-calls at Dakota Hill (bias 1.44). The pooled bias of 0.98 is partly those two cancelling. This matters for any veto.
- The PASS does not lean on Berthoud (gain +0.195 without it). It leans most on Dakota Hill (+0.109 without it). Those two are about 20 km apart and supply 78% of the windy days.
- Persistence is a weak floor at Berthoud: calling every day windy there scores 0.459, against HRRR's 0.512.
- Likely reason NBM fell short on calls, not grounds to re-judge: its multiplier was fitted in a winter without Berthoud and judged in one where Berthoud gave 57% of windy days.

## What the PASS allows
HRRR, with the multiplier frozen at 1.0348000285775523, may enter the live-season wind test. Nothing on screen, no veto and no resort number changes.
