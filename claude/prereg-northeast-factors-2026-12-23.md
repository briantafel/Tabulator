# Pre-registration: water factor 1.0 at leads 4-7 in Vermont and New York

Written 2026-12-23 by the forecasting agent, before any score of this change against a station. Approved by Brian 2026-12-23 as a
correction, not as a measured gain. Switch: `forecast.northeastFactorOne`. Resorts, leads and live dates: `leadRules` in
`public/blend-factor-overrides.json`.

**Why.** Vermont and New York have no fitted region, so the blend used the pooled western factors. Weighted over the three models these
are 1.22, 1.60, 1.54 and 1.54 at leads 4, 5, 6 and 7. GFS sits at the 2.0 limit at leads 5-7, learned from past-winter GFS data known to be bad.

**Already seen.** The forecast for 2026-12-28 (Stratton about 126 cm, above all 82 ensemble members) prompted the change. That storm was
picked because the forecast looked extreme, which favours the lower number, so it is left out of the sample.
With 1.0 that day goes from 125.8 to 75.0 cm at Stratton (same model runs, Actions run 51495597110), still above the members' 70.5 cm maximum.

## Test

- **Arms, same archived model runs:** OLD = the pooled factors in `public/blend.json` at commit cf234e1. NEW = 1.0. Same weights, no snow ratio.
- **Quantity:** water (mm), because the factor acts on water. Snow (cm, both arms through the same ratio) is printed, never gated.
- **Sample:** the 10 resorts; issue dates from 2026-12-24, valid days from 2026-12-31; months November to April. Leads 4-7. One issue per
  resort, day and lead: the newest one archived that issue date. Days past lead 7 are not scored.
- **Truth:** CoCoRaHS `precip_24h`, a reported 24 h total. PRIMARY = boards within 25 km and 300 m in height of the resort's mid; the
  nearest reporting board is the resort-day's one observation. SECONDARY = nearest board within 30 km at any height. The forecast is summed
  over the board's own window from its four 6 h blocks. A missing board, block or model run is dropped and counted, never zero.
- **Known tilt:** boards sit lower than mid mountain and catch less, which favours NEW. So the secondary set can never give a KEEP.
- **Scores:** POD, FAR, CSI, frequency bias and Brier (0/1) at 10 mm (main) and 25 mm, plus total water forecast / observed. By lead
  (4-5, 6-7), by board height against mid (under 150 m, 150-300 m) and by storm type (day temperature at mid above or below -1 C).
- **Ranges:** 90%, 1,000 draws of whole date blocks shared by both arms, seed 20261223; the wider of 7-day and 3-day blocks.
- **Enough data:** at least 30 distinct dates with 10 mm or more on a primary board, and at least 15 where the arms disagree at 10 mm.
  The resorts are close together and share storms, so dates count, not resort-days.
- **Looks:** 2027-05-01 and 2028-05-01, no others. If one wet day in eight is assumed (not measured), one season gives about 15 such dates,
  so the first look will probably say NOT ENOUGH DATA.

## Verdict (primary boards, leads 4-7 pooled, 10 mm)

- **KEEP:** the range of CSI(NEW) - CSI(OLD) is wholly above 0, or its low end is above -0.02 and NEW's water ratio is closer to 1.
- **REVERT to a fitted factor:** that range is wholly below 0, or NEW's water ratio is under 0.80 with OLD's closer to 1.
- **UNRESOLVED:** anything else. **NOT ENOUGH DATA:** below the bar above. In both, 1.0 stays because it adds no unfitted number; neither may be called a gain.
- A Northeast factor fitted on these same boards is a new test on later days, not a result of this one.

## Records

- What was issued is never rewritten. The issued-forecast score reads the published files; each carries `waterFactorOneLeads` from the
  change on, and the parameter hash changes with it. Its headline has no Vermont or New York truth, so it does not move.
- Jobs that rebuild "ours" (`digest.py`, `refit.py`) use 1.0 only for issue dates inside `issued`, and stop with an error if that
  disagrees with the published file. First date: 2026-12-24, valid only if merged on 2026-12-23 local time; otherwise the day after the merge.
- Amendments go here, dated, before a look.
