"""Offline diagnostics tests use inert files and deliberately sensitive fixtures."""

import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py_modules"))

import trainerdeck_diagnostics as diagnostics


class DiagnosticsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.settings = self.root / "secret-user"
        self.assets = self.root / "assets"
        self.runtime = self.root / "runtime"
        for directory in (self.settings, self.assets, self.runtime):
            directory.mkdir()
        for name in ("Mono.Cecil.dll", "TrainerDeckBridgeLauncher.exe"):
            (self.assets / name).write_text("inert test fixture", encoding="utf-8")
        self.status = {
            "version": "0.9.4", "python_version": "3.12.14", "core_ready": True, "runtime_ready": True,
            "core_error": "/home/secret-user/failure", "runtime_dir": "/home/secret-user/private",
        }

    def collect(self, **kwargs):
        return diagnostics.collect_diagnostics(self.status, self.settings, self.runtime, self.assets, **kwargs)

    def test_permissions_and_assets_are_read_only_indicators(self):
        report = self.collect()
        self.assertEqual(report["status"], "idle")
        self.assertTrue(report["settings_writable"])
        self.assertTrue(report["runtime_writable"])
        self.assertTrue(report["bridge_assets_ready"])
        self.assertIsNone(report["trainer_writable"])
        self.assertIsNone(report["game_available"])
        self.assertIsNone(report["bindings"])
        self.assertIsNone(report["pending_bindings"])
        self.assertEqual(list(self.settings.iterdir()), [])
        self.assertEqual(list(self.runtime.iterdir()), [])
        (self.assets / "Mono.Cecil.dll").write_bytes(b"")
        missing = self.root / "missing"
        report = self.collect(trainer_root=missing, bindings=[])
        self.assertFalse(report["bridge_assets_ready"])
        self.assertFalse(report["trainer_writable"])
        self.assertFalse(missing.exists())
        self.assertEqual(report["bindings"], 0)
        with patch.object(diagnostics.os, "access", side_effect=PermissionError("secret-user")):
            report = self.collect(trainer_root=self.root)
        for field in ("settings_writable", "runtime_writable", "trainer_writable", "bridge_assets_ready"):
            self.assertIs(report[field], False)

    def test_allowlisted_counts_only(self):
        report = self.collect(
            trainer_root=self.root,
            snapshot={
                "status": "connected", "connected": True, "game_available": True,
                "bridge_version": "0.8.6", "capabilities": ["selection_snapshot_v2", "secret-marker"],
                "message": "secret-error", "session_id": "secret-session", "token": "secret-token",
                "app_id": 123456, "trainer_sha256": "f" * 64,
                "options": [
                    {"kind": "select", "choice_status": "partial", "choices": ["secret-location"]},
                    {"kind": "select", "choice_status": "unavailable", "value": "secret-input"},
                    {"kind": "select", "labels": {"en": "secret-option"}},
                    {"kind": "unknown", "pending": True, "action_pending": True},
                    {"kind": "toggle", "value_pending": True},
                ],
            },
            bindings=[
                {"active": True, "pending_confirmation": True, "applied_launch_options": "secret-env"},
                {"active": False, "pending_confirmation": True, "title": "secret-title"},
                {"active": True, "shortcut_exe": "secret-exe"},
            ],
        )
        self.assertEqual(report, {
            "schema_version": 1, "plugin_version": "0.9.4", "python_version": "3.12.14",
            "core_ready": True, "runtime_ready": True, "settings_writable": True, "runtime_writable": True,
            "trainer_writable": True, "bridge_assets_ready": True, "bindings": 2, "pending_bindings": 1,
            "status": "connected", "connected": True, "game_available": True, "bridge_version": "0.8.6",
            "selection_snapshot_v2": True, "guarded_commands": False,
            "options": 5, "unknown_options": 1, "pending_commands": 2,
            "choice_issues": 2,
        })
        self.assertNotIn("secret", json.dumps(report))

    def test_guarded_commands_requires_both_capabilities(self):
        features = ["selection_source_v1", "queued_command_guard_v1"]
        self.assertTrue(self.collect(snapshot={"capabilities": features})["guarded_commands"])
        for single in features:
            self.assertFalse(self.collect(snapshot={"capabilities": [single]})["guarded_commands"])

    def test_release_candidate_version_survives_redaction(self):
        self.status.update(version="1.0.0-rc.1")
        self.assertEqual(self.collect()["plugin_version"], "1.0.0-rc.1")

    def test_malformed_runtime_and_versions_are_never_echoed(self):
        self.status.update(version="0.9.4/secret-user", python_version="10.0.0.1", runtime_ready="yes")
        report = self.collect(snapshot={
            "status": ["secret"], "connected": 1, "game_available": "secret", "bridge_version": "1.2.3\nsecret",
            "options": ["secret", None], "capabilities": "selection_snapshot_v2",
        }, bindings=["secret"])
        self.assertEqual(report["status"], "unknown")
        self.assertIsNone(report["bindings"])
        self.assertEqual(report["options"], 0)
        self.assertFalse(report["connected"])
        self.assertFalse(report["selection_snapshot_v2"])
        self.assertFalse(report["runtime_ready"])
        self.assertIsNone(report["game_available"])
        for key in ("plugin_version", "python_version", "bridge_version"):
            self.assertEqual(report[key], "")

    def test_export_refilters_fields_and_uses_private_unique_files(self):
        clean = self.collect()
        dirty = {**clean, "schema_version": "secret", "plugin_version": "secret",
                 "choices": ["secret"], "unknown_options": "secret", "path": str(self.settings)}
        first = Path(diagnostics.export_diagnostics(self.settings, dirty))
        second = Path(diagnostics.export_diagnostics(self.settings, clean))
        self.assertNotEqual(first, second)
        self.assertEqual(first.parent, self.settings / "diagnostics")
        self.assertEqual(first.suffix, ".json")
        self.assertEqual(json.loads(first.read_text(encoding="utf-8")), {**clean, "plugin_version": ""})
        self.assertEqual(json.loads(second.read_text(encoding="utf-8")), clean)
        self.assertNotIn("secret", first.read_text(encoding="utf-8"))
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(first.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(first.parent.stat().st_mode), 0o700)

    def test_existing_file_and_failed_exports_do_not_disclose_paths(self):
        occupied = self.settings / "diagnostics"
        occupied.write_text("untouched", encoding="utf-8")
        with self.assertRaises(OSError) as caught:
            diagnostics.export_diagnostics(self.settings, self.collect())
        self.assertNotIn("secret-user", str(caught.exception))
        self.assertEqual(occupied.read_text(encoding="utf-8"), "untouched")
        with self.assertRaises(OSError):
            diagnostics.export_diagnostics(".", self.collect())

    def test_export_rejects_redirected_diagnostics_directory(self):
        link = self.settings / "diagnostics"
        try:
            link.symlink_to(self.runtime, target_is_directory=True)
        except OSError:
            self.skipTest("Directory symlinks are unavailable on this host")
        with self.assertRaises(OSError):
            diagnostics.export_diagnostics(self.settings, self.collect())
        self.assertEqual(list(self.runtime.iterdir()), [])

    def test_link_guard_before_file_creation_even_without_windows_symlink_privileges(self):
        with patch.object(Path, "is_symlink", return_value=True):
            with self.assertRaises(OSError):
                diagnostics.export_diagnostics(self.settings, self.collect())
        self.assertEqual(list((self.settings / "diagnostics").glob("*.json")), [])

    def test_existing_report_cannot_be_overwritten_on_a_name_collision(self):
        with patch.object(diagnostics.os, "urandom", return_value=b"abcdef"), \
                patch.object(diagnostics, "datetime") as clock:
            clock.now.return_value.strftime.return_value = "20261216T010101Z"
            path = Path(diagnostics.export_diagnostics(self.settings, self.collect()))
            original = path.read_bytes()
            with self.assertRaises(OSError):
                diagnostics.export_diagnostics(self.settings, {})
            self.assertEqual(path.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
