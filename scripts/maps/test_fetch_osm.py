#!/usr/bin/env python3
"""fetch_osm.py: a truncated or corrupt OpenSkiMap download is never kept, retries recover, and exhaustion fails loudly.
    python3 scripts/maps/test_fetch_osm.py"""
import contextlib
import http.server
import io
import json
import sys
import tempfile
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import fetch_osm as fo  # noqa: E402

GOOD = json.dumps({"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {"id": str(i)}, "geometry": None} for i in range(50)]}).encode()
plan = {}        # path -> list of bodies served in order (last repeats)
hits = {}


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p = self.path.split("?")[0]
        hits[p] = hits.get(p, 0) + 1
        bodies = plan[p]
        body = bodies[min(hits[p] - 1, len(bodies) - 1)]
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{srv.server_address[1]}"
noop = lambda s: None  # noqa: E731
quiet = lambda *a: None  # noqa: E731

with tempfile.TemporaryDirectory() as t:
    # truncated mid-number (exactly what broke the 2026-12-17 run), then a good copy: recovered on try 2
    plan["/lifts.geojson"] = [GOOD[:len(GOOD) // 2], GOOD]
    n, _ = fo.fetch_one("lifts", t, 5, base, noop, quiet)
    assert n == 50 and hits["/lifts.geojson"] == 2, hits
    assert (Path(t) / "lifts.geojson").read_bytes() == GOOD

    # cut inside a number so the parser reports "malformed number"
    cut = b'{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"a":1.},"geometry":null}]}'
    plan["/runs.geojson"] = [cut]
    try:
        fo.fetch_one("runs", t, 3, base, noop, quiet)
        raise SystemExit("a corrupt file must not be accepted")
    except fo.BadDownload as ex:
        assert "3 tries" in str(ex) and "runs" in str(ex), ex
    assert not (Path(t) / "runs.geojson").exists(), "a bad file must be deleted, not left for a resort to read"
    assert hits["/runs.geojson"] == 3

    # empty collection is not "complete data"
    plan["/ski_areas.geojson"] = [b'{"type":"FeatureCollection","features":[]}']
    try:
        fo.fetch_one("ski_areas", t, 2, base, noop, quiet)
        raise SystemExit("an empty export must be rejected")
    except fo.BadDownload as ex:
        assert "no features" in str(ex)

    # CLI: one bad export -> exit 1; all good -> 0
    plan.update({"/ski_areas.geojson": [GOOD], "/lifts.geojson": [GOOD], "/runs.geojson": [cut]})
    hits.clear()
    # the failure output is captured: printed raw, its "::error::" line would be read by Actions as a real annotation on a green run
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        assert fo.main([t, "--tries", "1", "--base", base]) == 1
    assert "::error::OpenSkiMap download failed" in out.getvalue(), out.getvalue()
    plan["/runs.geojson"] = [GOOD]
    assert fo.main([t, "--tries", "1", "--base", base]) == 0
srv.shutdown()
print("fetch_osm tests passed")
