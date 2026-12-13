import contextlib
import errno
import importlib.util
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location(
    "guard", str(Path(__file__).with_name("worker-temp-health.py")))
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix="loop-temp-health-test-")
        self.addCleanup(self.folder.cleanup)

    def invoke(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = guard.main(["--temp-root", self.folder.name])
        return code, json.loads(output.getvalue())

    def test_success_and_cleanup(self):
        code, data = self.invoke()
        self.assertEqual(code, 0)
        self.assertTrue(data["sqlite_wal_transaction"])
        self.assertEqual(list(Path(self.folder.name).iterdir()), [])

    def test_quota_exhausted_fails_and_cleans(self):
        with patch.object(guard.os, "write", side_effect=OSError(
                errno.EDQUOT, "Disk quota exceeded")):
            code, data = self.invoke()
        self.assertEqual(code, 1)
        self.assertEqual(data["error_name"], "EDQUOT")
        self.assertEqual(list(Path(self.folder.name).iterdir()), [])

    def test_disk_full_fails(self):
        with patch.object(guard.os, "write", side_effect=OSError(
                errno.ENOSPC, "No space left")):
            code, data = self.invoke()
        self.assertEqual(code, 1)
        self.assertEqual(data["error_name"], "ENOSPC")

    def test_fsync_error_fails(self):
        with patch.object(guard.os, "fsync", side_effect=OSError(
                errno.EIO, "I/O error")):
            code, data = self.invoke()
        self.assertEqual(code, 1)
        self.assertEqual(data["error_name"], "EIO")

    def test_sqlite_error_fails(self):
        with patch.object(guard.sqlite3, "connect", side_effect=(
                sqlite3.OperationalError("disk I/O error"))):
            code, data = self.invoke()
        self.assertEqual(code, 1)
        self.assertFalse(data["ok"])

    def test_missing_root_does_not_fallback(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = guard.main(["--temp-root", self.folder.name + "/absent"])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(output.getvalue())["error_name"], "ENOENT")


if __name__ == "__main__":
    unittest.main()
