"""The private bucket, or a folder standing in for it in tests. Only list, get and put; any failure stops the run.

    Store("s3://<bucket>")   aws CLI against R2 (needs R2_ACCOUNT_ID and the AWS_* keys in the environment)
    Store("/some/folder")    the same keys as files
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


def fail(msg: str):
    print(f"REFUSED: {msg}", file=sys.stderr)
    raise SystemExit(2)


class Store:
    def __init__(self, url: str):
        self.url = url
        self.bucket = url[len("s3://"):].strip("/") if url.startswith("s3://") else None
        if self.bucket is None:
            self.root = Path(url).resolve()
        elif not self.bucket or "/" in self.bucket:
            fail("give the bucket as s3://<bucket>, without a path")
        elif not os.environ.get("R2_ACCOUNT_ID"):
            fail("R2_ACCOUNT_ID is not set")

    def _aws(self, what: str, *args: str) -> str:
        endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
        r = subprocess.run(["aws", "s3api", *args, "--bucket", self.bucket, "--endpoint-url", endpoint, "--output", "json"],
                           capture_output=True, text=True)
        if r.returncode:
            print(r.stderr, file=sys.stderr)  # the public log never shows this line (weekly.py quiet)
            fail(f"R2 {what} failed (aws exit {r.returncode})")
        return r.stdout

    def list(self, prefix: str) -> list[str]:
        """Every key under the prefix (the CLI follows all pages itself)."""
        if self.bucket is None:
            return sorted(k for f in self.root.rglob("*") if f.is_file() and (k := f.relative_to(self.root).as_posix()).startswith(prefix))
        out = self._aws(f"list of {prefix}", "list-objects-v2", "--prefix", prefix, "--query", "Contents[].Key").strip()
        return sorted((json.loads(out) if out else None) or [])

    def get(self, key: str, dest: Path) -> Path:
        dest.parent.mkdir(parents=True, exist_ok=True)
        if self.bucket is None:
            if not (self.root / key).is_file():
                fail(f"R2 read of {key} failed")
            shutil.copyfile(self.root / key, dest)
        else:
            self._aws(f"read of {key}", "get-object", "--key", key, str(dest))
        return dest

    def get_runs(self, keys: list[str], dest: Path) -> dict[str, Path]:
        """Many small runs/<yyyy-mm-...>.json records at once (the CLI copies in parallel). Every key asked for must arrive."""
        dest.mkdir(parents=True, exist_ok=True)
        if self.bucket is None:
            return {k: self.get(k, dest / k.rsplit("/", 1)[1]) for k in keys}
        include = [x for m in sorted({k.rsplit("/", 1)[1][:7] for k in keys}) for x in ("--include", f"{m}*")]
        endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
        r = subprocess.run(["aws", "s3", "cp", f"s3://{self.bucket}/runs/", str(dest), "--recursive", "--only-show-errors",
                            "--exclude", "*", *include, "--endpoint-url", endpoint], capture_output=True, text=True)
        got = {k: dest / k.rsplit("/", 1)[1] for k in keys}
        if r.returncode or not all(f.is_file() for f in got.values()):
            print(r.stderr, file=sys.stderr)
            fail(f"R2 read of runs/ failed or was partial (aws exit {r.returncode})")
        return got

    def put_new(self, key: str, src: Path) -> None:
        """Write a key that must not exist yet. An existing one stops the run."""
        if self.bucket is None:
            target = self.root / key
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                with target.open("xb") as f:
                    f.write(src.read_bytes())
            except FileExistsError:
                fail(f"{key} already exists; a record is never overwritten")
        else:
            self._aws(f"write of {key} (it must not exist yet)", "put-object", "--key", key, "--body", str(src), "--if-none-match", "*")
