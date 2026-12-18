"""Tests for net_retry.py and the HRDPS resilience in extra_models.py (no network, no sleeping).
python3 -m pytest -q scripts/archive/test_net_retry.py"""
import io
import socket
import sys
import urllib.error
from datetime import datetime, timezone
from email.message import Message
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import extra_models as em  # noqa: E402
import net_retry as nr  # noqa: E402

URL = "https://dd.weather.gc.ca/20261218/WXO-DD/model_hrdps/continental/2.5km/00/048/x.grib2"


class Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def http_error(code, retry_after=None):
    h = Message()
    if retry_after is not None:
        h["Retry-After"] = str(retry_after)
    return urllib.error.HTTPError(URL, code, "msg", h, None)


def scripted(*outcomes):
    """opener that plays outcomes in order: bytes = success, Exception = raise. Records calls."""
    calls = []

    def opener(req, timeout):
        calls.append(timeout)
        o = outcomes[min(len(calls) - 1, len(outcomes) - 1)]
        if isinstance(o, Exception):
            raise o
        return Resp(o)

    opener.calls = calls
    return opener


def run(opener, **kw):
    slept = []
    kw.setdefault("policy", nr.Policy(timeout=30, tries=4, base=2, cap=30, max_total=150))
    out = nr.fetch_bytes(URL, sleep=slept.append, rand=lambda: 0.5, opener=opener, **kw)
    return out, slept


# ---------------------------------------------------------------- net_retry
def test_timeout_then_success_is_recovered_and_counted():
    stats = {}
    out, slept = run(scripted(socket.timeout("timed out"), b"GRIB"), stats=stats)
    assert out == b"GRIB"
    assert stats == {"retries": 1, "network": 1, "recovered": 1}
    assert slept == [2 + 0.5 * 2]                     # base 2 s + jitter, exponential from there


def test_backoff_doubles_and_every_request_has_a_timeout():
    op = scripted(urllib.error.URLError("reset"), http_error(503), http_error(502), b"ok")
    out, slept = run(op)
    assert out == b"ok" and op.calls == [30, 30, 30, 30]
    assert slept == [3.0, 5.0, 9.0]


def test_persistent_timeout_raises_a_transient_network_error_and_counts_the_breaker():
    br, stats = nr.Breaker(2), {}
    with pytest.raises(nr.FetchError) as e:
        run(scripted(socket.timeout("timed out")), breaker=br, stats=stats)
    assert e.value.kind == "network" and e.value.transient and e.value.attempts == 4
    assert br.n == 1 and stats["gave_up"] == 1


def test_5xx_is_transient_and_retried():
    with pytest.raises(nr.FetchError) as e:
        run(scripted(http_error(503)))
    assert e.value.kind == "5xx" and e.value.status == 503 and e.value.transient and e.value.attempts == 4


def test_404_and_other_4xx_are_never_retried():
    for code, kind, transient in ((404, "404", False), (400, "4xx", False), (403, "4xx", False)):
        op = scripted(http_error(code))
        with pytest.raises(nr.FetchError) as e:
            run(op)
        assert e.value.kind == kind and e.value.transient is transient and len(op.calls) == 1


def test_429_honours_retry_after_but_capped():
    out, slept = run(scripted(http_error(429, retry_after=500), b"ok"))
    assert out == b"ok" and slept == [30 + 0.5 * 2]   # cap 30 s


def test_total_time_is_bounded():
    t = [0.0]
    slept = []

    def sleep(s):
        slept.append(s)
        t[0] += s + 30      # each attempt costs its full timeout

    with pytest.raises(nr.FetchError):
        nr.fetch_bytes(URL, policy=nr.Policy(timeout=30, tries=10, base=2, cap=30, max_total=100),
                       opener=scripted(socket.timeout("x")), sleep=sleep, rand=lambda: 0, clock=lambda: t[0])
    assert len(slept) < 9 and t[0] <= 100 + 30       # gave up well before 10 tries


def test_breaker_trips_and_later_files_are_not_tried():
    br = nr.Breaker(2)
    for _ in range(2):
        with pytest.raises(nr.FetchError):
            run(scripted(socket.timeout("x")), breaker=br)
    op = scripted(b"never")
    with pytest.raises(nr.FetchError) as e:
        run(op, breaker=br)
    assert e.value.kind == "breaker" and e.value.transient and op.calls == []


def test_404_does_not_trip_the_breaker():
    br = nr.Breaker(1)
    for _ in range(3):
        with pytest.raises(nr.FetchError):
            run(scripted(http_error(404)), breaker=br)
    assert not br.tripped


# ---------------------------------------------------------------- collect_hrdps
CYC = datetime(2026, 12, 18, 0, tzinfo=timezone.utc)
CFG = {**em.MODELS["hrdps"]}


def fake_net(monkeypatch, missing=(), dead=False, exists_last=True):
    """Datamart stand-in: every file is a one-cell field unless listed in missing (404) or dead (timeouts)."""
    def get(url, breaker, headers=None, meta=None, head_only=False):
        if dead:
            raise nr.FetchError(url, "network", "timed out", attempts=4)
        if any(m in url for m in missing) or ("PT048H." in url and not exists_last and "APCP" in url):
            raise nr.FetchError(url, "404", "HTTP 404", 404)
        return b"x"
    monkeypatch.setattr(em, "hrdps_get", get)
    monkeypatch.setattr(em, "grid_from", lambda raw: (np.array([[50.0]]), np.array([[-118.0]])))
    monkeypatch.setattr(em, "nearest", lambda lat, lon, resorts, km: {"r1": (0, 50.0, -118.0)})
    monkeypatch.setattr(em, "grib_messages", lambda raw: [("m", np.array([280.0]))])


def test_complete_cycle_collects(monkeypatch):
    fake_net(monkeypatch)
    ids, pts, members = em.collect_hrdps(CFG, CYC, [], 1e18)
    assert ids == ["r1"] and len(members[None]) == 48 and not em.GAPS


def test_unreachable_datamart_raises_transient_not_file_not_found(monkeypatch):
    fake_net(monkeypatch, dead=True)
    with pytest.raises(nr.FetchError) as e:
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert e.value.transient                       # never read as "cycle not published"


def test_cycle_not_complete_raises_file_not_found_so_it_is_retried(monkeypatch):
    fake_net(monkeypatch, exists_last=False)
    with pytest.raises(FileNotFoundError):
        em.collect_hrdps(CFG, CYC, [], 1e18)


def test_partial_leads_are_not_archived_until_the_salvage_age(monkeypatch):
    fake_net(monkeypatch, missing=("PT018H.", "TMP_AGL-2m_RLatLon0.0225_PT030H."))
    gets = []
    inner = em.hrdps_get
    monkeypatch.setattr(em, "hrdps_get", lambda url, breaker, headers=None, meta=None, head_only=False: gets.append(headers) or inner(url, breaker, headers, meta, head_only))
    with pytest.raises(FileNotFoundError, match="4 files missing"):   # TMP, WIND, APCP @18 and TMP @30
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert gets and all(h == {"Range": "bytes=0-0"} for h in gets)    # only 1-byte probes: the incomplete cycle was not downloaded


def test_partial_leads_are_salvaged_loudly_at_the_salvage_age_never_as_zero(monkeypatch):
    fake_net(monkeypatch, missing=("PT018H.", "TMP_AGL-2m_RLatLon0.0225_PT030H."))
    ids, pts, members = em.collect_hrdps({**CFG, "salvage": True}, CYC, [], 1e18)
    assert len(em.GAPS) == 4 and "precip@18h" in em.GAPS and "t@30h" in em.GAPS
    assert 18 not in members[None] and 30 in members[None] and "t" not in members[None][30]   # absent, not 0


# ---------------------------------------------------------------- hpfx fallback (one host per cycle)
def fake_hosts(monkeypatch, dd="up", hpfx="up", hpfx_len=1, dd_dies_after=None):
    """dd/hpfx: up | down (timeouts) | 404. Returns the list of hosts every request went to."""
    hosts, n = [], [0]

    def get(url, breaker, headers=None, meta=None, head_only=False):
        host = url.split("/")[2]
        mode = dd if host == "dd.weather.gc.ca" else hpfx
        n[0] += 1
        if dd_dies_after is not None and host == "dd.weather.gc.ca" and n[0] > dd_dies_after:
            mode = "down"
        hosts.append(host)
        if mode == "down":
            breaker.record()
            raise nr.FetchError(url, "network", "timed out", attempts=4)
        if mode == "404":
            raise nr.FetchError(url, "404", "HTTP 404", 404)
        if meta is not None:
            meta["content_range"] = "bytes 0-0/1"
        return b"x" if headers else b"x" * (hpfx_len if host != "dd.weather.gc.ca" else 1)
    monkeypatch.setattr(em, "hrdps_get", get)
    monkeypatch.setattr(em, "grid_from", lambda raw: (np.array([[50.0]]), np.array([[-118.0]])))
    monkeypatch.setattr(em, "nearest", lambda lat, lon, resorts, km: {"r1": (0, 50.0, -118.0)})
    monkeypatch.setattr(em, "grib_messages", lambda raw: [("m", np.array([280.0]))])
    return hosts


def test_dd_down_then_the_whole_cycle_is_read_from_hpfx(monkeypatch):
    hosts = fake_hosts(monkeypatch, dd="down", hpfx="up")
    ids, pts, members = em.collect_hrdps(CFG, CYC, [], 1e18)
    assert len(members[None]) == 48 and em.SERVED["host"] == "hpfx.collab.science.gc.ca"
    assert set(hosts[hosts.index("hpfx.collab.science.gc.ca"):]) == {"hpfx.collab.science.gc.ca"}   # once on hpfx, never back to dd


def test_dd_up_never_touches_hpfx(monkeypatch):
    hosts = fake_hosts(monkeypatch)
    em.collect_hrdps(CFG, CYC, [], 1e18)
    assert em.SERVED["host"] == "dd.weather.gc.ca" and "hpfx.collab.science.gc.ca" not in hosts


def test_both_down_is_a_transient_failure_naming_both(monkeypatch):
    fake_hosts(monkeypatch, dd="down", hpfx="down")
    with pytest.raises(nr.FetchError) as e:
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert e.value.transient and "hpfx also failed" in str(e.value)


def test_dd_lagging_404_does_not_switch_to_hpfx(monkeypatch):
    hosts = fake_hosts(monkeypatch, dd="404", hpfx="up")
    with pytest.raises(FileNotFoundError):
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert "hpfx.collab.science.gc.ca" not in hosts


def test_dd_down_and_hpfx_lagging_404_waits_instead_of_guessing(monkeypatch):
    fake_hosts(monkeypatch, dd="down", hpfx="404")
    with pytest.raises(nr.FetchError) as e:
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert e.value.transient and "does not (yet) have" in str(e.value)


def test_a_file_whose_size_differs_from_the_stated_size_is_a_failed_fetch(monkeypatch):
    fake_hosts(monkeypatch, dd="down", hpfx="up", hpfx_len=2)    # server states 1 byte, delivers 2
    with pytest.raises(nr.FetchError) as e:
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert e.value.kind == "size-mismatch" and e.value.transient


def test_a_host_dying_mid_cycle_is_not_patched_with_the_other_host(monkeypatch):
    hosts = fake_hosts(monkeypatch, dd="up", hpfx="up", dd_dies_after=130)   # dd answers the probes, dies during the download
    with pytest.raises(nr.FetchError):
        em.collect_hrdps(CFG, CYC, [], 1e18)
    assert "hpfx.collab.science.gc.ca" not in hosts and em.SERVED["host"] == "dd.weather.gc.ca"


def test_rows_from_the_mirror_are_tagged_in_run_id_and_marker(monkeypatch, tmp_path, capsys):
    def via_hpfx(cfg, cycle, resorts, deadline):
        em.SERVED["host"] = "hpfx.collab.science.gc.ca"
        return good(cfg, cycle, resorts, deadline)
    rc, err = run_main(monkeypatch, tmp_path, 6.0, via_hpfx, capsys)
    assert "-hrdps-sfc-hpfx-" in RUN_IDS[0] and "served by hpfx.collab.science.gc.ca" in err


# ---------------------------------------------------------------- Range ignored
def test_a_probe_that_ignores_range_uses_content_length_and_never_reads_the_body():
    class R:
        status, headers = 200, {"Content-Range": None, "Content-Length": "123", "ETag": "e"}
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def read(self): raise AssertionError("the body must not be read by a probe")
    meta = {}
    nr.fetch_bytes(URL, {"Range": "bytes=0-0"}, meta=meta, head_only=True, opener=lambda req, timeout: R())
    assert meta["status"] == 200 and meta["content_length"] == "123" and meta["content_range"] is None


def test_range_ignored_and_no_size_are_counted_unverified(monkeypatch):
    em.NET_STATS.clear()
    def get(url, breaker, headers=None, meta=None, head_only=False):
        assert head_only
        meta.update(status=200, content_range=None, content_length="1" if "PT001H" not in url else None)
        return b""
    monkeypatch.setattr(em, "hrdps_get", get)
    sizes = {}
    assert em.hrdps_exists("https://x/PT002H.grib2", nr.Breaker(3), sizes) and sizes == {"https://x/PT002H.grib2": 1}
    assert em.hrdps_exists("https://x/PT001H.grib2", nr.Breaker(3), sizes) and "https://x/PT001H.grib2" not in sizes
    assert em.NET_STATS["range_ignored"] == 1 and em.NET_STATS["unverified"] == 1
    em.NET_STATS.clear()


# ---------------------------------------------------------------- main(): wait, catch up, fail loudly
class FixedNow(datetime):
    fixed = None

    @classmethod
    def now(cls, tz=None):
        return cls.fixed


RUN_IDS: list = []
DONE: set = set()   # stand-in for the extra-models/done/ markers in R2, shared by the runs of one test


def fake_bucket(*args):
    import subprocess
    if args[0] == "ls":
        return subprocess.CompletedProcess(args, 0, "".join(f"2026-12-18 00:00:00 10 {k}.json\n" for k in sorted(DONE)), "")
    if args[0] == "cp" and args[2].startswith("s3://b/extra-models/done/"):
        DONE.add(args[2].rsplit("/", 1)[-1][:-5])
    return subprocess.CompletedProcess(args, 0, "", "")


def run_main(monkeypatch, tmp_path, hours_after_cycle, collect, capsys):
    FixedNow.fixed = datetime(2026, 12, 18, 0, tzinfo=timezone.utc) + __import__("datetime").timedelta(hours=hours_after_cycle)
    monkeypatch.setattr(em, "datetime", FixedNow)
    # Earlier cycles are already archived in this scenario: only the 00z cycle of the day is in play.
    monkeypatch.setattr(em, "COLLECT", {**em.COLLECT, "hrdps": lambda cfg, cycle, r, d: collect(cfg, cycle, r, d) if cycle == CYC else good(cfg, cycle, r, d)})
    RUN_IDS.clear()
    monkeypatch.setattr(em, "to_rows", lambda *a, **k: RUN_IDS.append(a[-1]) or [{"variable": "precip", "value": 1.0}])
    monkeypatch.setattr(em.subprocess, "run", lambda *a, **k: None)
    # Every other cycle in the window is already archived in this scenario: only the 00z cycle of 2026-12-18 is in play.
    for k in range(-24, 24):
        c = CYC + __import__("datetime").timedelta(hours=6 * k)
        if c != CYC:
            DONE.add(f"hrdps-{c:%Y%m%d%H}")
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(em, "bucket", fake_bucket)
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    monkeypatch.setattr(sys, "argv", ["x", str(tmp_path), "--only", "hrdps"])
    rc = em.main()
    return rc, capsys.readouterr().err


@pytest.fixture(autouse=True)
def _fresh_markers():
    DONE.clear()


def unreachable(cfg, cycle, resorts, deadline):
    raise nr.FetchError("https://dd.weather.gc.ca/f", "network", "timed out", attempts=4)


def good(cfg, cycle, resorts, deadline):
    return ["r1"], {"r1": (0, 50.0, -118.0)}, {None: {}}


def test_a_blip_does_not_fail_the_run_and_the_next_run_catches_up(monkeypatch, tmp_path, capsys):
    rc, err = run_main(monkeypatch, tmp_path, 5.1, unreachable, capsys)       # the 05:07 run on 2026-12-18
    assert rc == 0 and "retried every hour" in err and "hrdps-2026121800" in err, err
    rc, err = run_main(monkeypatch, tmp_path, 6.1, good, capsys)               # the 06:07 run
    assert rc == 0 and "CAUGHT UP" in err and "✓ hrdps-2026121800" in err
    assert "hrdps-2026121800" in DONE
    seen = []
    rc, err = run_main(monkeypatch, tmp_path, 7.1, lambda cfg, cycle, r, d: seen.append(cycle) or good(cfg, cycle, r, d), capsys)
    assert rc == 0 and seen == []     # already archived: nothing is fetched again


def test_a_lasting_outage_fails_with_specifics_before_the_datamart_deletes_the_cycle(monkeypatch, tmp_path, capsys):
    rc, err = run_main(monkeypatch, tmp_path, 17.0, unreachable, capsys)       # loud from 24 − 8 = 16 h
    assert rc == 1 and "✗ hrdps-2026121800: still not archived 17 h" in err and "source unreachable (network)" in err and "7 h left" in err
    assert "hrdps-2026121800" not in DONE           # not lost yet: no marker, tried again next hour


def test_a_cycle_that_never_completes_is_waited_for_then_fails(monkeypatch, tmp_path, capsys):
    def incomplete(cfg, cycle, resorts, deadline):
        raise FileNotFoundError("cycle not complete on the Datamart")
    rc, err = run_main(monkeypatch, tmp_path, 8.0, incomplete, capsys)
    assert rc == 0 and "not collectable yet" in err
    rc, err = run_main(monkeypatch, tmp_path, 17.0, incomplete, capsys)
    assert rc == 1 and "still not archived 17 h" in err


def timeout(cfg, cycle, resorts, deadline):
    raise TimeoutError("time limit")


def test_the_loss_is_recorded_once_at_the_last_chance_for_every_failure_class(monkeypatch, tmp_path, capsys):
    for h, collect in ((23.5, unreachable), (23.5, timeout), (23.5, lambda c, y, r, d: (_ for _ in ()).throw(FileNotFoundError("incomplete"))),
                       (23.5, lambda c, y, r, d: (_ for _ in ()).throw(RuntimeError("bad grid")))):
        DONE.clear()
        rc, err = run_main(monkeypatch, tmp_path, h, collect, capsys)
        assert rc == 1 and "LOST" in err and "recorded as a gap" in err, (collect, err)
        assert "hrdps-2026121800" in DONE
        rc, err = run_main(monkeypatch, tmp_path, h + 1, collect, capsys)         # next hour: already recorded, silent
        assert rc == 0 and "hrdps-2026121800" not in err


def forbidden(cfg, cycle, resorts, deadline):
    raise nr.FetchError("https://dd.weather.gc.ca/f", "4xx", "HTTP 403", 403)


def test_a_403_is_loud_every_hour_and_recorded_once_at_the_last_chance_even_at_48_h(monkeypatch, tmp_path, capsys):
    rc, err = run_main(monkeypatch, tmp_path, 12.0, forbidden, capsys)
    assert rc == 1 and "hrdps-2026121800" not in DONE                      # a real error: red, no loss recorded yet
    for h in (24.5, 48.5):
        DONE.clear()
        rc, err = run_main(monkeypatch, tmp_path, h, forbidden, capsys)
        assert rc == 1 and "LOST" in err and "hrdps-2026121800" in DONE, (h, err)
        rc, err = run_main(monkeypatch, tmp_path, h + 1, forbidden, capsys)   # next hour: recorded, silent
        assert rc == 0 and "hrdps-2026121800" not in err


def test_a_day_without_any_run_cannot_make_a_cycle_vanish(monkeypatch, tmp_path, capsys):
    # The scheduler skipped 24-48 h: the first run that sees the cycle is already past retention. It is tried and recorded once.
    rc, err = run_main(monkeypatch, tmp_path, 47.0, unreachable, capsys)
    assert rc == 1 and "hrdps-2026121800" in DONE and "LOST" in err
    rc, err = run_main(monkeypatch, tmp_path, 48.0, unreachable, capsys)
    assert rc == 0
    DONE.clear()
    rc, err = run_main(monkeypatch, tmp_path, 71.0, lambda c, y, r, d: (_ for _ in ()).throw(RuntimeError("bad")), capsys)   # still inside retention + margin
    assert rc == 1 and "hrdps-2026121800" in DONE


def test_a_cycle_cannot_age_out_of_the_candidate_list_unrecorded(monkeypatch, tmp_path, capsys):
    # The verifier's cases: a timeout at 23.5 h and again at 24.5 h used to exit 0 and drop the cycle with no record.
    rc, err = run_main(monkeypatch, tmp_path, 24.5, timeout, capsys)
    assert rc == 1 and "LOST" in err and "hrdps-2026121800" in DONE
    DONE.clear()
    rc, err = run_main(monkeypatch, tmp_path, 40.0, unreachable, capsys)          # a run skipped for a day: still caught and recorded
    assert rc == 1 and "hrdps-2026121800" in DONE


def test_a_slow_run_does_not_hide_a_cycle_near_deletion(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(em, "TIME_LIMIT_S", 0)       # every cycle is skipped for the run's time limit
    rc, err = run_main(monkeypatch, tmp_path, 20.0, good, capsys)
    assert rc == 1 and "time limit" in err and "hrdps-2026121800" not in DONE   # loud, not yet past retention: no marker
    rc, err = run_main(monkeypatch, tmp_path, 24.5, good, capsys)
    assert rc == 1 and "hrdps-2026121800" in DONE
    monkeypatch.setattr(em, "TIME_LIMIT_S", 0)
    DONE.clear()
    rc, err = run_main(monkeypatch, tmp_path, 8.0, good, capsys)                  # a young cycle skipped by the limit is only a wait
    assert rc == 0 and "run time limit reached" in err


def test_the_closest_to_deletion_goes_first(monkeypatch, tmp_path, capsys):
    order = []
    monkeypatch.setattr(sys, "argv", ["x", str(tmp_path), "--only", "hrdps"])
    FixedNow.fixed = datetime(2026, 12, 18, 17, tzinfo=timezone.utc)
    monkeypatch.setattr(em, "datetime", FixedNow)
    monkeypatch.setattr(em, "COLLECT", {**em.COLLECT, "hrdps": lambda c, y, r, d: order.append(y) or (_ for _ in ()).throw(FileNotFoundError("x"))})
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(em, "bucket", fake_bucket)
    DONE.clear()
    em.main()
    assert order[0] == min(order)                                                 # oldest (loud) first


def test_salvaged_gaps_fail_the_run_loudly(monkeypatch, tmp_path, capsys):
    def gappy(cfg, cycle, resorts, deadline):
        assert cfg["salvage"] is True
        em.GAPS[:] = ["precip@18h"]
        return good(cfg, cycle, resorts, deadline)
    rc, err = run_main(monkeypatch, tmp_path, 17.0, gappy, capsys)
    assert rc == 1 and "MISSING FILES" in err and "precip@18h" in err


def test_a_4xx_or_a_parser_error_fails_at_once_not_after_a_wait(monkeypatch, tmp_path, capsys):
    def forbidden(cfg, cycle, resorts, deadline):
        raise nr.FetchError("u", "4xx", "HTTP 403", 403)
    rc, err = run_main(monkeypatch, tmp_path, 6.0, forbidden, capsys)
    assert rc == 1 and "✗ hrdps-2026121800" in err

    def bad(cfg, cycle, resorts, deadline):
        raise RuntimeError("3 GRIB messages, expected 1")
    rc, err = run_main(monkeypatch, tmp_path, 6.0, bad, capsys)
    assert rc == 1


def test_loud_age_is_eight_hours_before_the_source_deletes():
    assert em.loud_after_h(em.MODELS["hrdps"]) == 16 and em.loud_after_h(em.MODELS["hrrr"]) == 64


if __name__ == "__main__":   # `python3 scripts/archive/test_net_retry.py` runs the tests instead of silently doing nothing
    sys.exit(pytest.main([__file__, "-q"]))
