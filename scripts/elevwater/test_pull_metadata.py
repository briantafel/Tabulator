"""The station-list pull on made-up replies (no network): the output is what freeze_lists.py reads, and no reading gets through."""
import json

import pytest

import freeze_lists as F
import pull_metadata as P


def fake(url, body=None):
    if "awdbRestApi" in url:
        triplets = url.split("stationTriplets=")[1].split("&")[0]
        if "returnStationElements" not in url:
            assert triplets == "*:*:SNTL"
            return json.dumps([{"stationTriplet": f"{n}:{st}:SNTL"} for st in P.STATES + ["AK"] for n in (1, 2)])
        ids = triplets.split(",")
        assert len(ids) <= P.BATCH and "*" not in triplets
        return json.dumps([{"stationTriplet": t, "name": f"s{t[0]}", "latitude": 43.6 + int(t[0]) / 100, "longitude": -110.8,
                            "elevation": 6500 + int(t[0]) * 1500, "beginDate": "1980-10-01 00:00", "endDate": "2100-01-01 00:00",
                            "dataTimeZone": -8, "somethingNew": 1,
                            "stationElements": [{"elementCode": e, "storedUnitCode": "in", "newKey": 1} for e in ("PREC", "WTEQ")]} for t in ids])
    if "cocorahs" in url:
        st = url.split("State=")[1][:2]
        return f"StationNumber,StationName,Latitude,Longitude,Elevation,StationStatus\n{st}-AA-1,Town,43.59,-110.83,6000,Closed\n{st}-AA-2,NoHeight,43.6,-110.8,0,Reporting\n"
    return json.dumps({"meta": [{"name": "Coop", "sids": ["486428 2", "X 7"], "ll": [-110.82, 43.6], "elev": 6200, "state": "WY"}]})


def test_output_is_what_the_picker_reads(tmp_path, monkeypatch):
    monkeypatch.setattr(P.time, "sleep", lambda s: None)
    out, store = tmp_path / "o", tmp_path / "store"
    store.mkdir()
    P.main(["--out", str(out), "--store", str(store)], get=fake)
    st, b = (json.loads((out / n).read_text()) for n in ("stations.json", "boards.json"))
    assert all(set(s) <= F.SNOTEL_KEYS and set(e) <= F.ELEMENT_KEYS for s in st for e in s["stationElements"])
    assert all(set(x) == F.BOARD_KEYS for x in b)
    assert {x["id"] for x in b} >= {"WY-AA-1", "coop:486428"}
    doc = F.build(st, b)                                    # the picker accepts both files as they are
    assert doc["counts"]["stations"] > 0
    assert not any(x["stationTriplet"].split(":")[1] == "AK" for x in st)     # outside the ten states
    # a second run takes the saved copy and asks nobody
    P.main(["--out", str(tmp_path / "again"), "--store", str(store)], get=lambda *a: pytest.fail("a source was asked"))
    assert (tmp_path / "again" / "boards.json").read_bytes() == (out / "boards.json").read_bytes()


def test_readings_stop_the_pull():
    def bad(url, body=None):
        return json.dumps([{"stationTriplet": "1:CA:SNTL", "data": [1]}])
    with pytest.raises(SystemExit, match="station lists only"):
        P.snotel(bad)


def test_a_refused_batch_keeps_the_earlier_ones(tmp_path):
    store = tmp_path / "store"
    store.mkdir()
    asked = []

    def stops(url, body=None):
        if "returnStationElements" in url and len(asked) == 3:
            raise P.Failed("HTTP 403")
        if "returnStationElements" in url:
            asked.append(url)
        return fake(url, body)

    with pytest.raises(SystemExit):
        P.snotel(stops, pause=lambda: None, keep=P.Parts(P.Store(str(store))))
    again = []
    rows = P.snotel(lambda url, body=None: again.append(url) or fake(url, body), pause=lambda: None, keep=P.Parts(P.Store(str(store))))
    assert len(rows) == 2 * len(P.STATES) and not set(asked) & set(again)
