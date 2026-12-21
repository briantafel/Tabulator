"""Where test_terrain_pilot.py writes its files. Kept in its own tiny module (stdlib only) so it can be tested without rasterio/bpy.

2026-12-20: the test took the first non-dash word of sys.argv as its folder, so `pytest -q -p no:cacheprovider`, `pytest -k x` or
`pytest -q scripts/maps` wrote into tracked folders or made odd folders in the repo root. Now sys.argv is never read: a fresh temp
folder every time, unless TERRAIN_PILOT_WORKDIR names one AND the file is run as a plain script (never under pytest)."""
import os, sys, tempfile
from pathlib import Path

ENV_VAR = "TERRAIN_PILOT_WORKDIR"


def under_pytest(modules=None):
    return "pytest" in (sys.modules if modules is None else modules)


def pick_workdir(env=None, pytest_running=None, mkdtemp=tempfile.mkdtemp):
    env = os.environ if env is None else env
    pytest_running = under_pytest() if pytest_running is None else pytest_running
    explicit = env.get(ENV_VAR, "").strip()
    work = Path(explicit) if explicit and not pytest_running else Path(mkdtemp(prefix="pilot-test-"))
    work.mkdir(parents=True, exist_ok=True)
    return work
