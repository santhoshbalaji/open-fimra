import importlib.util
import io
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("public_ops", Path(__file__).with_name("public-ops.py"))
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)

OPENSSL = shutil.which("openssl")
PAYLOAD = b"PGDMP" + b"x" * (2 * 1024 * 1024)
FAKE_DB = """
import sys

dump_status, list_status = map(int, sys.argv[1:3])
command = sys.argv[6:]
if command[0] == "sh" and "pg_dump" in command[-1]:
    sys.stdout.buffer.write(b"PGDMP" + b"x" * (2 * 1024 * 1024))
    sys.exit(dump_status)
if command == ["pg_restore", "--list"]:
    if sys.stdin.buffer.read(5) == b"PGDMP":
        sys.exit(list_status)
sys.exit(99)
"""


class PublicOpsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.directory = self.root / "backups"
        self.directory.mkdir()

    def write_dump(self, stamp, suffix, payload=b"test dump"):
        path = self.directory / f"fire-map-{stamp.strftime(ops.DUMP_STAMP)}{suffix}"
        path.write_bytes(payload)
        return path

    def test_retention_across_formats(self):
        today = datetime(2026, 1, 21, 12, tzinfo=timezone.utc)
        for flags, offsets in (
            ([], {*range(14), 17, 24, 31, 38, 45}),
            (["--keep-daily", "3", "--keep-weekly", "2"], {0, 1, 2, 3}),
        ):
            with self.subTest(flags=flags):
                dumps = [
                    self.write_dump(today - timedelta(days=offset), ".dump" if offset % 2 else ".dump.enc")
                    for offset in range(60)
                ]
                self.write_dump(today, ".dump")
                self.write_dump(today - timedelta(hours=1), ".dump.enc")
                partial = self.write_dump(today, ".dump.enc.partial")
                foreign = self.directory / "fire-map-20260121T000000.1Z.dump"
                foreign.touch()

                env_file = self.root / "public.env"
                env_file.touch()
                argv = ["public-ops.py", "--env-file", str(env_file), "--backup-dir", str(self.directory),
                        *flags, "backup"]
                with patch.object(sys, "argv", argv), patch.object(ops, "backup") as backup, \
                        patch.object(ops.os, "umask"), patch.object(ops.signal, "signal"):
                    self.assertEqual(ops.main(), 0)
                args = backup.call_args.args[0]
                ops.prune(ops.backups(self.directory), args.keep_daily, args.keep_weekly)
                self.assertEqual(set(self.directory.iterdir()), {dumps[n] for n in offsets} | {partial, foreign})

    def backup_args(self, key_file=None):
        return SimpleNamespace(backup_dir=self.directory, keep_daily=3, keep_weekly=2,
                               openssl=OPENSSL, encrypt_key_file=key_file,
                               project="test", env_file=self.root / "public.env")

    def fake_db(self, dump_status=0, list_status=0):
        return patch.object(ops, "compose",
                            return_value=[sys.executable, "-c", FAKE_DB, str(dump_status), str(list_status)])

    def test_plaintext_backup_without_key(self):
        with self.fake_db(), redirect_stdout(io.StringIO()):
            ops.backup(self.backup_args())
        [(_, dump)] = ops.backups(self.directory)
        self.assertEqual(dump.suffix, ".dump")
        self.assertEqual(dump.read_bytes(), PAYLOAD)

    @unittest.skipUnless(OPENSSL, "OpenSSL executable unavailable")
    def test_encrypted_backup_round_trip(self):
        key_file = self.root / "test.key"
        key_file.write_bytes(b"disposable test passphrase\n")
        with self.fake_db(), redirect_stdout(io.StringIO()):
            ops.backup(self.backup_args(key_file))
        [(_, dump)] = ops.backups(self.directory)
        self.assertTrue(dump.name.endswith(".dump.enc"))
        self.assertEqual(set(self.directory.iterdir()), {dump, self.directory / ".backup.lock"})
        with dump.open("rb") as stream:
            self.assertEqual(stream.read(8), b"Salted__")
        result = subprocess.run(
            [OPENSSL, "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "200000",
             "-salt", "-pass", f"file:{key_file}", "-in", str(dump)],
            capture_output=True, check=True,
        )
        self.assertEqual(result.stdout, PAYLOAD)

        run = ops.run

        def run_without_docker(command, step, **kwargs):
            if step == "restore newest backup":
                self.assertEqual(command[:3], ["docker", "exec", "-i"])
                self.assertEqual(command[4:6], ["pg_restore", "--exit-on-error"])
                output = run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())"],
                             step, **kwargs)
                self.assertEqual(output, PAYLOAD)
                return output
            return {
                "find public-db": b"0" * 12,
                "find PostGIS image": b"sha256:" + b"0" * 64,
                "check restored row counts": b"1|0|1|1|1|1",
            }.get(step, b"")

        with patch.object(ops, "run", side_effect=run_without_docker) as mocked_run, redirect_stdout(io.StringIO()):
            ops.restore_test(self.backup_args(key_file))
        self.assertIn("restore newest backup", [call.args[1] for call in mocked_run.call_args_list])

    @unittest.skipUnless(OPENSSL, "OpenSSL executable unavailable")
    def test_failed_pipeline_discards_partial(self):
        key_file = self.root / "test.key"
        key_file.write_bytes(b"disposable test passphrase\n")
        for dump_status, list_status, key, step in (
            (6, 0, key_file, "pg_dump failed"),
            (0, 0, self.root / "absent.key", "encrypt backup failed"),
            (0, 7, key_file, "pg_restore --list failed"),
        ):
            with self.subTest(step=step), self.fake_db(dump_status, list_status):
                with self.assertRaisesRegex(ops.CheckError, step):
                    ops.backup(self.backup_args(key))
                self.assertEqual(list(self.directory.iterdir()), [self.directory / ".backup.lock"])

    def test_restore_test_selects_newest_completed_dump(self):
        stamp = datetime(2026, 1, 21, tzinfo=timezone.utc)
        for older, newer in ((".dump", ".dump.enc"), (".dump.enc", ".dump")):
            with self.subTest(newer=newer):
                self.write_dump(stamp, older, b"older")
                latest = self.write_dump(stamp + timedelta(seconds=1), newer, b"newer")
                self.write_dump(stamp + timedelta(seconds=2), ".dump.enc.partial")
                with patch.object(ops, "restore_dump") as restore:
                    restore.side_effect = lambda args, name, stream: self.assertEqual(stream.read(), b"newer")
                    args = self.backup_args()
                    ops.restore_test(args)
                    self.assertEqual(restore.call_args.args[:2], (args, latest.name))
                latest.unlink()

    def test_encrypted_restore_requires_key_before_starting_docker(self):
        with patch.object(ops, "run") as run:
            with self.assertRaisesRegex(ops.CheckError, "requires --encrypt-key-file"):
                ops.restore_dump(self.backup_args(), "test.dump.enc", io.BytesIO())
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
