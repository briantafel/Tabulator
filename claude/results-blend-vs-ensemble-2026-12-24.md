# Big storms: published blend or ensemble median? Result, and a proposed test

Replay run 51531972662 on branch `diag/blend-vs-ensemble` (commit 0294111, never merge). The plan was committed there before the run
(`claude/prereg-blend-vs-ensemble-2026-12-24.md`). Reused: the 2026-12-24 verify tables and the archived ECMWF and GEFS members. No new pulls.
Nothing in the app changed.

## Verdict on the main test: BLEND BETTER, because the median is too dry, not because the blend is sharper

West, SNOTEL / BC water, leads 4-7, 2025-26 and this season to 12-21, 20 mm a day: 1,404 events on 80 dates.

| | POD | FAR | CSI | calls / events |
|---|---|---|---|---|
| Blend | 0.40 | 0.48 | 0.290 | 0.77 |
| Ensemble median | 0.19 | 0.29 | 0.179 | 0.27 |
| Ensemble 75th percentile | 0.33 | 0.45 | 0.263 | 0.61 |

- Blend minus median: +0.112 (90% range +0.054 to +0.160). At 40 mm +0.121 (+0.065 to +0.176), 30 dates.
- With both cut to the same number of calls: +0.008 (-0.017 to +0.033). No difference in skill shown. At 10 mm the median is better there (-0.034, -0.052 to -0.017).
- Against the 75th percentile no difference is shown at any threshold.
- The median is raw, the blend is corrected. The ensemble was about 8 h newer; one lead older, the blend's lead grows.
- In snow (same ratio for both) against SNOTEL hourly depth peak: no difference at 15 or 30 cm. The blend called 30 cm twice as often as
  it was measured (1.99), total 1.72 times. Depth gain under-reads new snow, so this is a warning, not a finding.

## Days like Stratton: the blend is usually too high, and the median too low

Blend 25 mm or more and at least 2.5 times the median, West:

| set | cases | dates | blend | median | fell | fell / blend (90%) | reached the blend |
|---|---|---|---|---|---|---|---|
| shipped western factors, leads 4-7 | 209 | 47 | 36 mm | 10 mm | 21 mm | 0.58 (0.44 to 0.84) | 20% |
| same, lead 4 | 50 | 24 | 35 | 10 | 24 | 0.67 (0.42 to 1.06) | 24% |
| same, this season, leads 4-7 | 93 | 16 | 38 | 10 | 19 | 0.48 (0.22 to 0.68) | 10% |
| factor 1.0 (Stratton's rule), leads 4-7 | 35 | 12 | 35 | 9 | 12 | 0.33 (0.13 to 0.63) | 3% |

The plan's bar for "too wet there" (range wholly below 0.80) was just missed by the first row (0.84). The other rows are under 30 dates.
When the blend was within 1.5 times the median it was right on average (1.02).

## Northeast: cannot be answered

- Boards near mid height: 2 resorts, 4 dates with 10 mm. All boards (low ones included): 14 dates with 20 mm, one with 40 mm.
- All boards, 10 mm, 71 dates: blend beats the median, +0.079 (+0.045 to +0.114); same number of calls, no difference.
- All boards, blend 25 mm or more: 26 cases on 9 dates, about half fell (0.51), 8% reached it. Low boards catch less.
- Stratton-like: 4 cases in two winters and this one. 30 dates would take many winters, so the rule has to be tested in the West.

## Proposed test (not approved, nothing built)

- **Rule:** leads 4-7, blend 25 mm or more and at least 2.5 times the ECMWF + GEFS median: use the midpoint of the two. All other days unchanged.
  The midpoint comes from the table above, so those days may not be used to judge it.
- **Sample:** West as above, valid days from 2026-12-29, newest ensemble at issue time. At least 30 distinct triggered dates.
  This season gave 16 in 40 dates, so about mid-March 2027. One look, 2027-04-14.
- **Pass:** on triggered days fell / forecast moves closer to 1 with the 90% range of the change wholly on that side, AND over all days the 20 mm CSI
  change has a low end above -0.02. Date blocks as in the replay. Anything else: no change.
- The Northeast would only inherit it, labelled untested there.
