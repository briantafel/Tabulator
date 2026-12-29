# Trial track: try ideas every week without spoiling the proof, 2026-12-29

Forecasting agent. Design only: nothing built, run or scored. The verifier passed it with changes on e655b6e4; they are applied here. Times and sizes marked (est.) are guesses to be measured in the first week.

## In short

- **Two lanes.** The **fast lane** tries many ideas on old winters and beside the live forecast every day. Its results are leads. The **proof lane** tests one frozen idea on data nobody has used. Only the proof lane can say "better".
- **Top three trials:** (1) a chance-of-snow model that **passed its gate in November and then stalled**, with a smaller gain once both sides make the same number of calls; (2) a rule for when one model stands alone; (3) NBM and HRRR on big days.
- **Fastest real check:** January to April 2024, a part-winter unread for our blend. It can be scored once, for the resort tops and trial 1 (section 2). Plan for February; no date is promised until a probe shows which days exist.
- **Trial 1's gain is small and unproven in one of two winters.** It is first because it is ready, not because it is large.
- **What cannot be sped up:** storms. The West gives about 17 storms a winter with a 25 mm call, about 3 a month. More runs, models and resorts multiply rows, not storms.

## 1. Trial forecasts beside the live one

The live blend as "arm 0" plus up to 8 variants, one change each, saved before the weather happens.

| Point | Design |
|---|---|
| Where | A new workflow, `trials.yml`, **not a step in blend.yml**. Twice a day, after the 00Z and 12Z blends, it reads the raw model files blend.yml has already saved (`raw/source=open-meteo-forecast/.../<runId>.tar`), plus NBM, HRRR and ensemble rows in the bucket |
| Code | `scripts/trials/`, importing the live functions from `scripts/blend/lib.js`. Each variant is one small file with an id and a fixed settings block |
| Parity check | Arm 0 must equal the published numbers for that run exactly. If not, the trial run fails and saves nothing |
| Saved as | `trials/issued/<date>/<runId>.ndjson.gz`: the issued-forecast columns plus `variant`, `variant_hash`, `code_commit`, `saved_at`. Never overwritten. A row counts only if `saved_at` is before the valid day starts |
| Isolation | Own queue. Read-only repository permission, so it cannot commit. **Bucket access:** a key that can write only under `trials/`, if Cloudflare can issue one (ops to check). If not, one write function that refuses any other path, with a test that tries to break it, and no other upload command in the workflow. blend.yml never calls it or waits for it. If it fails, the live forecast does not notice; one alert issue opens |
| Runtime | About 4 minutes a run, 1 hour a week (est.) |
| Storage | About 14,000 rows a day, 40 MB a season (est.) |
| Never | Shown in the app, read by the app, or written to `public/` |

A variant missing an input saves no row for that day. It never falls back to arm 0, which would look like a tie.

## 2. Two lanes

| | Fast lane | Proof lane |
|---|---|---|
| Data | 2024-25 and 2025-26, plus this season day by day | Untouched days only |
| Ideas at once | Up to 8 live, any number on old winters | 2 |
| Rules | Written before the run, short | Full pre-registration, on main, in the test list |
| Looks | Weekly | Fixed dates, or one run |
| Words allowed | "Lead", "no sign", "killed" | "Better", "no better", "not enough data" |

**Moving up.** A lead goes to the proof lane if it wins in both old winters; its storm-by-storm 90% range is above 0 in at least one and not wholly below 0 in the other; it survives the false-winner check; it does no harm at 40 mm; and it is not worse live after 5 storms. Then the verifier checks it and Brian says yes. **Trial 1 does not wait for the 5 live storms, because its proof is the 2024 data.**

**Untouched data we have:**
1. **February to April 2024, past model runs only: unread for our blend, not untouched.** Ensembles were scored at mid stations that winter. **One scoring run, one question:** trial 1, as the test `any-snow-2024`, frozen on main (cd36005a). The height half is dropped and winter 2023-24's gauges are back in use (Brian, 2026-12-29). They may never judge a height rule.
2. **Days after a test is registered.** Slow, always honest.
3. **GEFS with gauges, 2020-21 to 2022-23,** for ideas that need only an ensemble. Already read at mid stations, so weaker.

**False winners.** With 20 ideas and no real gain anywhere, about one looks good by luck.
- Every idea ever tried is counted, killed ones too. The report prints that number.
- **The count starts with what we have already tried,** not at zero. From the test list and state docs that is at least 20: new factors, trace floor, model rain share, regional snow ratios, NBM in and alone, HRRR, the GEFS mean, event calibration (2), event model, per-resort amounts, neighbour amounts (4 forms), storm type, the 25 mm limit, two GFS fixes, the warm cap, NBM lines. The exact list goes into `claude/trials.json` before the first run.
- **Check:** for each idea, gain divided by its own storm-to-storm error, so a noisy idea cannot win by noise. Swap idea and live blend at random, whole storms at a time, 2,000 times, all ideas together. **The equal-calls cut is worked out again inside every draw.** An idea is a lead only if it beats what the **best of all ideas ever tried** gets by luck 9 times in 10. Old ideas whose rows are not saved count as extra random draws.
- Main measure: **one per trial, named before it runs** (section 4). For yes/no forecasts it is the hit rate **at the same number of calls**. Otherwise an idea "wins" by calling more or less often. That has fooled us before.
- Ranges resample whole storms. Rows, station-days and storms are all printed.
- Settings are fitted on one winter and judged on the other, both ways.
- Both old winters have been used many times, so a win there is worth less each month. That is why the 2024 data matters.

**Weekly peeking** is fine in the fast lane, because nothing is decided there. It is never evidence in the proof lane.

### Keeping the sealed looks sealed

Trials share days with the issued-score looks (2027-02-02, 04-14), the forward test (04-14), wet-snow, Northeast and ewg. So the weekly report **may print only the following. The same limit covers job logs, step summaries and uploaded files, because the repository is public:**

- For each variant: storms, station-days, share of rows saved, and days it differed from live.
- **Variant minus live**, never either one alone: the change in hit rate at equal calls, at 2.5, 10 and 20 mm of **water**, **days 1 to 3**, West pooled, mid stations, from 5 storms on.

**It may not print:** any score, bias, total or hit rate of the live blend; anything against the paid benchmark; 3-day snow totals, or snow at 15 or 30 cm (issued-score); **days 4 to 7** this season until 2027-04-14 (forward test); Vermont and New York; anything by station height; the wet-snow boards; a single storm or resort. A trial that only shaves the factors above 25 mm is **not run live**, because it would reveal wet-snow Test B. It may use old winters.

**Trial 2 (lone model): same ruling.** It cuts mostly the days Test B is about. Its live numbers may be **saved but not scored or printed** until Test B has a recorded result, 2027-05-01 at the earliest. Old winters only until then. **Trial 7** changes rain and snow, not water, so live it prints counts only.

**A live score is already public.** `public/refit-report.json` shows our own water hit rates and volume for this season, days 1-3 and 4-7, each week. That is an older, approved report. It is not what the sealed looks measure, but nobody should say our live score is hidden. The trial reports add no other.

The scorer holds a list of allowed outputs, with a test that fails if it prints anything else. The full rows stay in the bucket, unopened.

## 3. Kill, retest, preview

**Kill** (kept in the list, with the reason):
- It loses in both old winters on its main measure, or its range is wholly below 0 in one.
- It changes fewer than 10 storm-days in two winters: too rare to test.
- It needs data we cannot have at forecast time.
- Live: after 8 storms, worse by more than 0.03 on its main measure, or an input missing on over 20% of days.

**Retest** only for a new reason: a new model version, a new source, a fixed fault, or a changed mechanism written down first. More of the same data counts after 10 new storms. Two retests a season.

**A labelled preview before proof needs all of:** a lead by the rules above; 8 live storms saved with no kill (trial 2: saved only, see section 2); no harm at 40 mm or on deal breakers; its own switch, off by default (anyone can opt in, as `preview` works today); the words "Estimate, not yet confirmed"; a rollback rule; the verifier; Brian's yes. It never changes the headline number, rankings or vetoes. Those need proof.

## 4. First trials, ranked by accuracy gained per effort

| # | One change | Main measure | Data in hand | First lead | Earliest proof | How it could fool us |
|---|---|---|---|---|---|---|
| **1** | **Chance of any snow** from the event model (`event_model.py`, method 2) instead of "blend is 2.5 mm or more" | Hit rate at equal calls, 2.5 mm, days 1-3 | Both winters: gate **passed** 2026-11-30. **At equal calls: +0.029 (0.016 to 0.042) and +0.013 (-0.003 to +0.030).** About 0 at 10 mm | Rerun on this season, cut as below: first half of January | `any-snow-2024`, one run on February to April 2024. **Chance to pass about 16 to 32% if the true gain is +0.021** (verifier; it replaces the 40 to 57% written here before), so "no answer" is likely | It helps "any snow", not powder. In one of two winters the gain is not clear. Its level moved between winters: 50-70% came true 51% of the time in one, 62% in the other. Not ready as a printed percent |
| **2** | **Lone model:** if one corrected model is over 2 times the mean of the other two and the blend is 20 mm or more, use the middle of the three | Hit rate at equal calls, 20 mm, days 1-3; no lost hits at 40 mm | Both winters, all three models | First or second week of January, old winters only | Days after 2027-05-01 | Rare: a lone GEM comes about 4 storms a winter. It may cut real 40 mm days, as the 25 mm limit did |
| **3** | **NBM (days 1-3) and HRRR (day 1)** join only when the blend or NBM is 20 mm or more | Hit rate at equal calls, 20 mm | Both winters; live NBM v5.0 since November | Old winters known: +0.012 and +0.027 at 20 mm, not at equal calls. Live: about mid-January | 2027-05-01 | Much of the gain was a newer run, not a better model. Both failed their 10 mm gates. The old wins were on NBM v4.3 |
| **4** | **ECMWF 9 km** in place of 25 km | Hit rate at equal calls, 10 mm, days 1-3 | Live since 2026-12-22. Days 1-7 back to 2025-10-01 at Open-Meteo, not pulled, some holes | About a week after the pull | 2027-05-01 or later | One old winter, so fit and judge share it |
| **5** | **Average our last three forecasts** for days 2-3 | Hit rate at equal calls, 10 mm, days 2-3; no loss at 20 mm | Both winters (older leads of the same runs) | First or second week of January | 2027-05-01 | Smooths big days away. It uses older data, against our freshness rule, so it must win clearly |
| **6** | **GEFS mean** as a fourth member, days 1-3 | Hit rate at equal calls, 10 mm, days 1-3 | Six winters from 2020-21 | Known: 0.00 to +0.02, not at equal calls | 2027-05-01 | Mostly volume. The 2025-26 result has been read already |
| **7** | **Rain or snow by 6-hour block** from NBM's low and high snow line | Rain or snow right at station height, false alarms and hits | NBM both winters and live | Late January, old winters | 2027-05-01; the Sierra maybe 2028 | Station temperature is not resort temperature. Few warm storms |
| **8** | **GEM's three models apart** | Hit rate at equal calls, 10 mm, day by day, days 1-3 | Since 2026-12-28 only | About 30 storm dates: mid-February | Next winter | One part-season. The splice near hour 84 can look like skill |

- **The trial 1 rerun has a hard cut,** built and tested before it runs: forecasts issued to **2026-12-24** only, **days 1 to 3** only, for this season's rows. A later row stops the run. Today's script would read everything, print the live blend's own scores and upload them as a file. It must first print differences only for this season. Old-winter output stays as it is.
- **Above-mid water by height** stays on its own track (ewg-2) and shares the 2024 run with trial 1.
- **Trial 1 is a good test left lying.** Its next step, written on 2026-11-29, was a rerun in mid and late December. The workflow has no run after 11-30.
- **A correction:** `claude/preread-A-data-weights-scoring-2026-12-21.md`, item 5, quotes +0.185 at 10 mm for this model. Those lines are the script's self-test on made-up data (35,560 rows). The real table, further down the same log, has 76,384 rows and shows about 0 at 10 mm. Do not use the +0.185.

**What live trials can show by April:** about 3 storms a month can catch a fault or a large loss. A true gain of 0.01 to 0.02, which is what most of these promise, will not show in one season.

## 5. Weekly rhythm

| Day | What | Who |
|---|---|---|
| Friday | Kill, keep or move up. Both reports are generated | forecasting, Opus 5.6; ops job |
| After the reports | **Ideas pass** | Fable 5.2, once a week |
| Monday | **Screen the ideas.** Pick at most 2 to build | forecasting, Opus 5.6 |
| Tue-Wed | Build the variant and its test; pull missing old data | data-engineer, Sonnet 5.6 |
| Wednesday | Old-winter runs, then the weekly live comparison, after issued-score | ops, Sonnet 5.6; the job runs itself |
| Thursday | One check of the week's batch | verifier, Opus 5.6 |

**Cost a week (est.):** runner time 2 to 3 hours, free on a public repository. Agent runs: about 6 (1 Fable, 2 Opus forecasting, 1 Opus verifier, 1 to 2 Sonnet). A week with no idea worth building builds nothing.

**Order to build:** (1) the cut for trial 1's rerun, with its test; then that rerun, and trials 2 and 5 on old winters with one small shared scorer. No daily job is needed for that. (2) The Jan-Apr 2024 probe. (3) The daily trial job.

### The weekly ideas pass (Fable 5.2)

**It proposes. It never runs, edits, scores or merges anything.**

| Step | Rule |
|---|---|
| **Reads, and nothing else** | The two generated weekly reports; `claude/ideas-ledger.json` (rejected ideas included); the test list; the trials file, as far as section 2 lets it be printed; the error budget; `public/flags.json`; the list of sources collected but unused; the two newest state docs; this design |
| **Never reads** | `issued/looks/`, `issued/forward/`, wet-snow looks, wind scores, ewg results by height, the sealed Verify report, trial rows in the bucket, or paid data. It gets a folder holding only the allowed files. It has no bucket keys |
| **Puts forward** | At most **3 ideas**, ranked by accuracy gained per effort, plus **at least 1 "put it into use" step** for something already collected or already passed. "No idea this week" is allowed. "No use step" needs a reason |
| **Each must state** | The evidence, with file or run; the one change; data in hand; how it could fool us; the first step; the earliest honest date; owner and model; expected gain with its basis, or "unknown"; effort; lane; steps left to go live; which past idea it resembles and why this differs |

**Where ideas may come from:** the error budget (to 12-24), old winters, model documentation, papers, gaps in the data, and what the forecast **said**. **Not** from how the live blend scored since 12-25, a closed file, or a look not yet due. If a storm in the news starts an idea, that storm is left out of its test.

**Then:**
1. **Screen (forecasting, Opus 5.6, in a new session that did not write ideas that week):** repeat of a rejected idea? data really in hand? would it open a sealed look? enough storms? Accept, park or reject, with a reason in one line.
2. **Trial** under sections 2 and 3. The verifier checks results.
3. **Brian approves** anything that touches the live forecast, or shows on screen.
4. **Rejected ideas stay in the ledger** with the reason. One comes back only with a new fact, named in `resembles`.

### Is Fable worth it? Judge after 4 weekly passes

Results cannot decide it in four weeks: too few storms. So judge the ideas, blind.
- Each week Opus also writes up to 3 ideas and a "put it into use" step from the same folder, **before** it sees Fable's. Both fill in **the same template**.
- A script removes the author, shuffles the order and gives each idea a code.
- **The screener is a separate session** that wrote none of them. It accepts, parks or rejects before authors are shown.
- The verifier, not told who wrote what, marks each on four yes/no points: new, not in the ledger; possible with data in hand; evidence checks out; first step can be done as written.
- After 4 weeks there are up to 12 ideas and 4 use steps a side. **The same two routes count for both:** (a) accepted ideas; (b) an idea or step that became a lead or went into use, and that the other side's list never held. **Keep Fable** if it is at least 3 ahead on (a), or ahead on (b) without being behind on (a). **Otherwise stop,** and let Opus do the pass.
- Honest limit: 12 against 12 is a judgement, not a proof. Look again after 12 weeks, when trials have results.
- Extra cost of the comparison: one short Opus pass a week, for 4 weeks.

## 6. File formats

**`claude/trials.json`,** one entry per trial:

```json
{"id": "lone-model-1", "title": "Middle of three when one model stands alone", "owner": "forecasting",
 "lane": "fast", "status": "running", "created": "2027-01-04", "change": "one sentence", "idea_id": null,
 "variant_hash": null, "inputs": ["open-meteo-previous-runs"], "main_measure": "csi_equal_calls_20mm_d1_3",
 "expected_gain": {"value": null, "basis": "unknown"}, "fools_us": "rare; may cut real 40 mm days",
 "runs": [{"date": "2027-01-06", "kind": "old-winters", "run_id": 0, "rows": 0, "station_days": 0, "storms": 0,
           "diff": null, "range90": null, "beats_luck": null, "words": "lead"}],
 "ideas_tried_so_far": 0, "kill_rule": "...", "next": {"step": "...", "date": null, "who": "..."},
 "usable": {"preview_earliest": null, "headline_earliest": null, "why": "..."}, "test_plan_id": null, "closed": null}
```

- `status`: idea, running, lead, killed, in-proof, live, dropped. Nothing is deleted. `closed` holds date, reason and who.
- `kind`: old-winters, live-week, proof. `words`: lead, no sign, killed, not enough data.
- `diff` follows section 2's print rules. `live-week` entries before 2027-04-14 cover days 1 to 3 only.
- `test_plan_id` links to `claude/test-plans.json` once a trial is in the proof lane.

**`claude/ideas-ledger.json`** (ops is building it; I had no copy to compare, so these are the fields I need):

`id, date, week, author_code, author (filled after the screen), about (test, source or trial id), kind (better | use | new), change, evidence, data_in_hand, fools_us, expected_gain {value, basis}, effort (small | medium | large), lane (fast | proof | none), first_step, earliest_date, owner, model, steps_to_live [], resembles, screen {decision: accept | park | reject, reason, by, date}, marks {new, possible, evidence_ok, first_step_ok}, trial_id, status (open | parked | rejected | in-trial | in-use), outcome`

## 7. First batch: make it better, put it to use

"None" means I have no honest suggestion. Gains are unknown unless given. All are leads.

| Test | Make it better | Put it to use |
|---|---|---|
| Issued 3-day score | None: frozen, looks near | Agree now what its result means for the paid subscription |
| Forward midpoint | None: frozen | If it passes: a "models disagree" note first, the number second |
| Wet-snow A and B | None: frozen | Report its counts weekly, so a shortfall is seen in January |
| Northeast factors | More truth: COOP sites in Vermont and New York | None before the look |
| Ensemble-row odds | None: rules just frozen | A PASS takes the Beta label off |
| ewg-1, forward look | Cancel both looks when ewg-2 binds | None: it failed |
| ewg-2 | Ten training winters, 2023-24 included. The 2024 replay is dropped | Opt-in estimate above mid; the gauge fact line |
| NBM snow line, days 1-3 | Read it on time: due 2027-01-02 | Already on; the review keeps or reverts it |
| NBM snow line, days 0, 4-6 | Same | If it holds: the switch `forecast.snowLineFar` |
| Weekly refit | Resample whole storms | Its own gate, 2027-01-08 |
| Wind, past winters | More ridge stations (needs Brian's three answers) | A public source to replace paid wind |
| Wind, live season | Ask the free NWS feed for the ridge stations first | Same |
| ECMWF 9 km | Pull its runs back to 2025-10-01 | Trial 4 |
| Verify redesign | Include the trials table from the start | None yet |
| Tahoe map gate | Use the wider SNOTEL list | None before it is run |
| Tahoe new-snow gate | Import the Snow Lab file (PR #78) | Truth for the snow ratio in the Sierra |
| Cascades map gate | None | None |
| Warm-day rerun | Stays its own listed test until it has a result or Brian drops it. Trial 7 asks a related question and does not replace it | None before its result |
| Terrain downscale | Add stations that are already open, by a dated new version of its rules: the Wasatch gives only 10 to 12 deciding cases a season | Turn on saving of map values now |
| Powder Buoy | Not reviewed | Not reviewed |
| Blend against ensemble (done) | None | Done: the blend stays |
| 25 mm limit, first test (failed) | Trial 2: cut only when one model stands alone | None |
| Warm cap, days 4-6 (no verdict) | A new plan on this winter's days | None |
| NBM line, more ranges (done) | Northern Rockies was 2 rain days short; add a winter | **Done:** the Wasatch line has been live on days 1-3 since 2026-12-29 (main 017b9a36) |
| Sheet on warm days (done) | Trial 7. **Read its result with care: the Wasatch, run as a control, failed too** (2.9 times the depth gain on warm days, 1.8 on cold). So part of the over-call is the measuring stick, not our forecast | None |
| Neighbour amounts (failed) | Only stations within 5 km, after the pairing is fixed | None |
| Storm type (failed) | None: forecast labels carried almost no signal | None |
| **Event model (passed)** | A third winter: Jan-Apr 2024 | **Trial 1** |
| NBM as a member (failed at 10 mm) | Big days only | Trial 3 |
| Timing of day-1 runs (done) | None | Match run ages in every comparison |
| Canada interior (done) | It rests on two gauges; add pillows | None |

| Source | Used for now | Make it better | Put it to use |
|---|---|---|---|
| ECMWF 9 km | Nothing | Fetch its history | Trial 4 |
| GEM's three models | Nothing | None yet | Trial 8 |
| AI ensemble (AIFS) | Tests only | Only one past winter | Days 4-7 member, after 2027-04-14 |
| AIGEFS | Verify only | None | None until AIFS shows something |
| GEFS and ECMWF ensembles | Days 7-10, ranges, odds | None | Trial 6 |
| NBM | Snow line, maps | Save its percentile fields too | Trials 3 and 7 |
| HRRR | Tests, profiles | Compare runs of equal age | Trial 3 |
| HRDPS (Canada) | Inside GEM; some checks | No public history, so our own record is all there is | Canada's version of trial 3, next winter |
| Upper-air profiles | Nothing in the forecast | Too short a record until next winter | Snow ratio from temperature aloft, 2027-28 |
| ERA5 | Storm types | None | None |
| NWS point forecast | Read-out, checks | None | A second public benchmark, after the looks |
| NOHRSC, SNODAS | Second-tier truth | They use the same gauges | None for proof |

**This week's "put it into use":** the Wasatch snow line went live on 2026-12-29. Next: the trial 1 rerun, once its cut is built.

## 8. Brian's goal dates: what could honestly bring each one forward

The plan page now has two dates: ours, and Brian's goal. A goal changes how hard we work, never a pass rule. A frozen test with a fixed look date cannot be read earlier.

| Test | What would honestly help | What cannot move |
|---|---|---|
| Issued 3-day score | Nothing | 2027-02-02 and 04-14 |
| Forward midpoint | Nothing. More big-storm days are luck | 2027-04-14 |
| Wet-snow A and B | A: nothing, its boards are frozen. New boards could feed a second test | 2027-05-01, 2028-05-01 |
| Northeast factors | Nothing for the look. COOP sites could feed a second test | 2027-05-01, 2028-05-01 |
| Ensemble-row odds | Nothing left to speed up: a score run exists (52467726401). I have not read it | - |
| ewg-2, Stage A | Build steps side by side; pull training data before binding | The made-up-data tests |
| ewg-2, top and base | Bind in the first week of January; add low boards before binding | 12 and 20 storm weeks |
| Any-snow check, early 2024 | Build the pull-and-score job | More storms: that spring is what it is |
| NBM line, both reviews | Read them the day they are ready | 21 days **and** 12 warm storms |
| Weekly refit | Nothing | Its own gate, monthly |
| Wind, past winters | Brian's three answers; then the pull | 40 windy days |
| Wind, live season | Ask the free NWS feed for ridge stations now | A winter of windy days |
| ECMWF 9 km | Pull its runs back to 2025-10-01 now | One old winter is not proof |
| Tahoe and Cascades map gates | Save the maps' values now; rebuild old maps from NBM's archive | Their storm counts |
| Tahoe new-snow gate | Import the Snow Lab file (PR #78) | 30 cold board days in 10 storms |
| Warm-day rerun | Nothing beyond the winter itself. It stays its own test | About 52 more warm dates on the Coast |
| Terrain downscale | Add already-open stations, by a dated new version; save map values now | 30 deciding cases |
| Powder Buoy | Not reviewed | 3 live winters |
| Trial 1 | Build the cut now | The one run on early 2024 |
| Trials 2, 5 | One shared scorer: both the same week | Trial 2 live waits for wet-snow Test B |
| Trial 3 | Score live and old winters at equal calls and equal run age | About 3 storms a month |
| Trials 4, 6, 7 | Pull or reuse old winters first, live second | Same |
| Trial 8 | Nothing: GEM's parts have no past record here | About 30 storm dates |

**The one lever that works everywhere:** old winters nobody has read for that question. We have few left, so each is spent once and on purpose.

## Decisions for Brian

1. **Start the trial track** with trials 1, 2 and 3? Recommended: yes.
2. **Accept the print rules in section 2?** Trial reports show changes against live. The older refit report keeps showing our live water score. Recommended: yes.
3. **Fable for 4 weekly passes,** with the blind comparison, then decide? Recommended: yes.

Settled: winter 2023-24 trains ewg-2 and the 2024 replay is dropped, except the frozen any-snow check (Brian, 2026-12-29. An earlier line here called the opposite settled before he had answered; it was wrong); the Wasatch snow line is on (Brian, 2026-12-29).

## Sources
Error budget 2026-12-28 (storm rates); `claude/state-2026-11-29-event-model.md`; runs 46489374122, 45450719859, 45066700832; `claude/state-2026-11-22-past-winters.md`; the test list on branch ops/test-plans-on-main; `scripts/verify/build.py`; `.github/workflows/blend.yml`.
