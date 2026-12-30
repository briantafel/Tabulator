# Whistler forecasts against the Roundhouse gauge (test id `whistler-roundhouse`)

Written 2026-12-30, before any Roundhouse amount from winter 2024-25 or 2025-26 was read. Approved by Brian. Forecasting agent. **Report only: whatever it finds, no factor, weight or screen changes.**

## The question
At WHISTLER ROUNDHOUSE (ECCC 1108906, 1835 m, 2.8 km from the resort point), over Nov-Apr 2024-25 and 2025-26, how do these compare in water volume and hit score (CSI) at 2.5, 10 and 20 mm?
- **Blend x1.0**: `public/blend.json` weights, no factor. Live for Whistler since the change approved 2026-12-23.
- **Blend Canada**: same weights with the "Canada" factors it replaced, fitted on one station near Fernie.
- **NBM**, and ECMWF, GEM, GFS, HRRR and HRDPS where the archive has them.

## Already known
- **This season** (19 days to 12-24, printed by verify run 52717953143) has been read. On the first 17, forecast over gauge water was 1.90 for blend Canada, 1.71 ECMWF, 1.49 GEM, 1.40 GFS. This season is not scored here.
- One of those days shaped the gap rule: 41 mm on 12-23 after six missing days, when the models had about 14 to 23. It looks like several days added together. Not proven.
- **The Canada refit test** (`canada-water-eccc`): factors refit on ECCC gauges were not better at five other resorts. Whistler was not among them.
- Whistler's coverage at this gauge (78% of Nov-Apr days), and that no past day carries an A, E, F, L or M flag, are known from the same log.
- The two winters' model runs and the blend weights are not new: the weights were fitted on 2024-25 at other stations.

## The gauge is not the forecast point
It is **355 m above** the 1480 m point the forecasts are made for. Our strict rule allows 350 m, so this is not a strict pair. More water usually falls higher up, so a correct forecast for 1480 m should read a little low here. The gauge also misses wind-blown snow, which pushes the other way. The two cannot be separated, so **volume decides nothing**.

## Frozen rules
| Part | Rule |
|---|---|
| Data | `eccc_pairs.parquet` and `eccc_truth.parquet` from the latest verify run. No new pull, no verify rerun. Public sources only |
| Days | Nov 1 to Apr 30. All three Open-Meteo models present, or the row is left out. Comparisons with NBM, HRRR or HRDPS use only days they share |
| Flags | Days flagged A, E, F, L or M are missing (verify already drops them, so they cannot be put back here). T (trace) stays 0 |
| Missing days | Missing, never zero. **The first day after any gap is dropped**, whatever it reads: it may hold several days |
| Undercatch | No correction in the main result. Repeated with the gauge at x1.25, x1.5 and x2.0 (20%, 33% and 50% missed) |
| Day | The date verify gives it (shift 0). Repeated one day earlier and later, with the correlation to ECMWF lead 1 |
| Leads | **1-3 decide.** 4 and 5-7 are readings. GFS at leads 5-7 held about a third of its water in both past winters' files (a known fault), so 5-7 says little about today's feed |
| Far rules | "Blend Canada + far rules" is shown at leads 4-7: what Whistler would get today if it left the x1.0 list |
| Storm | Gauge days of 10 mm or more, at most 2 days apart. Every other day joins the nearest storm |
| Range | 95%, the wider on each side of 7-day date blocks and whole storms, 4,000 draws, widened for few groups (Student t). Never by row |

**Two comparisons, one verdict each**: blend x1.0 against blend Canada, and against NBM. Leads 1-3, both winters together.

| Verdict | When |
|---|---|
| NOT ENOUGH DATA | Either winter has under 60 station-days, 20 station-days of 10 mm or more, or 8 storms |
| HIGHER / LOWER | The CSI difference at 10 mm is wholly on that side of 0, has that sign in each winter, and neither 2.5 mm nor 20 mm lies wholly on the other side |
| NO DIFFERENCE SHOWN | Anything else |

Also printed, deciding nothing: each winter, each lead group, POD, FAR, number of calls, Brier, and CSI when every source makes as many calls as the gauge had. That last one matters: a wetter forecast can gain CSI by calling more often, and a factor is close to a pure size change.

## What a result would and would not justify
- **HIGHER than Canada:** the 12-23 change is supported at one gauge. It is still not a measured gain for Whistler's forecast point.
- **LOWER than Canada:** a reason to design a proper test and bring it to Brian. It would **not** justify putting the Canada factors back.
- **NBM better:** a reason to test NBM's weight on the coast. It would not justify a change at Whistler.
- **NO DIFFERENCE SHOWN:** not proof they are equal. x1.0 stays because it is the choice that fits nothing.
- **Nothing here supports a new Whistler factor**, or says anything about snow depth, Cypress or other resorts.

## Honest odds
At leads 1-3 the Canada factors add only about 15% to the water. On made-up data with very good models and 288 station-days, the range was still about 0.05 either side. **"No difference shown" against Canada is the likely answer.** One gauge gives one weather history: 540 lead-day rows are at most 180 days, and far fewer storms.

## Sample
Counts run 52814267130 (2026-12-30), no gauge amount printed. Files: pairs `19771853e97fb4cc`, truth `6b84707e423e0e8f`, both from the verify run of that morning.

| | 2024-25 | 2025-26 |
|---|---|---|
| Nov-Apr days | 181 | 181 |
| Gauge days | 155 | 153 |
| Dropped after a gap | 1 | 1 |
| **Station-days used** | **154** | **152** |
| Of those, 10 mm or more **forecast** (blend x1.0, lead 1) | 40, in 10 storms | 43, in 15 storms |
| 10 mm days forecast while the gauge was missing | 8 | 9 |

- So about 306 station-days and roughly 25 storms carry 918 rows at leads 1-3. The gauge's own storm count is printed with the score.
- ECMWF, GEM, GFS and NBM are there at every lead in both winters. HRRR is there at lead 1 only. **HRDPS has no past winter at Whistler, so it cannot be scored.**
- Missing days were about as wet as used ones in the forecasts (7.7 against 6.2 mm, and 8.1 against 8.9), so the gaps do not look like lost storms.
- The GFS fault is there at Whistler too: at leads 5-7 it holds 0.31 to 0.55 of its lead 1 water.

**Frozen 2026-12-30 with these counts. No rule changed after they were read.**

## One run
`scripts/diag/whistler_roundhouse.py score`, by hand through `.github/workflows/whistler-roundhouse.yml`. It refuses unless this page and the script match the hashes in `claude/test-plans.json` and the test is bound. A code fault may be fixed only if no rule changes, with a dated note here.
