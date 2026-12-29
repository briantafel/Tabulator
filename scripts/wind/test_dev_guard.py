from datetime import datetime, timedelta, timezone

import dev_guard as g

THIS, PAST = datetime(2027, 2, 1, tzinfo=timezone.utc), datetime(2026, 2, 1, tzinfo=timezone.utc)


def test_all_fifteen_locked_stations_are_refused_from_november_under_every_name():
    assert len(g.locked_stations()) == 15
    for s in g.locked_stations():
        for name in (s["id"], "nws:" + s["id"], "iem:" + s["id"]) + ((s["id"][1:],) if s["id"].startswith("K") else ()):
            assert not g.allowed(name, s["lat"], s["lon"], THIS), name
            assert not g.allowed(name, 45.0, -100.0, THIS), name       # a wrong position does not open it
            assert g.allowed(name, s["lat"], s["lon"], PAST), name
    s = g.locked_stations()[0]
    assert not g.allowed(s["id"], s["lat"], s["lon"], g.LOCK_FROM)
    assert g.allowed(s["id"], s["lat"], s["lon"], g.LOCK_FROM - timedelta(minutes=1))


def test_neighbours_within_2_km_are_refused_this_winter():
    for name, lat, lon in (("nws:MTH12", 37.6311, -119.0332), ("nws:AMB", 40.5677, -111.6374), ("nws:OGP", 41.2, -111.881)):
        assert not g.allowed(name, lat, lon, THIS) and g.allowed(name, lat, lon, PAST), name
    assert g.allowed("nws:BIGMS", 48.5025, -114.3421, THIS)
    assert g.allowed("nws:IFF", 40.595, -111.6519, THIS)


def test_held_stations_are_never_read_and_an_unknown_position_is_refused_this_winter():
    for name in ("iem:KMYP", "MYP", "nws:KLXV", "rwis:CO057"):
        assert not g.allowed(name, 39.0, -106.0, PAST), name
    assert not g.allowed("nws:ANY", None, None, THIS) and g.allowed("nws:ANY", None, None, PAST)
