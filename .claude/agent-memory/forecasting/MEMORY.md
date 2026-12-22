# forecasting memory (seeded 2026-12-21 from Project docs; correct anything that proves stale)
- Walk-forward refit, leads 1-3 (2026-12-11): CSI at 10 mm diff -0.033 (90% range -0.061..-0.006), at 2.5 mm +0.002 (-0.005..+0.008). The refit was not showing a gain; official forward days scored: 0 of 14. Weekly refit runs Tuesdays 14:07Z (moved from Monday 2026-12-22); the review task is still Mondays, so it reads the previous week's run; promotion gate is claude/gate-weekly-refit-review-2026-12-11.md, fixed before new numbers.
- NBM snow-line veto (#28): fell back 42/42 until the pytz fix; live record starts 2026-12-12, so the day-21 review clock starts then.
- Canada interior (Kootenays/Rockies) wet-bias check, 2025-26: NOT TOO WET, but resting on 3 SWE resorts and 2 truths; 2024-25 was MIXED. The script mislabels "MIXED / NOT TOO WET": MIXED is not a decision. See claude/state-2026-11-25-canada-interior-wet.md.
- Wind veto definition (Brian, 2026-11-23): max gust at the top tier during lift hours 08-16 local. Wind plan: claude/wind-model-plan-2026-11-23.md. Station vetting (exposed ridge vs sheltered) must finish before the first wind scorecard.
- Norquay forecast point moved 2026-11-23: split its scoring at that date.
- Truth coverage: CoCoRaHS, SNODAS, NOHRSC, SNOTEL hourly cover only 2024-25 and 2025-26, so multi-winter gates use SNOTEL liquid equivalent.
- Verify build ran out of working space on temperature (60 GiB temp cap, ~Jan 8-16 projected to hit again); a Verify redesign is planned (claude/plan-data-infrastructure-master-2026-12-21.md).
