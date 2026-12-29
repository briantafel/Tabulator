# Faster honest answers on snow by height: ideas judged, 2026-12-29

Forecasting agent. Design and feasibility only. No outcome was read, nothing pulled or scored. Station facts come from positions in `scripts/elevwater/lists.json`. The verifier passed it with changes on e655b6e4; they are applied here. Nothing here is binding.

**UPDATE, 2026-12-29, later the same day: idea E is dropped (Brian).** Past runs start only on 2024-02-04, about 10 storm weeks at the tops where 12 were needed. Winter 2023-24's gauges are back in ewg-2's training and may never judge a height rule. The any-snow half goes on alone as `any-snow-2024`, frozen on main. Everything below about E, the hold and nine winters is history. The fact line (D) may use 2023-24 again.

## Recommendation

**Do idea E next: replay the blend we actually ship on January to April 2024.** It tests our own forecast's water at resort tops on days that are **unread for our blend**. They are not untouched: the ensembles were scored at mid stations that winter, and ewg-1 used its gauge totals inside a ten-winter ratio. **It may stop or support the early estimate. It cannot replace look 1 or give a PASS.** The base stays unsolved.

**Winter 2023-24 is now out of ewg-2's training** (nine winters, 2014-15 to 2022-23), in the draft. It is not lost: it stays in the archive and returns to training in the next version, once the replay has run.

## Ranking, by accuracy gained per effort

| # | Idea | What it can show | Effort | Earliest honest date | Main way it fools us |
|---|---|---|---|---|---|
| 1 | **E. Our blend replayed, Jan-Apr 2024** | Whether the fix makes **our** water worse or better near mid, above mid and at low gauges | Small to medium: replay code exists | None promised. Plan for February 2027, after a probe | One part-winter, 6 top stations, 2024 versions of the models |
| 2 | **A(i). GEFS ensemble mean, 2020-21 to 2022-23** | The same with a stand-in forecast, over three winters | Medium: forecasts already held | Only after E | A coarse model's errors are not our blend's errors |
| 3 | **D. A fact line in the sheet** | Nothing about the forecast. Useful to skiers at once | Small | Late January, on winters to 2022-23 | Readers take it as a forecast, or "the top" as the summit |
| 4 | **B. ASO lidar snow maps** | Whether our base-to-top ratio is plausible where there are no gauges | Medium | February | Melt at the base makes the ratio look too steep |
| 5 | **A(ii). GEFS reforecast, 2000-2019** | The same as A(i) with many more storms | Large | March or later | Same as A(i), with older data and Stage A's days |
| 6 | **C. Synoptic mountain stations** | That stations exist and report; a sanity look at 2 or 3 storms | Small, but needs a token and answers on terms | About 3 weeks after the token | A few storms look like a pattern |

## E. Replay our shipped blend on January to April 2024 (my idea)

- **Why it works.** Open-Meteo's page says most of its past model runs start in January 2024. We only ever fetched from November 2024. `scripts/elevwater/replay_blend.mjs` already rebuilds the shipped blend from those runs, with the live functions. The factors were fitted on later winters, so these months are outside the fit.
- **To pull.** Three models at the 26 resorts that have a non-Utah guard station (or Thaynes Canyon), about 17 weeks: 26 x 3 x 9 two-week pieces, about 700 requests before their weighting for many variables. Gauges at 52 guard stations for one part-winter, 3 requests. A few MB.
- **Probe first, dates only:** for each of the three models and each of leads 1, 2 and 3, the **first valid day** with rain values at one resort per region, and nothing else. It prints dates, never amounts. The page does not name the models one by one. If any model is missing at any of those leads, it is not our blend, and E stops.
- **Then a refusal, before any pull:** the function that guards ewg-2's sealed stations also refuses winter 2023-24 to every by-height script, fit, trial and fact line until E has been scored.
- **Sample, from ewg-1's rates:** about 17 weeks at 0.8 gives 13 or 14 weeks with a 10 mm day at the tops (12 needed), and about 60 to 70 station-days (30 needed). Tight on weeks. A later start than January loses weeks one for one.
- **Top stations: six, Thaynes Canyon included,** the same as in ewg-2's Stage B: Taos Powderhorn, Independence Lake, Rabbit Ears, Tower, Vail Mountain, Thaynes Canyon. Five are needed, so one may be lost. Thaynes is in Utah, whose slopes were seen for December 2025 to February 2026, not for 2024. The result is also printed without it. If the two disagree, it is "not checked".
- **What it can say:** HARM, NO HARM SEEN or NOT CHECKED, near mid and above mid, days 1 to 3, with two of ewg-2's three limits: hit rate at 10 or 20 mm (0.02, 90% range wholly below 0), and water error (0.05). The third, the map's wet bias, needs the map and cannot be computed at stations. The 0.05 limit is checked on the measured value: a fix with a true harm of exactly 0.05 passes about half the time.
- **What it cannot do:** replace look 1, shorten Stage B, or give a PASS (ewg-2 draft, section 14). The shape needs 20 storm weeks, which 17 weeks cannot hold.
- **The base:** low gauges yes, low boards no (20 weeks needed). So no base verdict.
- **It must also hold out:** test slopes use no station within 50 km. That is harsher than real use.

**One trial shares the run: the chance of any snow (trial 1),** at mid stations. The lone-model rule was planned here too and is **dropped**: a lone model comes about 4 storms a winter, so a part-winter cannot judge it, and each extra question on one small set weakens the others.

| Trial 1 in this run | Fixed before the pull |
|---|---|
| Question | Event model against our blend, **at the same number of calls**, 2.5 mm of water, days 1 to 3, mid stations |
| Settings | Fitted on 2024-25 and 2025-26 together, frozen before the pull |
| PASS | The low end of the **95%** range of the gain, resampling whole storms, is above 0 |
| FAIL | The high end is below 0 |
| Otherwise | No answer. It is not run again on this winter |
| Power, rough, assuming the true gain is **+0.021** (the mean of the two winters) | **About 40 to 57%.** At +0.013 it is about 18 to 26%; at +0.029, about 65 to 84%. Worked out from the two winters' ranges, scaled from 26 weeks to 17. It treats weeks as independent storms, so the truth is probably a little lower. A real gain can easily end as "no answer" |

## A. Old winters with a stand-in forecast

**Station points are not missing.** The app takes water at the resort's forecast point and applies the height change to it, and ewg-1 scored guard stations within 15 km the same way. So resort points are the right forecast for them. Only pairs far from any resort lack one, and the ratio test needs no forecast.

**(i) GEFS, held in R2.** 31 members, 00Z, 0.25 degree, all resorts, November to April from 2020-21. The three winters before 2023-24 are about 540 runs. To add: gauges at guard stations not yet saved. The slopes would have to be trained on winters before 2020-21 (six, the minimum), as a separate fit from the one we ship.

**(ii) GEFS reforecast.** Daily 00Z, five members, 0.25 degree, 3-hour steps to day 10, 2000 to 2019, one variable per file. Ten winters to day 4 is about 1,810 runs x 5 members x 32 steps, about 290,000 messages. File sizes are not stated in NOAA's description. At a guessed 0.5 to 1 MB each that is 150 to 300 GB of traffic, for a small saved table. No code exists. It would score 2004-14, the days Stage A uses, so it may only follow Stage A.

**What it proves about our blend:** that multiplying a forecast's water by our ratio helps or hurts yes/no hits at tops, for a forecast with GEFS's errors. **What it does not:** our blend's level near mid. That is exactly where ewg-1 failed, and it differs by model. So A cannot replace Stage B for the top or the base. It is stronger evidence for early use, and a warning if it shows harm.

**Which winters are really unread, by height?**

| Winters | Who has read them | By height? |
|---|---|---|
| 2024-25, 2025-26 | ewg-1, Verify, error budget | **Read** |
| 2020-21 to 2022-23, and 2023-24 (**held for E**) | Ensemble scores at mid stations; error budget compared gauges 300 m or less apart; ewg-1 used each pair's 10-winter total (2014-24) as a reference | **Tops and bases against a forecast: not read, as far as I know. All of it is unread for our blend.** Pair ratios: read only inside a 10-winter total |
| 2014-15 to 2019-20 | ewg-1's 10-winter totals | Training for ewg-2 |
| 2004-05 to 2013-14 | Snow-water medians in the season file | Reserved for Stage A |

I have not searched every old branch and run log. The verifier should, before any of these is called unread.

## B. ASO lidar snow-water maps

- **What it is:** 50 m maps, 2013-04-03 to 2019-07-16, from measured snow depth times **modeled** density. GeoTIFF. Volume, terms and login are not stated on the page I read.
- **Resorts inside a flown box** (NSIDC's listed corners against our resort points): Bear Valley, Kirkwood, June Mountain, Mammoth, Crested Butte, Telluride, Wolf Creek, Mt. Bachelor. Palisades is just outside one. A box is not the flown outline, so each needs a look at the map. **No Jackson, no Utah.**
- **Use:** compare snow water by height on the resort's own slopes with our ratio. It reaches ridges and heights no gauge does. Mammoth, the one resort with too few gauge couples, is covered.
- **Limits:** it is snow on the ground, not snowfall. Most flights are in spring, when the base has melted and the top has not, so the ratio reads too steep. Rain at the base has the same effect. Wind strips ridges and fills bowls. Grooming and snowmaking change the runs. Only flights near peak snow, above the melting part, say anything about ours.
- **Verdict value: none.** It is a plausibility check, like PRISM, but on real slopes and independent of gauges. Fix in advance: which flights, which heights, and what gap sets a resort to g = 1.

## C. On-mountain stations through Synoptic

- **Needs:** Brian's trial token. Paid data, private use only. Whether we may keep anything afterwards is not settled.
- **What we would get:** by their pricing page, 7 days back and 14 live, about 21 days. That is 2 or 3 storms at each mountain, and the same storms at all of them.
- **What it can show:** which stations report, their heights and sensors, and one picture of a storm by height at Jackson, Alta, Crystal, Baker and Stevens. **It cannot score anything.** Our own rules need 20 storm weeks.
- **It becomes valuable only with history.** Ask Synoptic for 2024 to 2026 at about 25 stations before starting the clock, because a second trial is generally not given. The Jackson patrol plots, asked for directly, may be the better road to the same thing.

## D. A fact line in the resort sheet

- **Wording that can be true:** "Over nine winters, the gauge at 10,290 ft at Vail caught about X times the water of the one at 9,500 ft, 15 km away." **Not** "the top gets X times mid-mountain": the highest gauge is below most summits, and it measures water, not snow.
- **Resorts with support, from positions:** a high gauge (150 m or more above mid) and another near mid, both within 15 km of the resort and 200 m or more apart in height. **Six:** Steamboat, Vail, Park City, Sierra-at-Tahoe, Homewood, Mt. Hood Skibowl. Taos and Sugar Bowl have both kinds, but too close together in height. **Jackson does not qualify.**
- **Checks that make the fact true, set in advance:** 8 or more complete shared winters of the nine from 2014-15 to 2022-23; the ratio of the first and second halves within 10% of each other; at least 8 of 9 single winters (or 7 of 8) within 15% of the average; the heights printed; no missing day filled. A resort that misses one shows nothing.
- **It changes no number,** needs no forecast test, and uses winters to 2022-23 only. **Not 2023-24:** Vail's upper gauge, Vail Mountain, is one of E's six top stations, and so are Tower at Steamboat and Thaynes Canyon at Park City. After E has run, the line may add that winter. It still needs a verifier and a switch.
- **Accuracy gained: none.** It does answer the question skiers ask, today, honestly.

## What I would do, in order

1. Probe the 2024 runs: first valid day per model and lead. **data-engineer, Sonnet 5.6.**
2. Build and test the refusal function. **forecasting, Opus 5.6.**
3. If all three models exist, register E with trial 1 in it, on main and in the test list. Then pull and score once, after Stage A's slopes are frozen. **forecasting and verifier, Opus 5.6.**
4. Build D for the resorts that pass. **data-engineer and product-ux, Sonnet 5.6.**
5. A(i) only if E falls short of its minimums. B after Stage A. C only with history. A(ii) not now.

## Sources
- Open-Meteo previous runs: https://open-meteo.com/en/docs/previous-runs-api
- GEFS reforecast description: https://noaa-gefs-retrospective.s3.amazonaws.com/Description_of_reforecast_data.pdf (stored copy)
- ASO snow water: https://nsidc.org/data/aso_50m_swe/versions/1
- All three were read through a summarizing tool.
- Synoptic limits: `claude/wind-model-design-2026-12-22.md`. GEFS held: `claude/state-2026-11-22-past-winters.md`, `scripts/archive/dynamical_ens.py`.
