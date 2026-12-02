# State 2026-12-02: tab bar pinned to the screen

## What changed
- `.tabs` (trips / snow finder / radar) is now `position: fixed; bottom: 0`, centred and capped at 402 like `.phone`. It was `position: sticky; bottom: 0`, which on the trips screens scrolled up with the content (Brian, iPhone home-screen app).
- `.phone` pads its bottom by `--tabs-h` (86px, the bar's measured height) so the last row clears the bar.
- Files: `src/styles.css` only.

## Checked
- 607 unit tests pass.
- Chromium at 402x874: bar bottom stays at 874 at scroll 0, 400 and the end, on trips, snow finder and radar (radar is 1986 tall).

## Not checked
- Real iOS WebKit / home-screen app: no WebKit here. The cause is inferred from the CSS, not reproduced. Brian to confirm on the phone (delete and re-add the home-screen icon if the old CSS is cached).
- A long trip detail with Shaping up (no trip seeded in the test).
- `npm run test:smoke` (Playwright browser not installed in this session).
- No switch added: this is a layout bug fix, not a feature.

## Next
- If it still moves on the phone, send a screen recording; next suspect is the `te-in` transform animation on `.tripdetail`.
