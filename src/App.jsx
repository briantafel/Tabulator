import { useState, useEffect, useMemo, useCallback } from "react";

import DaysWheel from "./components/DaysWheel.jsx";
import MonthGrid from "./components/MonthGrid.jsx";
import Table from "./components/Table.jsx";
import Chart from "./components/Chart.jsx";
import Radar from "./components/Radar.jsx";
import { reported } from "./lib/season.js";
import { withObserved, MAX_AGE_DAYS } from "./lib/observed.js";
import Detail from "./components/Detail.jsx";
import PlaceSheet from "./components/PlaceSheet.jsx";
import Trips from "./components/Trips.jsx";
import TripEdit from "./components/TripEdit.jsx";
import TripDetail from "./components/TripDetail.jsx";
import { RegionalFullscreen } from "./components/RegionalMap.jsx";
import { useRegionalMap } from "./lib/useRegionalMap.js";

import { loadForecast, dropPast, ageHours } from "./lib/forecast.js";
import { score } from "./lib/scoring.js";
/* Aliased: `load` is already this file's forecast loader, and an
   unaliased import silently resolved to that instead — the storage
   read never ran and Reload forecast was one typo from breaking. */
import { load as loadSaved, save as saveLocal } from "./lib/store.js";
import Terrain3D from "./components/Terrain3D.jsx";
import { FLAG_DEFAULTS, resolveFlags, nextOverride, canChoose } from "./lib/flags.js";
import { oursReadoutMatches } from "./lib/readout.js";
import { extendFeed, MAX_DAYS } from "./lib/projections.js";
import { applyTemps } from "./lib/temps.js";
import { applyOurs, applySnowfall, blendFresh } from "./lib/ours.js";
import { bySnow } from "./lib/rank.js";
import { applyWind, windCurrent } from "./lib/wind.js";
import { addResort, addPlace, removeResort, removePlace, toWatchlist, withDates, tripWindow, tripCountdown, sheetWindow } from "./lib/trips.js";
import { membersOf, titleOf, bestBetSkips } from "./lib/outlook.js";
import { HORIZON_DAYS } from "./lib/constants.js";
import { CAL_FRAME, CAL_PLUS } from "./components/tripIcons.js";
import { fromIso, monthName, shortDate, localToday, rangeLabel } from "./lib/dates.js";

/* ------------------------------------------------------------------ *
 * Tabulator
 * "I can take these days off — where should I go?" The comparison
 * across resorts, scoped to a date window, is the whole product.
 *
 * Data is a static forecast.json committed by a scheduled scrape of
 * Snow-Forecast. Indices here address days 0…5 of that file; there is
 * no past/forecast combined series any more, so no TODAY_IDX.
 * ------------------------------------------------------------------ */

/* Brian's own icons, exported from Figma. Filled paths on a 32x32 grid;
   the clipPath wrapper Figma emits clipped nothing and is dropped.
   `fill: currentColor` in CSS is what lets the active tab change colour. */
const ICON = {
  trips:
    "M26.0032 4.00048H22.0027V2.00024H20.0024V4.00048H12.0015V2.00024H10.0012V4.00048H6.00076C4.90063 4.00048 4.00052 4.90059 4.00052 6.00072V26.0031C4.00052 27.1033 4.90063 28.0034 6.00076 28.0034H26.0032C27.1033 28.0034 28.0034 27.1033 28.0034 26.0031V6.00072C28.0034 4.90059 27.1033 4.00048 26.0032 4.00048ZM26.0032 26.0031H6.00076V12.0014H26.0032V26.0031ZM26.0032 10.0012H6.00076V6.00072H10.0012V8.00096H12.0015V6.00072H20.0024V8.00096H22.0027V6.00072H26.0032V10.0012Z",
  /* "snow finder" (Brian, Figma 4278:489 "Group 34", 2026-12-02): a snowflake on a 28 grid, drawn
     21x21 at 3.5,3.5 — see ICON_BOX. Replaces the mountain outline; the route id stays "mountains". */
  mountains:
    "M15.238 7L21 7L21 5.25L16.988 5.25L21 1.238L19.763 0L15.75 4.014L15.75 0L14 0L14 5.764L12.763 7L11.375 7L11.375 3.5L9.625 3.5L9.625 7L8.237 7L7 5.764L7 0L5.25 0L5.25 4.014L1.237 0L0 1.238L4.012 5.25L0 5.25L0 7L5.762 7L7 8.238L7 9.625L3.5 9.625L3.5 11.375L7 11.375L7 12.764L5.763 14L0 14L0 15.75L4.013 15.75L0 19.763L1.237 21L5.25 16.988L5.25 21L7 21L7 15.238L8.238 14L9.625 14L9.625 17.5L11.375 17.5L11.375 14L12.762 14L14 15.238L14 21L15.75 21L15.75 16.988L19.762 21L21 19.763L16.987 15.75L21 15.75L21 14L15.237 14L14 12.764L14 11.375L17.5 11.375L17.5 9.625L14 9.625L14 8.238L15.238 7ZM12.25 12.25L8.75 12.25L8.75 8.75L12.25 8.75L12.25 12.25Z",
  /* On Mountain uses Brian's original mountain outline (the icon the snowflake replaced on 2026-12-02), from git history. */
  onmountain: "M27.6376 26.003L17.791 5.10604C17.6239 4.77205 17.3667 4.49148 17.0485 4.29611C16.7303 4.10073 16.3637 3.99834 15.9903 4.00052C15.6168 4.00271 15.2515 4.10938 14.9356 4.30847C14.6196 4.50756 14.3657 4.79112 14.2026 5.12704L4.36626 26.003H2.00027V28.0033H30.0036V26.003H27.6376ZM15.992 5.97964L20.9498 16.5019L19.0023 17.8L16.002 15.7997L13.0016 17.8L11.0463 16.4965L15.992 5.97964ZM10.1859 18.3268L13.0016 20.2044L16.002 18.2042L19.0023 20.2044L21.8117 18.3312L25.4264 26.003H6.57602L10.1859 18.3268Z",
  radar:
    "M30.0036 3.41451L28.5893 2.00024L15.2948 15.2948C15.1127 15.4835 15.0119 15.7361 15.0141 15.9983C15.0164 16.2606 15.1216 16.5114 15.307 16.6968C15.4925 16.8823 15.7433 16.9874 16.0055 16.9897C16.2678 16.992 16.5204 16.8912 16.709 16.709L20.8895 12.5293C21.6669 13.6258 22.0534 14.9516 21.9869 16.294C21.9205 17.6365 21.4049 18.9177 20.523 19.932C19.6411 20.9463 18.444 21.6348 17.1238 21.8872C15.8036 22.1396 14.4369 21.9411 13.2431 21.3235C12.0492 20.706 11.0975 19.7053 10.5406 18.482C9.98367 17.2588 9.8539 15.8838 10.1721 14.578C10.4903 13.2721 11.238 12.111 12.2952 11.281C13.3524 10.451 14.6578 10.0003 16.0019 10.0012V8.00096C14.1909 7.99848 12.4324 8.60968 11.0132 9.73487C9.59411 10.8601 8.59807 12.4329 8.18754 14.1968C7.77701 15.9607 7.97623 17.8117 8.75269 19.4479C9.52916 21.0841 10.8371 22.4089 12.4631 23.2064C14.0892 24.0038 15.9374 24.2268 17.7065 23.8391C19.4756 23.4513 21.0611 22.4755 22.2044 21.071C23.3478 19.6665 23.9816 17.916 24.0024 16.105C24.0232 14.2941 23.4299 12.5295 22.3191 11.099L25.1661 8.252C27.0074 10.4134 28.0139 13.1626 28.0034 16.0019C28.0034 18.3756 27.2995 20.6959 25.9808 22.6696C24.662 24.6432 22.7877 26.1814 20.5947 27.0898C18.4017 27.9982 15.9886 28.2358 13.6606 27.7728C11.3325 27.3097 9.19406 26.1667 7.51563 24.4882C5.8372 22.8098 4.69417 20.6713 4.23109 18.3433C3.76802 16.0152 4.00568 13.6021 4.91405 11.4092C5.82241 9.2162 7.36066 7.34183 9.33429 6.02309C11.3079 4.70436 13.6283 4.00048 16.0019 4.00048V2.00024C13.2327 2.00024 10.5256 2.82143 8.22301 4.35995C5.92045 5.89848 4.12582 8.08524 3.06606 10.6437C2.00631 13.2022 1.72903 16.0175 2.26929 18.7335C2.80955 21.4496 4.14308 23.9444 6.10125 25.9026C8.05942 27.8608 10.5543 29.1943 13.2703 29.7346C15.9864 30.2748 18.8017 29.9975 21.3601 28.9378C23.9186 27.878 26.1054 26.0834 27.6439 23.7808C29.1824 21.4783 30.0036 18.7712 30.0036 16.0019C30.0147 12.6325 28.7979 9.37447 26.5808 6.83722L30.0036 3.41451Z",
};
const TABS = ["trips", "mountains", "radar"];
/* On Mountain (2026-12-18): added after radar while terrain.onMountain is on. While testing it shows for everyone who has
   the switch on; the plan (claude/plan-on-mountain-tab-2026-12-18.md) makes it appear only near a resort, by GPS. */
const TAB_ONMTN = "onmountain";
/* What each tab says. The ids above are routes and stay as they are; only the words on screen change.
   Brian, 2026-12-02 (Figma 4281:825): "mountains" reads "snow finder". */
const TAB_LABEL = { trips: "trips", mountains: "snow finder", radar: "radar", onmountain: "on mountain" };
/* The viewBox each icon is drawn on, and where its path sits in it. trips and radar are Brian's 32-grid exports;
   snow finder is Figma's 28x28 group with the 21x21 glyph at 3.5,3.5. Both render at 28 px (.tg svg). */
const ICON_BOX = { mountains: { viewBox: "0 0 28 28", at: "translate(3.5 3.5)" } };

/* The calendar pages one month back and six forward. Forward used to stop
   at one, which was all a forecast-bound calendar could use. Brian,
   2026-11-17: far dates now save a trip or watchlist that fills in as the
   forecast reaches it, so the calendar reaches through the season. */
const MONTH_MIN = -1;
const MONTH_MAX = 6;

export default function Tabulator() {
  const [feedRaw, setFeed] = useState(null);
  const [err, setErr] = useState(null);

  const [metric, setMetric] = useState(() => loadSaved("metric", false));
  /* Where the resort sheet's daily weather row comes from: "nws" (the
     National Weather Service, US only) or "sf" (Snow-Forecast, every resort). */
  const [wxSource, setWxSource] = useState(() => loadSaved("wxSource", "nws"));
  /* This device's projections override: true / false, or null to follow the
     site-wide switch in public/flags.json. See lib/flags.js. */
  const [projOverride, setProjOverride] = useState(() => loadSaved("projections", null));
  /* Same for our temperature model (lib/temps.js). */
  const [tempsOverride, setTempsOverride] = useState(() => loadSaved("temps", null));
  /* And for Shaping up (lib/season.js). */
  const [seasonOverride, setSeasonOverride] = useState(() => loadSaved("season", null));
  const [snowOverride] = useState(() => loadSaved("snowfall", null));
  /* And for the sky words that follow our snowfall (weather.skyOurs, 2026-12-22). */
  const [skyOverride, setSkyOverride] = useState(() => loadSaved("skyOurs", null));
  /* And for the ensemble warning (forecast.ensembleWarning, 2026-12-23). */
  const [ensOverride, setEnsOverride] = useState(() => loadSaved("ensembleWarning", null));
  /* And for older resort reports in Shaping up (season.staleReports, 2026-12-21). */
  const [staleOverride, setStaleOverride] = useState(() => loadSaved("staleReports", null));
  /* And for observed depth and "-3 days" (season.observedDepth, 2026-12-22). */
  const [observedOverride, setObservedOverride] = useState(() => loadSaved("observedDepth", null));
  /* And for the regional snowfall map (radar.regionalMap, 2026-12-02). */
  const [regionalOverride, setRegionalOverride] = useState(() => loadSaved("regionalMap", null));
  /* And for the pending-range preview of that map (radar.regionalPreview, 2026-12-21). */
  const [rPreviewOverride, setRPreviewOverride] = useState(() => loadSaved("regionalPreview", null));
  /* And for summit wind (forecast.summitWind, 2026-12-22). */
  const [summitOverride, setSummitOverride] = useState(() => loadSaved("summitWind", null));
  /* And for the 3D terrain view (terrain.onMountain, 2026-12-18). */
  const [view3dOverride, setView3dOverride] = useState(() => loadSaved("onMountain", null));
  /* And for the all-mountain still (radar.regionalWideStill, 2026-12-23). */
  const [wideOverride, setWideOverride] = useState(() => loadSaved("regionalWideStill", null));
  /* The regional map's fullscreen player: { scene } while open. */
  const [regionalOpen, setRegionalOpen] = useState(null);
  const [settings, setSettings] = useState(false);

  const [tab, setTab] = useState("mountains");
  const [mode, setMode] = useState("days"); // days | calendar
  /* Which month the calendar is showing, relative to the one the forecast
     starts in. The three dots offered exactly three, so the arrows do too and
     ghost themselves at the ends — no capability lost, none invented. */
  const [mOff, setMOff] = useState(0);
  const [days, setDays] = useState(4);
  /* The calendar's range, as dates rather than indexes into the forecast —
     a range past the forecast has no index. Null until picked: the first
     four forecast days. */
  const [ca, setCa] = useState(null);
  const [cb, setCb] = useState(null);

  const [shown, setShown] = useState(false);
  const [page, setPage] = useState(0); // 0 table, 1 chart
  const [open, setOpen] = useState(null);
  /* A range or state opened from the radar paragraph: { title, rows }. */
  const [place, setPlace] = useState(null);
  const [trips, setTrips] = useState(() => loadSaved("trips", []));
  /* { id } while the edit screen is up; the extra `leaving` flag drives the
     slide back out, because the screen has to finish moving before it goes. */
  const [editing, setEditing] = useState(null);
  /* { id } while a single trip is open. Same leaving-flag trick as the editor
     so the screen finishes sliding out before it unmounts. */
  const [viewing, setViewing] = useState(null);
  const [favs, setFavs] = useState(() => loadSaved("favs", []));

  const load = useCallback(async () => {
    setErr(null);
    setFeed(null);
    try {
      setFeed(await loadForecast());
    } catch (e) {
      setErr(e.message || "unknown");
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  /* Same read as `load`, but the screen keeps what it shows: the regional map asks for it when its grids and the sheet disagree. */
  const refreshQuietly = useCallback(async () => {
    try { setFeed(await loadForecast()); } catch { /* the sheet on screen stays; the map says why it is out */ }
  }, []);

  /* Every switch, resolved in one place (lib/flags.js resolveFlags): the site-wide mode from flags.json, this
     phone's Settings choice for the switches that have a row, and each switch's parent. Data gates stay here,
     next to the data. */
  const modes = feedRaw?.flags ?? FLAG_DEFAULTS;
  const flags = resolveFlags(modes, {
    "forecast.projections": projOverride,
    "forecast.temps": tempsOverride,
    "season.shapingUp": seasonOverride,
    "season.staleReports": staleOverride,
    "season.observedDepth": observedOverride,
    "forecast.snowfall": snowOverride,
    "weather.skyOurs": skyOverride,
    "forecast.ensembleWarning": ensOverride,
    "radar.regionalMap": regionalOverride,
    "radar.regionalPreview": rPreviewOverride,
    "radar.regionalWideStill": wideOverride,
    "terrain.onMountain": view3dOverride,
    "forecast.summitWind": summitOverride,
  });
  const projMode = modes["forecast.projections"];
  const projections = flags["forecast.projections"];
  const chooseProjections = (on) => setProjOverride(nextOverride(on, projMode));
  /* With projections on, days 7–10 are appended to every resort (flagged, and
     never scored — see lib/scoring.js). Off: the feed exactly as loaded. */
  /* Settings → Weather is hidden unless flags.json shows it; hidden, every
     phone uses the government sky, whatever it chose before. */
  const wxMode = modes.weatherSource;
  const wxEffective = flags.weatherSource ? wxSource : "nws";
  const tempsMode = modes["forecast.temps"];
  const tempsOn = flags["forecast.temps"] && !!feedRaw?.temps;
  const chooseTemps = (on) => setTempsOverride(nextOverride(on, tempsMode));
  const seasonMode = modes["season.shapingUp"];
  const seasonOn = flags["season.shapingUp"] && !!feedRaw?.season;
  const chooseSeason = (on) => setSeasonOverride(nextOverride(on, seasonMode));
  const staleMode = modes["season.staleReports"];
  const staleOn = flags["season.staleReports"] && seasonOn;
  const chooseStale = (on) => setStaleOverride(nextOverride(on, staleMode));
  /* Observed depth and "-3 days" (lib/observed.js). Put on the feed before anything derives from it, so every screen sees it. */
  const observedMode = modes["season.observedDepth"];
  const observedOn = flags["season.observedDepth"];
  const chooseObserved = (on) => setObservedOverride(nextOverride(on, observedMode));
  const today = localToday();
  const source = useMemo(() => (observedOn ? withObserved(feedRaw, today) : feedRaw), [observedOn, feedRaw, today]);
  const observedMissing = observedOn && !!source && !source.resorts.some((r) => r.observed.source);
  /* Snowfall: our number or Snow-Forecast's on the six forecast days
     (lib/ours.js applySnowfall). Needs the blend file loaded. */
  const snowMode = modes["forecast.snowfall"];
  /* Calibrated bands (Brian, 2026-11-18: "Let's try it. Make sure we can
     revert."): no Settings row; flags.json `forecast.bands: "off"` reverts everyone.
     Only read inside our snowfall, which is its parent. */
  const bandsOn = flags["forecast.bands"];
  /* Radar headline names the resort behind "up to N" (2026-11-19) and, since 2026-12-18, runs from regional to
     local: ranges, best bet, then the state or resort with its own amount. No Settings row;
     flags.json `radar.peakResort: "off"` restores the original sentence for everyone. */
  const peakOn = flags["radar.peakResort"];
  /* Snow by terrain on the resort sheet (Brian, 2026-11-19: "roll this out for Alta only").
     No Settings row; flags.json `terrain.map: "off"` removes it for everyone, and with it zoom, vectors and live. */
  const terrainOn = flags["terrain.map"];
  /* Full screen + pan/zoom on that map (2026-11-19). `terrain.zoom: "off"` removes the button. */
  const terrainZoomOn = flags["terrain.zoom"];
  /* Snow by terrain labels drawn as vectors (2026-11-20). `terrain.vectors: "off"` restores the baked-in labels. */
  const terrainVectorsOn = flags["terrain.vectors"];
  /* The map drawn by the app for the sheet's days (2026-11-22). Needs vectors. `terrain.live: "off"` restores the pictures. */
  const terrainLiveOn = flags["terrain.live"];
  /* Long-range odds on the resort sheet (2026-11-22). `forecast.longRange: "off"` removes them for everyone. */
  const longRangeData = flags["forecast.longRange"] ? feedRaw?.longrange ?? null : null;
  const snowOn = flags["forecast.snowfall"] && !!feedRaw?.blend;
  /* The regional snowfall map (2026-12-02, Figma 4281:705 / 4261:515). Off: the read-out exactly as before. It draws only our
     blend's numbers, so it also needs our snowfall on. */
  const regionalMode = modes["radar.regionalMap"];
  const regionalOn = flags["radar.regionalMap"] && snowOn;
  const view3dMode = modes["terrain.onMountain"];
  const chooseView3d = (on) => setView3dOverride(nextOverride(on, view3dMode));
  const chooseRegional = (on) => setRegionalOverride(nextOverride(on, regionalMode));
  /* Preview all range maps (radar.regionalPreview): on this phone only, ranges whose snow-level check is pending get their map too,
     with every other rule and a "Preview, not scored" caption. Off (the default): the map exactly as before. */
  const rPreviewMode = modes["radar.regionalPreview"];
  const rPreviewOn = flags["radar.regionalPreview"];
  const chooseRPreview = (on) => setRPreviewOverride(nextOverride(on, rPreviewMode));
  const snowStale = snowOn && !blendFresh(feedRaw.blend);
  /* Summit, lift-hours wind (lib/wind.js). Applied last to both feeds, file or no file. */
  const summitMode = modes["forecast.summitWind"];
  const summitOn = flags["forecast.summitWind"];
  const chooseSummit = (on) => setSummitOverride(nextOverride(on, summitMode));
  const summitStale = summitOn && !!feedRaw && !windCurrent(feedRaw.wind);
  const skyMode = modes["weather.skyOurs"];
  const skyOn = flags["weather.skyOurs"] && snowOn;
  const chooseSky = (on) => setSkyOverride(nextOverride(on, skyMode));
  /* Marks a day where our snow is above every ensemble run (lib/ensemble.js). Only about our snowfall. */
  const ensMode = modes["forecast.ensembleWarning"];
  const ensOn = flags["forecast.ensembleWarning"] && snowOn;
  const chooseEns = (on) => setEnsOverride(nextOverride(on, ensMode));
  /* Flipping Snowfall reloads the page (Brian, 2026-11-18), so everything on
     screen, the written read-out included, comes from one set of numbers. */
  const chooseSnow = (on) => {
    const next = nextOverride(on, snowMode);
    if (next === snowOverride) return;
    saveLocal("snowfall", next);
    window.location.reload();
  };
  /* Days 7–10 snow from our fitted ratio — ACTIVE, no Settings choice (Brian,
     2026-11-15: "We decided not to put things behind a switch. Instead it's
     just active."). Used whenever the projections file was built with a ratio;
     otherwise Open-Meteo's 7:1. There is no switch of its own (retired in
     step 3 of the switches plan, 2026-11-23): it follows projections, and the
     stop is leaving the ratio out of projections.json. */
  const slrOn = projections && !!feedRaw?.projections?.slr;
  /* Our temperatures go in AFTER the projected days are appended, so days
     1–10 all carry the same temperature. Off: untouched. */
  /* Snow-Forecast's six days with our temperatures: what the radar ranks on. */
  const base = useMemo(() => {
    const b = tempsOn ? applyTemps(source, feedRaw.temps) : source;
    /* Past days go BEFORE applySnowfall: it keeps a resort on Snow-Forecast
       unless ours covers every one of its days, and a file that still begins
       yesterday has a day the blend never carries (2026-11-22: all 57 resorts
       ranked on Snow-Forecast's snow). */
    const s = dropPast(snowOn ? applySnowfall(dropPast(b), feedRaw.blend, Date.now(), { bands: bandsOn }) : b);
    return summitOn ? applyWind(s, feedRaw?.wind) : s;
  }, [tempsOn, snowOn, bandsOn, summitOn, feedRaw, source]);
  /* What the radar's "best bet" must not name: only with summit wind on. */
  const betSkip = useMemo(() => (summitOn && base?.resorts ? bestBetSkips(base.resorts, base.history) : null), [summitOn, base]);
  const wideMode = modes["radar.regionalWideStill"];
  const wideOn = flags["radar.regionalWideStill"];
  const chooseWide = (on) => setWideOverride(nextOverride(on, wideMode));
  /* The regional map checks every chip against these sheets (the radar's own resorts: past days dropped, our snowfall). */
  const regionalSheets = useMemo(() => (base?.resorts ? Object.fromEntries(base.resorts.map((r) => [r.id, r])) : null), [base]);
  const regional = useRegionalMap({ enabled: regionalOn && !!regionalSheets, sheets: regionalSheets, refreshSheets: refreshQuietly, preview: rPreviewOn, wide: wideOn });
  const feed = useMemo(() => {
    /* Past days go BEFORE the projections are appended: extendFeed budgets
       MAX_DAYS from the days it is given, so a file that still began
       yesterday spent a slot on it and every sheet ended a day short (9 days,
       5 of them forecast, instead of 10 — Brian, 2026-11-21, Palisades from
       Radar search). */
    const f = projections && source ? extendFeed(dropPast(source), Date.now(), { slr: slrOn }) : source;
    const g = tempsOn ? applyTemps(f, feedRaw.temps) : f;
    const s = dropPast(snowOn ? applySnowfall(dropPast(g), feedRaw.blend, Date.now(), { bands: bandsOn }) : applyOurs(g, feedRaw?.blend));
    return summitOn ? applyWind(s, feedRaw?.wind) : s;
  }, [projections, tempsOn, slrOn, snowOn, bandsOn, summitOn, feedRaw, source]);
  const dates = feed?.dates ?? [];
  const sfDates = feed?.sfDates ?? dates;
  /* Switching projections off with a 7–10 day window picked: back to six,
     the most the forecast-only app offers. */
  useEffect(() => {
    if (!projections && days > HORIZON_DAYS) setDays(HORIZON_DAYS);
  }, [projections, days]);
  /* The month on screen, which is what the question line names. */
  const calAnchor = dates.length ? fromIso(dates[0]) : new Date();
  const shownMonth = new Date(calAnchor.getFullYear(), calAnchor.getMonth() + mOff, 1);

  // Days mode runs from the first forecast day; calendar mode sets the window
  // explicitly. Both clamp to the horizon.
  const last = Math.max(0, dates.length - 1);
  const cs = ca ?? dates[0];
  const ce = cb ?? dates[Math.min(3, last)];
  /* How much of the calendar range the forecast covers: all of it, the first
     part of it (`partial`), or none (`beyond`). Same rules as a trip. */
  const calWin = mode === "calendar" && cs ? tripWindow({ start: cs, end: ce }, dates) : null;
  const calFar = !!calWin && (calWin.beyond || calWin.partial);
  const [wa, wb] =
    mode === "days" ? [0, Math.min(days - 1, last)]
      : calWin && !calWin.beyond ? [calWin.ta, calWin.tb] : [0, 0];

  /* The things worth remembering. Written on change rather than on
     unload: iOS kills a backgrounded home-screen app without firing
     beforeunload, so anything saved at exit is not saved at all. */
  useEffect(() => { saveLocal("trips", trips); }, [trips]);
  useEffect(() => { saveLocal("favs", favs); }, [favs]);
  useEffect(() => { saveLocal("metric", metric); }, [metric]);
  useEffect(() => { saveLocal("wxSource", wxSource); }, [wxSource]);
  useEffect(() => { saveLocal("projections", projOverride); }, [projOverride]);
  useEffect(() => { saveLocal("temps", tempsOverride); }, [tempsOverride]);
  useEffect(() => { saveLocal("season", seasonOverride); }, [seasonOverride]);
  useEffect(() => { saveLocal("staleReports", staleOverride); }, [staleOverride]);
  useEffect(() => { saveLocal("observedDepth", observedOverride); }, [observedOverride]);
  useEffect(() => { saveLocal("snowfall", snowOverride); }, [snowOverride]);
  useEffect(() => { saveLocal("skyOurs", skyOverride); }, [skyOverride]);
  useEffect(() => { saveLocal("ensembleWarning", ensOverride); }, [ensOverride]);
  useEffect(() => { saveLocal("regionalMap", regionalOverride); }, [regionalOverride]);
  useEffect(() => { saveLocal("regionalPreview", rPreviewOverride); }, [rPreviewOverride]);
  useEffect(() => { saveLocal("regionalWideStill", wideOverride); }, [wideOverride]);
  useEffect(() => { saveLocal("onMountain", view3dOverride); }, [view3dOverride]);
  useEffect(() => { saveLocal("summitWind", summitOverride); }, [summitOverride]);
  /* The browser's own chrome follows the grey panel while it is open. */
  useEffect(() => {
    const m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute("content", settings ? "#ECECEC" : "#ffffff");
  }, [settings]);

  const data = useMemo(
    () =>
      feed
        ? feed.resorts
            .map((r) => score(r, wa, wb, feed.history))
            .sort(bySnow)
        : null,
    [feed, wa, wb]
  );

  /* First tap sets the start; the next one closes the range unless it lands
     before the start, in which case it starts again. */
  const pick = (d) => {
    if (cs === ce && d > cs) { setCa(cs); setCb(d); return; }
    setCa(d);
    setCb(d);
  };

  /* What the pill says and what a saved trip is labelled: the range picked,
     which in calendar mode may run past the forecast. */
  const [rs, re] = mode === "calendar" ? [cs, ce] : [dates[wa], dates[wb]];
  const label = rs ? rangeLabel(rs, re) : "";

  /* A trip is a NAMED container with its own date range and a list of resorts
     in it — "VSC trip 2027 · Jan 21–Jan 24", per the Add-to-trip design. It is
     not a bare saved window any more, which is what it was before.
     { id, name, label, resorts: [{ name, total }] } */
  const newTrip = (resort, named, place, win) =>
    setTrips((t) => {
      /* Brian names his own trips — the design shows "VSC trip 2027". Nothing
         in it says how he types that, so new trips get a neutral placeholder
         and renaming still needs a UI. Deriving the name from the window
         would just repeat the date line printed underneath it. */
      const n = t.length + 1;
      /* The window the trip was saved FROM, not just a label rendering it.
         Without these the trip page had nothing of its own to score against
         and fell back to whatever the mountains screen was showing, so a
         four-day trip reported six days of snow. The label is a rendering of
         the range; these are the range. */
      /* A trip made from a sheet keeps the dates THAT sheet showed (`win`),
         not the Mountains screen's window — the radar and search sheets read
         today to the end of the forecast, so Targhee's 22" over Nov 21–26
         became 15" on a four-day trip. The Trips screen's New trip has no
         sheet, so it still takes the Mountains window. */
      const [ts, te] = win ? [win.start, win.end] : [rs, re];
      return [...t, { id: `trip-${n}`, name: named || `Trip ${n}`,
                      label: ts ? rangeLabel(ts, te) : label,
                      start: ts, end: te,
                      // One resort from its sheet, or a whole place from the radar.
                      resorts: place ? addPlace([], resort, place)
                        : resort ? addResort([], resort) : [] }];
    });

  /* Saving a range past the forecast from the mountains screen as a trip
     that keeps the dates and fills in as the forecast reaches them (Brian,
     2026-11-17). It opens on the Trips screen, where resorts and places get
     added. The id
     is made here, not from the list length, so the screen can open it. */
  const saveFar = () => {
    const id = `trip-${Date.now().toString(36)}`;
    setTrips((t) => {
      const base = { id, name: `Trip ${t.length + 1}`, resorts: [] };
      return [...t, withDates(base, cs, ce, rangeLabel(cs, ce))];
    });
    setTab("trips");
    setEditing(null);
    setViewing({ id });
  };

  const removeTrip = (id) => setTrips((t) => t.filter((x) => x.id !== id));

  /* Editing writes back the dates the calendar chose, and relabels the row
     from them — the label is a rendering of the range, not a separate fact. */
  const setTripDates = (id, { start, end, watch }) =>
    setTrips((t) => t.map((x) => (x.id !== id ? x
      /* A watchlist has no dates of its own — it follows the forecast. */
      : watch ? toWatchlist(x)
        : withDates(x, start, end,
          start === end ? shortDate(start) : `${shortDate(start)}–${shortDate(end)}`))));

  const renameTrip = (id, name) =>
    setTrips((t) => t.map((x) => (x.id === id ? { ...x, name } : x)));

  /* One resort from its sheet, or a whole place from the radar. lib/trips.js
     keeps track of which way each resort came in, so taking a place back out
     leaves the resorts that were added on their own. */
  const addToTrip = (id, resort, place) =>
    setTrips((t) => t.map((x) => (x.id !== id ? x
      : { ...x, resorts: place ? addPlace(x.resorts, resort, place) : addResort(x.resorts, resort) })));

  /* The mirror of addToTrip. Removing the last resort leaves an empty trip
     rather than deleting it — a trip is a named container with its own dates,
     and dropping it because its last resort went would throw away the part
     the user actually typed. */
  const removeFromTrip = (id, name, place) =>
    setTrips((all) => all.map((x) => (x.id !== id ? x
      : { ...x, resorts: place ? removePlace(x.resorts, place) : removeResort(x.resorts, name) })));

  /* The star favourites a resort; the calendar-plus saves the window. Two
     different actions, which is why the sheet carries both icons.
     Favourites drive the Trips screen's top table, and the Edit link there
     opens a picker that calls this same toggle. */
  const toggleFav = (name) =>
    setFavs((f) => (f.includes(name) ? f.filter((x) => x !== name) : [...f, name]));

  /* A tap in the radar paragraph. Scored over the same days the paragraph
     read — today to the end of the forecast — so the card's numbers are the
     paragraph's numbers. */
  /* Today to the end of the forecast — the window the radar reads. Both
     ways into a sheet from the radar use it: the paragraph's places and the
     resort search. Brian, 2026-10-31: a sheet opened from search "should
     cover the full forecast", not whatever the mountains screen is set to. */
  const scoreFull = (r) => {
    const today = new Date();
    const t = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const from = Math.max(0, dates.findIndex((d) => d >= t));
    return score(r, from, dates.length - 1, feed.history);
  };

  const openPlace = (link) => {
    if (!feed) return;
    const ids = new Set(membersOf(link));
    const rows = feed.resorts
      .filter((r) => ids.has(r.id))
      .map(scoreFull)
      .sort(bySnow);
    if (!rows.length) return;
    if (link.kind === "resort") setOpen(rows[0]);
    else setPlace({ title: titleOf(link), key: link.key, rows });
  };

  const onMtn = tab === TAB_ONMTN && flags["terrain.onMountain"];
  const [onMtnSeen, setOnMtnSeen] = useState(false);
  useEffect(() => { if (onMtn) setOnMtnSeen(true); }, [onMtn]);
  return (
    <div className="app">
      <div className="phone">
        <header className={`bar${settings ? " open" : ""}${onMtn && !settings ? " clear" : ""}`}>
          {/* Brian's settings export (Figma 2142:674): open, the header names
              the panel it heads and turns the same grey. */}
          <span className="mark">{settings ? "Settings" : onMtn ? "Best snow" : "Tabulator"}</span>
          <button className="gear" onClick={() => setSettings((s) => !s)} aria-label={settings ? "Close settings" : "Settings"}>
            {/* Open: an X in the gear's place (Brian's "Settings menu" export,
                2026-11-18): 16×16, centred where the gear is, black. */}
            <svg viewBox="0 0 32 32" aria-hidden="true">
              {settings ? (
                <path d="M17.414 16L24 9.4141L22.586 8L16 14.5859L9.414 8L8 9.4141L14.586 16L8 22.5859L9.414 24L16 17.4141L22.586 24L24 22.5859L17.414 16Z" />
              ) : (
                <>
              <path d="M27.0033 16.7619C27.0033 16.5119 27.0033 16.2619 27.0033 16.0018C27.0033 15.7418 27.0033 15.4918 27.0033 15.2317L28.9235 13.5515C29.2775 13.2396 29.5097 12.8125 29.5793 12.3458C29.6488 11.8791 29.5512 11.4029 29.3035 11.0012L26.9433 7.00076C26.7679 6.69698 26.5157 6.44467 26.212 6.26913C25.9083 6.09359 25.5638 6.001 25.213 6.00064C24.9957 5.99897 24.7795 6.03275 24.573 6.10065L22.1427 6.92075C21.7231 6.64192 21.2854 6.39134 20.8325 6.17066L20.3225 3.65036C20.231 3.18991 19.9805 2.77629 19.6148 2.48192C19.2492 2.18754 18.7916 2.03117 18.3222 2.04016H13.6417C13.1723 2.03117 12.7147 2.18754 12.3491 2.48192C11.9834 2.77629 11.7329 3.18991 11.6414 3.65036L11.1314 6.17066C10.6752 6.39128 10.2342 6.64186 9.8112 6.92075L7.43092 6.06064C7.22219 6.00626 7.00604 5.986 6.79084 6.00064C6.44007 6.001 6.09557 6.09359 5.79188 6.26913C5.4882 6.44467 5.23602 6.69698 5.06063 7.00076L2.70035 11.0012C2.46691 11.4023 2.38016 11.872 2.45497 12.33C2.52977 12.7879 2.76148 13.2056 3.1104 13.5115L5.00062 15.2417C5.00062 15.4918 5.00062 15.7418 5.00062 16.0018C5.00062 16.2619 5.00062 16.5119 5.00062 16.7719L3.1104 18.4521C2.75162 18.7602 2.51358 19.1853 2.43852 19.6522C2.36345 20.1191 2.45621 20.5975 2.70035 21.0024L5.06063 25.0029C5.23602 25.3067 5.4882 25.559 5.79188 25.7345C6.09557 25.9101 6.44007 26.0027 6.79084 26.003C7.00822 26.0047 7.22441 25.9709 7.43092 25.903L9.86121 25.0829C10.2808 25.3618 10.7185 25.6123 11.1714 25.833L11.6814 28.3533C11.7729 28.8138 12.0234 29.2274 12.3891 29.5218C12.7547 29.8161 13.2123 29.9725 13.6817 29.9635H18.4022C18.8716 29.9725 19.3292 29.8161 19.6948 29.5218C20.0605 29.2274 20.311 28.8138 20.4025 28.3533L20.9125 25.833C21.3687 25.6124 21.8097 25.3618 22.2327 25.0829L24.653 25.903C24.8595 25.9709 25.0757 26.0047 25.2931 26.003C25.6438 26.0027 25.9883 25.9101 26.292 25.7345C26.5957 25.559 26.8479 25.3067 27.0233 25.0029L29.3035 21.0024C29.537 20.6014 29.6237 20.1317 29.5489 19.6737C29.4741 19.2158 29.2424 18.798 28.8935 18.4921L27.0033 16.7619ZM25.213 24.0028L21.7826 22.8427C20.9796 23.5228 20.0618 24.0545 19.0723 24.4128L18.3622 28.0033H13.6417L12.9316 24.4529C11.9499 24.0844 11.0371 23.5536 10.2313 22.8827L6.79084 24.0028L4.43056 20.0023L7.15088 17.602C6.96596 16.5668 6.96596 15.5069 7.15088 14.4717L4.43056 12.0014L6.79084 8.00088L10.2213 9.16102C11.0243 8.48083 11.9421 7.94913 12.9316 7.59083L13.6417 4.0004H18.3622L19.0723 7.55082C20.054 7.91929 20.9668 8.45007 21.7726 9.12101L25.213 8.00088L27.5733 12.0014L24.853 14.4016C25.0379 15.4369 25.0379 16.4968 24.853 17.532L27.5733 20.0023L25.213 24.0028Z" />
              <path d="M16.0019 22.0027C14.8151 22.0027 13.6549 21.6507 12.6681 20.9914C11.6813 20.332 10.9122 19.3948 10.458 18.2983C10.0038 17.2018 9.88497 15.9953 10.1165 14.8313C10.348 13.6672 10.9196 12.598 11.7588 11.7588C12.598 10.9196 13.6672 10.3481 14.8312 10.1165C15.9953 9.88499 17.2018 10.0038 18.2983 10.458C19.3948 10.9122 20.332 11.6813 20.9913 12.6681C21.6507 13.6549 22.0026 14.8151 22.0026 16.0019C22.0107 16.7922 21.8609 17.5761 21.5622 18.3078C21.2635 19.0394 20.8218 19.7042 20.263 20.263C19.7041 20.8218 19.0394 21.2635 18.3078 21.5622C17.5761 21.861 16.7922 22.0107 16.0019 22.0027ZM16.0019 12.0015C15.4732 11.9891 14.9475 12.0842 14.4566 12.2809C13.9656 12.4776 13.5197 12.7718 13.1457 13.1458C12.7718 13.5197 12.4776 13.9656 12.2809 14.4566C12.0842 14.9475 11.9891 15.4732 12.0014 16.0019C11.9891 16.5307 12.0842 17.0564 12.2809 17.5473C12.4776 18.0382 12.7718 18.4842 13.1457 18.8581C13.5197 19.2321 13.9656 19.5263 14.4566 19.723C14.9475 19.9197 15.4732 20.0147 16.0019 20.0024C16.5306 20.0147 17.0564 19.9197 17.5473 19.723C18.0382 19.5263 18.4842 19.2321 18.8581 18.8581C19.2321 18.4842 19.5263 18.0382 19.723 17.5473C19.9197 17.0564 20.0147 16.5307 20.0024 16.0019C20.0147 15.4732 19.9197 14.9475 19.723 14.4566C19.5263 13.9656 19.2321 13.5197 18.8581 13.1458C18.4842 12.7718 18.0382 12.4776 17.5473 12.2809C17.0564 12.0842 16.5306 11.9891 16.0019 12.0015Z" />
                </>
              )}
            </svg>
          </button>
        </header>

        {settings && (
          <div className="settings">
            {/* Label above control, Brian's export. Reload sits beside the
                weather toggle it most often follows. */}
            <div className="set">
              <span className="set-label">Units</span>
              <span className="pill sm">
                <button className={!metric ? "on" : ""} onClick={() => setMetric(false)}>in / °F</button>
                <button className={metric ? "on" : ""} onClick={() => setMetric(true)}>cm / °C</button>
              </span>
            </div>
            {canChoose(wxMode) ? <div className="set">
              <span className="set-label">Weather</span>
              <div className="set-row">
                <span className="pill sm">
                  <button className={wxSource !== "sf" ? "on" : ""} onClick={() => setWxSource("nws")}>NWS</button>
                  <button className={wxSource === "sf" ? "on" : ""} onClick={() => setWxSource("sf")}>Snow-Forecast</button>
                </span>
              </div>
            </div> : null}
            {canChoose(projMode) && <div className="set">
              <span className="set-label">Forecast</span>
              <span className="pill sm">
                <button className={!projections ? "on" : ""} onClick={() => chooseProjections(false)}>Forecast only</button>
                <button className={projections ? "on" : ""} onClick={() => chooseProjections(true)}>Tabulator projections</button>
              </span>
            </div>}
            {canChoose(tempsMode) && feedRaw?.temps && <div className="set">
              <span className="set-label">Temperature</span>
              <span className="pill sm">
                <button className={!tempsOn ? "on" : ""} onClick={() => chooseTemps(false)}>Snow-Forecast</button>
                <button className={tempsOn ? "on" : ""} onClick={() => chooseTemps(true)}>Tabulator model</button>
              </span>
            </div>}
            {canChoose(snowMode) && feedRaw?.blend && <div className="set">
              <span className="set-label">Snowfall</span>
              <span className="pill sm">
                <button className={!snowOn ? "on" : ""} onClick={() => chooseSnow(false)}>Snow-Forecast</button>
                <button className={snowOn ? "on" : ""} onClick={() => chooseSnow(true)}>Tabulator model</button>
              </span>
              {snowStale && <span className="stamp warn">Tabulator snowfall is out of date. Showing Snow-Forecast.</span>}
            </div>}
            {canChoose(summitMode) && <div className="set">
              <span className="set-label">Wind</span>
              <span className="pill sm">
                <button className={!summitOn ? "on" : ""} onClick={() => chooseSummit(false)}>Mid-mountain</button>
                <button className={summitOn ? "on" : ""} onClick={() => chooseSummit(true)}>Summit, lift hours</button>
              </span>
              {summitStale && <span className="stamp warn">Summit wind is not current. Showing mid-mountain wind where there is any.</span>}
            </div>}
            {canChoose(skyMode) && snowOn && <div className="set">
              <span className="set-label">Sky words match our snow</span>
              <span className="pill sm">
                <button className={!skyOn ? "on" : ""} onClick={() => chooseSky(false)}>Off</button>
                <button className={skyOn ? "on" : ""} onClick={() => chooseSky(true)}>On</button>
              </span>
            </div>}
            {canChoose(ensMode) && snowOn && <div className="set">
              <span className="set-label">Ensemble warning</span>
              <span className="pill sm">
                <button className={!ensOn ? "on" : ""} onClick={() => chooseEns(false)}>Off</button>
                <button className={ensOn ? "on" : ""} onClick={() => chooseEns(true)}>On</button>
              </span>
            </div>}
            {canChoose(regionalMode) && <div className="set">
              <span className="set-label">Regional map</span>
              <span className="pill sm">
                <button className={!flags["radar.regionalMap"] ? "on" : ""} onClick={() => chooseRegional(false)}>Off</button>
                <button className={flags["radar.regionalMap"] ? "on" : ""} onClick={() => chooseRegional(true)}>On</button>
              </span>
              {/* Loud when it is on but not shown (Brian: failures must be loud); the console has the same line. */}
              {flags["radar.regionalMap"] && !snowOn && <span className="stamp warn">Regional map needs the Tabulator snowfall.</span>}
              {regionalOn && regional.status && <span className="stamp warn">{regional.status}</span>}
            </div>}
            {canChoose(wideMode) && flags["radar.regionalMap"] && <div className="set">
              <span className="set-label">All mountains in the range picture</span>
              <span className="pill sm">
                <button className={!wideOn ? "on" : ""} onClick={() => chooseWide(false)}>Off</button>
                <button className={wideOn ? "on" : ""} onClick={() => chooseWide(true)}>On</button>
              </span>
            </div>}
            {canChoose(rPreviewMode) && flags["radar.regionalMap"] && <div className="set">
              <span className="set-label">Preview all range maps (not scored)</span>
              <span className="pill sm">
                <button className={!rPreviewOn ? "on" : ""} onClick={() => chooseRPreview(false)}>Off</button>
                <button className={rPreviewOn ? "on" : ""} onClick={() => chooseRPreview(true)}>On</button>
              </span>
              {regionalOn && rPreviewOn && regional.previewed && <span className="stamp">{`Previewing (rain/snow line unverified): ${regional.previewed
                .map((rid) => `${regional.regions[rid].region.title} ${({ ready: "shown", quiet: "too little snow", loading: "loading" })[regional.regions[rid].state] ?? "not shown, see above"}`).join(" · ")}`}</span>}
            </div>}
            {canChoose(view3dMode) && flags["terrain.map"] && <div className="set">
              <span className="set-label">3D terrain </span>
              <span className="pill sm">
                <button className={!flags["terrain.onMountain"] ? "on" : ""} onClick={() => chooseView3d(false)}>Off</button>
                <button className={flags["terrain.onMountain"] ? "on" : ""} onClick={() => chooseView3d(true)}>On</button>
              </span>
            </div>}
            {canChoose(seasonMode) && feedRaw?.season && <div className="set">
              <span className="set-label">Shaping up</span>
              <span className="pill sm">
                <button className={!seasonOn ? "on" : ""} onClick={() => chooseSeason(false)}>Off</button>
                <button className={seasonOn ? "on" : ""} onClick={() => chooseSeason(true)}>On</button>
              </span>
            </div>}
            {canChoose(staleMode) && seasonOn && <div className="set">
              <span className="set-label">Older resort reports</span>
              <span className="pill sm">
                <button className={!staleOn ? "on" : ""} onClick={() => chooseStale(false)}>Off</button>
                <button className={staleOn ? "on" : ""} onClick={() => chooseStale(true)}>On</button>
              </span>
            </div>}
            {canChoose(observedMode) && <div className="set">
              <span className="set-label">Snow depth and -3 days</span>
              <span className="pill sm">
                <button className={!observedOn ? "on" : ""} onClick={() => chooseObserved(false)}>Snow-Forecast</button>
                <button className={observedOn ? "on" : ""} onClick={() => chooseObserved(true)}>Observed</button>
              </span>
              {observedMissing && <span className="stamp warn">No station reading from the last {MAX_AGE_DAYS} days: depth and -3 days are blank.</span>}
            </div>}
            {/* Brian, 2026-11-11: at the bottom, a grey pill, red text. */}
            <span className="pill sm"><button className="reload" onClick={load}>Reload forecast</button></span>
            <div className="stamps">
            {feed?.synthetic && <span className="stamp warn">Sample data, not a real forecast.</span>}
            {/* Was a pink banner over the results; Brian asked for it here
                instead, reading like the sample-data line. Quieter, but the
                one thing it must not become is silent — a stale forecast that
                says nothing is how the spreadsheet rotted. */}
            {feed?.stale && (
              <span className="stamp warn">
                {(() => { const h = ageHours(feed.generatedAt); return h == null ? "This forecast's age is unknown" : `This forecast is ${h >= 48 ? `${Math.floor(h / 24)} days` : `${h} h`} old`; })()} — the scrape may be failing or refused.
              </span>
            )}
            {/* Which build you are actually running. Brian could not tell
                whether iOS had picked up a deploy or was still serving a
                cached shell; now the answer is on the screen. */}
            <span className="stamp">build {import.meta.env.VITE_BUILD}</span>
            {feed?.generatedAt && (
              <span className="stamp">
                scraped {new Date(feed.generatedAt).toLocaleString(undefined, {
                  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
                })}
              </span>
            )}
            </div>
          </div>
        )}

        <main className="body">
          {err && (
            <div className="msg">
              <strong>No forecast available.</strong>
              <span>{err}. The scheduled scrape writes forecast.json — check the Actions tab.</span>
              <button className="link" onClick={load}>Try again</button>
            </div>
          )}

          {!feed && !err && <div className="loading">Reading the forecast…</div>}

          {data && tab === "mountains" && (
            <>
              {/* "in" before a count of days; nothing at all before a month.
                  The workflow PDFs had three verbs — "on" for a single date,
                  "from" for a range — and Brian's new comp drops both: "Find
                  me snow February", not "from February". Month in the accent.

                  Month paging sits on this line now. Brian's comp puts a text
                  < and > at the layout margins either side of the sentence,
                  in the same face and size as it, and the three dots under the
                  grid are gone. The month named here is therefore the month
                  ON SCREEN rather than the month of the selected date — with
                  arrows beside it, a label that did not follow them would be
                  the wrong label. */}
              <p className="ask">
                {mode === "calendar" && (
                  <button className="mo" onClick={() => setMOff(mOff - 1)}
                          disabled={mOff <= MONTH_MIN} aria-label="Previous month">&lt;</button>
                )}
                <span>
                  Find me snow{mode === "days" ? " across" : ""}{" "}
                  {mode === "calendar" && <em>{monthName(shownMonth)}</em>}
                </span>
                {mode === "calendar" && (
                  <button className="mo" onClick={() => setMOff(mOff + 1)}
                          disabled={mOff >= MONTH_MAX} aria-label="Next month">&gt;</button>
                )}
              </p>

              {/* Fixed-height slot. The wheel and the calendar are different
                  heights, and without this the mode pill jumped down 33px the
                  moment you switched to the calendar. */}
              <div className="slot">
                {mode === "days" ? (
                  <DaysWheel key={projections ? "p" : "f"} value={days} horizon={projections ? Math.max(HORIZON_DAYS, Math.min(10, dates.length)) : HORIZON_DAYS} onChange={(n) => { setDays(n); setShown(false); }} />
                ) : (
                  <MonthGrid dates={dates} start={cs} end={ce} offset={mOff}
                             onPick={(d) => { pick(d); setShown(false); }} />
                )}
              </div>

              <div className="go">
                <div className="pill">
                  <button className={mode === "days" ? "on" : ""} onClick={() => setMode("days")} aria-label="Count of days">
                    {mode === "days" ? "days" : (
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M12.75 1.5H11.25V5.25H12.75V1.5Z" />
                        <path d="M18.8943 4.04518L16.265 6.67456L17.3255 7.73511L19.9549 5.10574L18.8943 4.04518Z" />
                        <path d="M22.5 11.25H18.75V12.75H22.5V11.25Z" />
                        <path d="M17.3254 16.2649L16.2649 17.3254L18.8943 19.9548L19.9548 18.8943L17.3254 16.2649Z" />
                        <path d="M12.75 18.75H11.25V22.5H12.75V18.75Z" />
                        <path d="M6.67454 16.2649L4.04517 18.8943L5.10572 19.9548L7.7351 17.3255L6.67454 16.2649Z" />
                        <path d="M5.25 11.25H1.5V12.75H5.25V11.25Z" />
                        <path d="M5.10572 4.04516L4.04517 5.10571L6.67454 7.73509L7.7351 6.67454L5.10572 4.04516Z" />
                        <path d="M12 9C12.5933 9 13.1734 9.17595 13.6667 9.50559C14.1601 9.83524 14.5446 10.3038 14.7716 10.8519C14.9987 11.4001 15.0581 12.0033 14.9424 12.5853C14.8266 13.1672 14.5409 13.7018 14.1213 14.1213C13.7018 14.5409 13.1672 14.8266 12.5853 14.9424C12.0033 15.0581 11.4001 14.9987 10.852 14.7716C10.3038 14.5446 9.83524 14.1601 9.50559 13.6667C9.17595 13.1734 9 12.5933 9 12C9.0009 11.2046 9.31725 10.4421 9.87967 9.87967C10.4421 9.31725 11.2046 9.00089 12 9ZM12 7.5C11.11 7.5 10.24 7.76392 9.49994 8.25839C8.75991 8.75285 8.18314 9.45566 7.84254 10.2779C7.50195 11.1002 7.41283 12.005 7.58647 12.8779C7.7601 13.7508 8.18869 14.5526 8.81802 15.182C9.44736 15.8113 10.2492 16.2399 11.1221 16.4135C11.995 16.5872 12.8998 16.4981 13.7221 16.1575C14.5443 15.8169 15.2471 15.2401 15.7416 14.5001C16.2361 13.76 16.5 12.89 16.5 12C16.5 10.8065 16.0259 9.66193 15.182 8.81802C14.3381 7.97411 13.1935 7.5 12 7.5Z" />
                      </svg>
                    )}
                  </button>
                  <button className={mode === "calendar" ? "on" : ""} onClick={() => setMode("calendar")}>
                    {mode === "calendar" ? label : (
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M19.5024 3.00042H16.502V1.50024H15.0018V3.00042H9.00112V1.50024H7.50094V3.00042H4.50058C3.67548 3.00042 3.0004 3.67551 3.0004 4.5006V19.5024C3.0004 20.3275 3.67548 21.0026 4.50058 21.0026H19.5024C20.3275 21.0026 21.0026 20.3275 21.0026 19.5024V4.5006C21.0026 3.67551 20.3275 3.00042 19.5024 3.00042ZM19.5024 19.5024H4.50058V9.00114H19.5024V19.5024ZM19.5024 7.50096H4.50058V4.5006H7.50094V6.00078H9.00112V4.5006H15.0018V6.00078H16.502V4.5006H19.5024V7.50096Z" />
                        <path d="M12.0015 11.0012L10.9288 12.0461L12.614 13.7516H8.00099V15.2517H12.614L10.9288 16.9317L12.0015 18.0021L15.5019 14.5016L12.0015 11.0012Z" />
                      </svg>
                    )}
                  </button>
                </div>
                <button className="arrow" onClick={() => setShown(true)} aria-label="Show results">→</button>
              </div>

              {/* Past the forecast, wholly or in part. Nothing to rank for
                  those days yet, so the honest answer is to say so and offer
                  to keep the range: as a trip that fills in, or a watchlist. */}
              {shown && calFar && (
                <div className="far-note">
                  <p>
                    {calWin.beyond ? (
                      <><b>{label}</b> is past the {dates.length}-day forecast, which reaches it
                        around <b>{shortDate(tripCountdown({ start: cs }, dates, localToday()).reach)}</b>.</>
                    ) : (
                      <>The forecast covers <b>{rangeLabel(dates[calWin.ta], dates[calWin.tb])}</b> so far.
                        The rest of {label} fills in as it arrives.</>
                    )}
                    {" "}Save it and it updates as the forecast moves.
                  </p>
                  {/* Brian's own trip glyph, not a pill — the same
                      glyph-over-label pattern as the editor's Watchlist toggle.
                      Trip only: a watchlist is a trip with no dates, so
                      offering one after dates were picked contradicted itself
                      (Brian, 2026-11-17). Watchlists are still made from the
                      trip editor. */}
                  <div className="far-actions">
                    <button onClick={saveFar} aria-label={`Save ${label} as a trip`}>
                      <svg viewBox="349 33 24 26" aria-hidden="true"><path d={CAL_FRAME} /><path d={CAL_PLUS} /></svg>
                      <span>Save as a trip</span>
                    </button>
                  </div>
                </div>
              )}

              {shown && !(calWin?.beyond) && (
                <>
                  <div className="viewtoggle" role="group" aria-label="Results view">
                    <button className={page === 0 ? "on" : ""} onClick={() => setPage(0)} aria-label="Table">
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M14.5017 2.50036C14.5017 2.23512 14.3964 1.98073 14.2088 1.79317C14.0213 1.60561 13.7669 1.50024 13.5016 1.50024H2.5003C2.23505 1.50024 1.98067 1.60561 1.79311 1.79317C1.60555 1.98073 1.50018 2.23512 1.50018 2.50036V13.5017C1.50018 13.7669 1.60555 14.0213 1.79311 14.2089C1.98067 14.3964 2.23505 14.5018 2.5003 14.5018H13.5016C13.7669 14.5018 14.0213 14.3964 14.2088 14.2089C14.3964 14.0213 14.5017 13.7669 14.5017 13.5017V2.50036ZM13.5016 2.50036V4.5006H2.5003V2.50036H13.5016ZM13.5016 13.5017H2.5003V11.5014H13.5016V13.5017ZM13.5016 10.5013H2.5003V8.50108H13.5016V10.5013ZM13.5016 7.50096H2.5003V5.50072H13.5016V7.50096Z" /></svg>
                    </button>
                    <button className={page === 1 ? "on" : ""} onClick={() => setPage(1)} aria-label="Chart">
                      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.00036 8.00084C4.48689 8.00084 5.11682 6.8752 5.67303 5.88194C6.2378 4.87251 6.72581 4.00036 8.00096 4.00036C9.27611 4.00036 9.76412 4.87251 10.3289 5.88194C10.8851 6.8752 11.515 8.00084 13.0016 8.00084H15.0018V7.00072H13.0016C12.145 7.00072 11.7597 6.3903 11.2018 5.39333C10.605 4.32755 9.86273 3.00024 8.00096 3.00024C6.13919 3.00024 5.3969 4.32755 4.80013 5.39333C4.24221 6.3903 3.85691 7.00072 3.00036 7.00072H2.00024V1H1.00012V14.0016C1.00012 14.2668 1.10549 14.5212 1.29305 14.7088C1.48061 14.8963 1.73499 15.0017 2.00024 15.0017H15.0018V14.0016H14.0017V11.0012H13.0016V14.0016H11.0009L11.0013 10.0011H10.0012V14.0016H8.00096V8.00084H7.00084V14.0016H5.0002L5.0006 10.0011H4.00048V14.0016H2.00024V8.00084H3.00036Z" /></svg>
                    </button>
                  </div>

                  <div className="pages">
                    {page === 0
                      ? <Table data={data} metric={metric} onOpen={setOpen} favs={favs} />
                      : <Chart data={data} metric={metric} />}
                  </div>
                </>
              )}
            </>
          )}

          {/* Kept mounted once opened (hidden, not removed) so coming back to the tab is instant and keeps the camera. */}
          {onMtnSeen && flags["terrain.onMountain"] && <Terrain3D hidden={tab !== TAB_ONMTN} />}

          {feed && tab === "radar" && (
            <Radar resorts={base.resorts} dates={sfDates} metric={metric} onPlace={openPlace} namePeak={peakOn} skip={betSkip}
              gridResorts={projections ? feed.resorts : base.resorts}
              gridDates={projections ? dates.slice(0, MAX_DAYS) : sfDates}
              editorial={feed.snowfall
                ? (oursReadoutMatches(feed.editorialOurs, feedRaw?.blend) ? feed.editorialOurs : null) /* written from our numbers, or nothing */
                : feed.editorial}
              /* Our read-out is checked against the blend it was written from
                 (above), not the Snow-Forecast stamp: the blend job can start
                 before the newest forecast.json lands, and that hid the whole
                 read-out (2026-11-20). */
              generatedAt={feed.snowfall ? feed.editorialOurs?.forecastGeneratedAt : feed.generatedAt} weather={feed.weather?.resorts}
              favs={favs} onToggleFav={toggleFav}
              regional={regional.state === "ready" ? regional : null}
              onRegional={(region, scene) => setRegionalOpen({ region, scene })}
              /* The radar lists base resorts (forecast days only); open the
                 projected copy so the sheet shows the full horizon. Bug
                 2026-11-19: Alta from search showed 6 days. */
              onOpen={(r) => setOpen(scoreFull(feed?.resorts.find((x) => x.id === r.id) ?? r))} />
          )}

          {feed && tab === "trips" && !editing && !viewing && (
            <Trips
              trips={trips}
              favs={favs}
              /* Favourites read the whole horizon from today, like the radar
                 (scoreFull), not the mountains screen's days wheel: that
                 hidden link opened the sheet at 6 days (Brian, 2026-11-11).
                 `total` and the ranking stay forecast-days-only; projected
                 days are carried apart in `projected` (lib/scoring.js). */
              data={feed ? feed.resorts.map(scoreFull).sort(bySnow) : []}
              metric={metric}
              onOpen={setOpen}
              onNewTrip={(named) => newTrip(null, named)}
              onEditTrip={(id) => setEditing({ id })}
              onRemoveTrip={removeTrip}
              onOpenTrip={(id) => setViewing({ id })}
              onToggleFav={toggleFav}
            />
          )}

          {feed && tab === "trips" && viewing && !editing && (() => {
            const t = trips.find((x) => x.id === viewing.id);
            if (!t) return null;
            const back = () => {
              setViewing({ ...viewing, leaving: true });
              setTimeout(() => setViewing(null), 260);
            };
            /* Score against the TRIP'S OWN window, not whatever the mountains
               screen is currently showing. `data` above is scored on wa..wb,
               so a four-day trip opened while the search was set to six days
               reported six days of snow and recommended a resort on numbers
               the trip never covered. Brian caught it: "The suggestion talks
               about 6 days when the trip is actually shorter."

               A trip can sit outside the forecast horizon entirely — the trip
               calendar is deliberately not horizon-bound, because you plan a
               February week in August — so the overlap is what gets scored,
               and no overlap means there is nothing to say yet. */
            /* Which days the trip covers — its own dates, the whole horizon
               for a watchlist, or nothing yet if it is past the forecast.
               The cases are spelled out in lib/trips.js tripWindow. */
            const win = tripWindow(t, dates);
            const { ta, tb, beyond } = win;
            const tripData = beyond || !feed
              ? []
              : feed.resorts
                .map((x) => score(x, Math.max(0, ta), Math.max(0, tb), feed.history))
                .sort(bySnow);
            return (
              <div className={viewing.leaving ? "tripdetail-out" : ""}>
                <TripDetail
                  trip={t}
                  catalog={feed.resorts}
                  onAddResort={(r) => {
                    const scored = tripData.find((x) => x.name === r.name);
                    addToTrip(t.id, { name: r.name, total: scored?.total ?? 0 });
                  }}
                  onRemoveResort={(name) => removeFromTrip(t.id, name)}
                  /* The trip's own numbers when it has a window in the
                     forecast; the full forecast when it is beyond it. */
                  onOpenResort={(r) => setOpen(tripData.find((x) => x.name === r.name) ?? scoreFull(r))}
                  data={tripData}
                  win={win}
                  season={seasonOn ? feedRaw.season : null}
                  staleReports={staleOn}
                  observed={observedOn}
                  projections={feedRaw?.projections ?? null}
                  countdown={tripCountdown(t, dates, localToday())}
                  dates={dates}
                  favs={favs}
                  metric={metric}
                  onOpen={setOpen}
                  onClose={back}
                />
              </div>
            );
          })()}

          {feed && tab === "trips" && editing && (() => {
            const t = trips.find((x) => x.id === editing.id);
            if (!t) return null;
            const back = () => {
              setEditing({ ...editing, leaving: true });
              setTimeout(() => setEditing(null), 260);
            };
            return (
              <div className={editing.leaving ? "tripedit-out" : ""}>
                <TripEdit
                  trip={t}
                  onRename={(name) => renameTrip(t.id, name)}
                  onSave={(range) => { setTripDates(t.id, range); back(); }}
                  /* Straight out, no slide: the screen it would slide back to
                     no longer has the row it came from. */
                  onDelete={() => { removeTrip(t.id); setEditing(null); }}
                  onClose={back}
                />
              </div>
            );
          })()}
        </main>

        <nav className="tabs" style={{ "--n": flags["terrain.onMountain"] ? 4 : 3 }}>
          {(flags["terrain.onMountain"] ? [...TABS, TAB_ONMTN] : TABS).map((k) => (
            <button
              key={k}
              className={tab === k ? "on" : ""}
              /* The trips tab is also the way back out of a trip: the design
                 gives those screens no back control, and leaving them open
                 under the tab would make the tab a no-op. */
              onClick={() => { setTab(k); setViewing(null); setEditing(null); }}
            >
              <span className="tg">
                <svg viewBox={ICON_BOX[k]?.viewBox ?? "0 0 32 32"} aria-hidden="true"><path d={ICON[k]} transform={ICON_BOX[k]?.at} /></svg>
              </span>
              <span className="tl">{TAB_LABEL[k]}</span>
            </button>
          ))}
        </nav>
      </div>

      {/* Fullscreen shows only the tapped range's scenes (z 80, over the range sheet's scrim at z 50). */}
      {regionalOpen && regional.regions?.[regionalOpen.region]?.state === "ready" && (
        <RegionalFullscreen rm={regional.regions[regionalOpen.region]} startScene={regionalOpen.scene} onClose={() => setRegionalOpen(null)} />
      )}

      <PlaceSheet
        place={place}
        metric={metric}
        favs={favs}
        onClose={() => setPlace(null)}
        onOpen={(r) => { setPlace(null); setOpen(r); }}
        trips={trips}
        onAddToTrip={(id, list) => place && addToTrip(id, list, place.title)}
        onNewTrip={(list, named) => place && newTrip(list, named, place.title, sheetWindow(place.rows[0]))}
        onRemoveFromTrip={(id) => place && removeFromTrip(id, null, place.title)}
        season={seasonOn ? feedRaw.season : null}
        /* The range's own snowfall map (Brian, 2026-12-07), under the same checks as the read-out's; none: the sheet as it was. */
        regional={place && regional.state === "ready" ? regional.byKey(place.key) : null}
        onRegional={(region, scene) => setRegionalOpen({ region, scene })}
      />

      <Detail
        r={open}
        metric={metric}
        reports={feed?.reports}
        weather={feed?.weather}
        wxSource={wxEffective}
        skyOurs={skyOn}
        ensembleWarning={ensOn}
        history={feed?.history}
        projections={projections}
        avalanche={seasonOn && open ? feedRaw.season?.avalanche?.[open.id] ?? null : null}
        terrain={terrainOn}
        terrainZoom={terrainZoomOn}
        terrainVectors={terrainVectorsOn}
        terrainLive={terrainLiveOn}
        longRange={longRangeData}
        reportedSnow={open && seasonMode !== "off" && feedRaw?.season?.resorts?.[open.id] ? reported(feedRaw.season.resorts[open.id]) : undefined}
        onClose={() => setOpen(null)}
        fav={!!open && favs.includes(open.name)}
        onFav={() => open && toggleFav(open.name)}
        trips={trips}
        onAddToTrip={(id) => open && addToTrip(id, { name: open.name, total: open.total })}
        onNewTrip={(named) => open && newTrip({ name: open.name, total: open.total }, named, undefined, sheetWindow(open))}
        onRemoveFromTrip={removeFromTrip}
      />
    </div>
  );
}
