# Unpinned installs in collectors that cannot be refetched (2026-12-21, for a later round)

Status: PROPOSAL ONLY. None of these workflows were edited (not in this round's ownership). Nothing here changes live behaviour.

## Why it matters

Each of these collectors reads a forecast cycle that is gone from the source within hours (NOMADS / AWS / dynamical.org keep only the newest days). The
install line runs first in the job. If `pip install` fails (PyPI blip, a bad new release, a yanked wheel), the step goes red and that cycle is lost for
good: there is nothing to rerun later. Today every one of these lines takes whatever PyPI serves that minute and has no retry. pip's own `--retries`
only covers dropped connections, not a 5xx from the index or a resolver failure.

## The exact install lines (from origin/main at afa5fad0, all `python-version: "3.12"`, ubuntu-latest)

| workflow | line | step name / line | unpinned |
|---|---|---|---|
| regional-eps.yml | `pip install eccodes eccodeslib numpy duckdb==2.0.0` | line 45 | eccodes, eccodeslib, numpy |
| extra-models.yml | `pip install eccodes eccodeslib numpy duckdb==2.0.0 pytest` | line 46 | eccodes, eccodeslib, numpy, pytest |
| nbm.yml | `pip install eccodes eccodeslib numpy duckdb==2.0.0` | line 38 | eccodes, eccodeslib, numpy |
| upper-air.yml | `pip install eccodes eccodeslib numpy duckdb==2.0.0 pytest` | line 45 | eccodes, eccodeslib, numpy, pytest |
| dynamical-ens.yml | `pip install dynamical-catalog numpy duckdb==2.0.0` | line 50 | dynamical-catalog, numpy (and its whole tree: icechunk, zarr, xarray, ...) |
| dynamical-history.yml | `pip install dynamical-catalog numpy duckdb==2.0.0` | line 32 | same |
| nohrsc.yml | `pip install netCDF4 numpy duckdb==2.0.0` | line 47 | netCDF4, numpy |

Correction to the brief: netCDF4 is installed only in nohrsc.yml (and imported only by scripts/archive/nohrsc.py). regional-eps.yml has no netCDF4.

Also unpinned and also not refetchable, spotted while reading (not in the brief): longrange.yml:34 (`dynamical-catalog numpy`), hrrr-backfill.yml:32,
nbm-backfill.yml:41, nbm-history-probe.yml:29 (eccodes set), era5-history.yml:42 (icechunk xarray zarr numcodecs pcodec numpy). duckdb is already pinned
everywhere (2.0.0).

## Proposed pin set: what the last green runs actually resolved (today, 2026-12-21)

Read from the "Successfully installed" lines of the newest green run of each workflow (regional-eps 50705342210, extra-models 50725795502,
nbm 50712039286, upper-air 50718919276, dynamical-ens 50712039318, dynamical-history 50725795455, nohrsc 50641654637). These are known-good together, not
"latest": a pin is only worth having if it is a set that has already run.

ecCodes family (regional-eps, extra-models, nbm, upper-air; identical in all four):

    eccodes==2.51.0
    eccodeslib==2.50.2.38
    eckitlib==2.5.1.38
    findlibs==0.1.5
    cffi==2.1.1
    pycparser==3.12
    attrs==26.1.0
    numpy==2.5.5
    duckdb==2.0.0
    pytest==9.2.0          # extra-models and upper-air only (python-tests.yml pins 9.1.1 for its own purpose; keep them separate)
    # also resolved in the pytest jobs: iniconfig==2.3.1 pluggy==1.7.0 packaging==26.4 pygments==2.21.0

eccodes and eccodeslib move together (the Python wheel needs the matching C library): bump both in one change and run `extra-models` /
`regional-eps` once by hand before the next scheduled cycle.

dynamical-catalog family (dynamical-ens, dynamical-history; identical):

    dynamical-catalog==1.1.1
    icechunk==2.5.0
    zarr==3.4.2
    xarray==2026.12.0
    numcodecs==0.17.1
    gribberish==1.13.0
    pandas==3.1.2
    numpy==2.5.5
    duckdb==2.0.0
    donfig==0.8.1.post1  google-crc32c==1.9.1  msgspec==0.23.0  packaging==26.4  python-dateutil==4.0.0  pyyaml==6.0.5  typing-extensions==4.16.0  tzdata==2026.6

nohrsc:

    netCDF4==1.7.6
    cftime==1.6.7
    certifi==2026.11.20
    numpy==2.5.5
    duckdb==2.0.0

Suggested shape: one constraints file per family (`scripts/ci/constraints-eccodes.txt`, `constraints-dynamical.txt`, `constraints-nohrsc.txt`) used as
`pip install -c <file> <the same names as today>`. Constraints pin the whole tree without changing which packages are requested, and a plain
`pip install` of an old line still works. Pinning only the top-level names (eccodes==, numpy==) is the minimum if the three files feel like too much.

## Proposed 3-try retry helper

`scripts/ci/pip-install-retry.sh` (new file; the workflows would call `bash scripts/ci/pip-install-retry.sh -c scripts/ci/constraints-eccodes.txt eccodes eccodeslib numpy duckdb==2.0.0`):

    #!/usr/bin/env bash
    # Three tries, pause 15 s then 30 s, loud at every step. A collector whose cycle cannot be refetched must not die on one PyPI blip.
    set -u
    for i in 1 2 3; do
      if pip install --disable-pip-version-check "$@"; then exit 0; fi
      echo "::warning::pip install failed (try $i of 3): $*"
      [ "$i" -lt 3 ] && sleep $(( i * 15 ))
    done
    echo "::error::pip install failed 3 times: $*. This collector's cycle cannot be refetched, so this run's data is lost."
    exit 1

Rules that go with it: the failure stays red (no `continue-on-error`), the existing failure alert of each workflow is untouched, and the retry is only
for the install step, never for the collection itself. A test under test/ should run the helper with a fake `pip` that fails twice then succeeds, and
once with a `pip` that always fails (expects exit 1 and the ::error line).

## Not done / unproven

- No pin file or helper was added to the repo; nothing was installed or run against PyPI beyond `pip index versions` to list releases.
- The pin set is today's resolution. Whether pinning changes any numbers is not expected (same versions the last runs used) but is unproven until each
  collector has run once with `-c`.
- A pin set needs an owner for bumps; suggestion: bump on the first of each month by hand, after one manual run per family.

## State of this round (2026-12-21, branch ops/reliability-r4)

Done and tested locally, details in the hand-back report: refit-blend alert; forecast.yml limits, commit-first order, main-only guard; blend metadata
retry + loud check job + check-job alert; promote-temps / promote-longrange / ensembles-om loud push and pipefail. HELD for review: the temps.yml change
(its push trigger lists temps.yml itself, so merging starts one live temperature build). The claude.ai doc "Tabulator — Open Issues & Questions" was not
updated: no Projects tool was available in this session.
