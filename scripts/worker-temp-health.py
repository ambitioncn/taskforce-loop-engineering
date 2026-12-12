#!/usr/bin/env python3
"""Operator preflight: verify the temp root really supports worker/test writes.
Uses the same Unix temp-root selection as Node, never silently falls back.
No quota changes, bulk scanning, cleanup of other files, or model calls.
"""
import argparse
import errno
import json
import os
import sqlite3
import tempfile
from pathlib import Path

PROBE_BYTES = 1024 * 1024

def check_temp_root(root):
    with tempfile.TemporaryDirectory(prefix="loop-temp-health-", dir=root) as name:
        folder = Path(name)
        target = folder / "write-probe"
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            data = b"x" * PROBE_BYTES
            written = 0
            while written < len(data):
                count = os.write(fd, data[written:])
                if not count:
                    raise OSError(errno.EIO, "temporary write made no progress")
                written += count
            os.fsync(fd)
        finally:
            os.close(fd)
        if target.stat().st_size != PROBE_BYTES:
            raise OSError(errno.EIO, "temporary write size mismatch")
        connection = sqlite3.connect(folder / "probe.sqlite")
        try:
            mode = connection.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            if mode != "wal":
                raise sqlite3.OperationalError("temporary SQLite WAL mode unavailable")
            connection.execute("CREATE TABLE probe(value INTEGER)")
            connection.execute("INSERT INTO probe VALUES(1)")
            connection.commit()
            if connection.execute("SELECT value FROM probe").fetchone() != (1,):
                raise sqlite3.OperationalError("temporary SQLite readback mismatch")
        finally:
            connection.close()
    return {"ok": True, "temp_root": str(root), "write_bytes": PROBE_BYTES,
            "fsync": True, "sqlite_wal_transaction": True, "cleaned": True}

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--temp-root", default=None)
    args = parser.parse_args(argv)
    root = args.temp_root or os.environ.get("TMPDIR") or os.environ.get("TMP") or os.environ.get("TEMP") or "/tmp"
    try:
        result = check_temp_root(root)
    except (OSError, sqlite3.Error) as error:
        number = getattr(error, "errno", None)
        result = {"ok": False, "temp_root": str(root), "error": str(error),
                  "errno": number, "error_name": errno.errorcode.get(number),
                  "action": "Repair temp storage/quota before dispatch; df free space alone is insufficient. Do not bypass permissions, raise quotas blindly, or retry the Worker."}
    print(json.dumps(result))
    return 0 if result["ok"] else 1

if __name__ == "__main__":
    raise SystemExit(main())
