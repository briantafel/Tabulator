"""Bounded HTTP GET for flaky public servers (MSC Datamart): per-request timeout, retries with exponential backoff and
jitter, a cap on total time per request, and a clear kind for every failure.

    fetch_bytes(url, headers=None, policy=Policy()) -> bytes
    raises FetchError(kind=...) with kind one of
        "network"  no HTTP answer: timeout, DNS, reset, TLS          (transient: retried)
        "5xx"      server error                                      (transient: retried)
        "429"      slow down; Retry-After is honoured, capped        (transient: retried)
        "408"      request timeout                                   (transient: retried)
        "404"      not there (yet): never retried here, the caller decides
        "4xx"      any other client error: a bug or a permission, never retried
        "size-mismatch"  the bytes received are not the size the server stated for the file (never used)
        "breaker"  too many files already failed in this cycle: not even tried

Nothing here ever returns partial or substitute bytes: a file is whole or an error. Missing is never zero.
Added 2026-12-18 after hrdps-2026121800 timed out twice (claude/state-2026-12-18-eccc-resilience.md).
"""
from __future__ import annotations

import random
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

TRANSIENT = {"network", "5xx", "429", "408", "breaker", "size-mismatch"}


class FetchError(RuntimeError):
    def __init__(self, url: str, kind: str, detail: str, status: int | None = None, attempts: int = 1):
        super().__init__(f"{url}: {kind} after {attempts} attempt(s): {detail}")
        self.url, self.kind, self.detail, self.status, self.attempts = url, kind, detail, status, attempts

    @property
    def transient(self) -> bool:
        return self.kind in TRANSIENT


@dataclass(frozen=True)
class Policy:
    timeout: float = 30.0       # per request, seconds
    tries: int = 4              # attempts, including the first
    base: float = 2.0           # backoff: base * 2**(attempt-1) + jitter
    cap: float = 30.0           # longest single sleep
    max_total: float = 150.0    # give up when the next attempt could not finish inside this
    ua: str = "tabulator-archive/1.0 (+https://github.com/briantafel/tabulator)"


class Breaker:
    """Counts files that used up all their retries on transient errors. Once `limit` have, further fetches fail at once
    (kind "breaker") so a stalled server costs minutes, not the run's whole time limit. 404s do not count."""

    def __init__(self, limit: int = 6):
        self.limit, self.n, self._lock = limit, 0, threading.Lock()

    def record(self) -> None:
        with self._lock:
            self.n += 1

    @property
    def tripped(self) -> bool:
        return self.n >= self.limit


def _classify(e: Exception) -> tuple[str, int | None, str, float | None]:
    if isinstance(e, urllib.error.HTTPError):
        retry_after = None
        try:
            retry_after = float(e.headers.get("Retry-After")) if e.headers and e.headers.get("Retry-After") else None
        except (TypeError, ValueError):
            pass
        c = e.code
        kind = "404" if c == 404 else "429" if c == 429 else "408" if c == 408 else "5xx" if c >= 500 else "4xx"
        return kind, c, f"HTTP {c} {e.reason}", retry_after
    return "network", None, f"{type(e).__name__}: {getattr(e, 'reason', e)}", None


def fetch_bytes(url: str, headers: dict | None = None, policy: Policy = Policy(), breaker: Breaker | None = None,
                *, stats: dict | None = None, meta: dict | None = None, head_only: bool = False, opener=urllib.request.urlopen, sleep=time.sleep, rand=random.random,
                clock=time.monotonic) -> bytes:
    if breaker and breaker.tripped:
        raise FetchError(url, "breaker", f"{breaker.n} files in this cycle already failed; not trying more", attempts=0)
    t0, last = clock(), None
    for attempt in range(1, policy.tries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": policy.ua, **(headers or {})})
            with opener(req, timeout=policy.timeout) as r:
                data = b"" if head_only else r.read()   # head_only: headers only, the body is dropped unread (a probe whose Range was ignored must not download the file)
                if meta is not None:   # what the server said about this file, for callers that verify sizes
                    meta.update(status=r.status, content_range=r.headers.get("Content-Range"), content_length=r.headers.get("Content-Length"), etag=r.headers.get("ETag"))
            if stats is not None and attempt > 1:
                stats["recovered"] = stats.get("recovered", 0) + 1  # failed at least once, then served
            return data
        except Exception as e:  # noqa: BLE001 - classified below, never swallowed
            kind, status, detail, retry_after = _classify(e)
            last = FetchError(url, kind, detail, status, attempt)
            if kind not in TRANSIENT:
                raise last
            if attempt == policy.tries:
                break
            wait = min(policy.cap, retry_after if retry_after is not None else policy.base * 2 ** (attempt - 1)) + rand() * policy.base
            if clock() - t0 + wait + policy.timeout > policy.max_total:
                break
            if stats is not None:
                stats["retries"] = stats.get("retries", 0) + 1
                stats[last.kind] = stats.get(last.kind, 0) + 1
            sleep(wait)
    if stats is not None:
        stats["gave_up"] = stats.get("gave_up", 0) + 1
    if breaker:
        breaker.record()
    raise last
