import count_winters as C


def st(begin, end=None):
    return {"stationElements": [{"elementCode": "PREC", "durationName": "DAILY", "beginDate": begin, "endDate": end}]}


def test_a_winter_counts_only_when_the_record_spans_it():
    assert C.winters(st("2006-10-01 00:00"), C.STAGE_A) == set(range(2006, 2014))
    assert C.winters(st("2006-12-01", "2008-04-29"), C.STAGE_A) == set()
    assert C.winters({"stationElements": [{"elementCode": "WTEQ", "durationName": "DAILY", "beginDate": "1990-01-01"}]}, C.STAGE_A) == set()


def test_three_couples_must_share_no_station():
    assert C.three_apart([("a", "b", 0), ("c", "d", 0), ("e", "f", 0)])
    assert not C.three_apart([("a", "b", 0), ("c", "d", 0), ("a", "e", 0), ("c", "f", 0)])
