"""Exercise the Decky RPC entry points through real storage and bridge runtime.

Only the remote payload fetch is replaced. The downloaded ZIP, generated
metadata, preparation, binding records, safety checks and deletion are real.
Windows does not expose Linux /proc, so these tests do not certify Steam Deck
process discovery; test_library.py separately exercises that scanner's inputs.
"""

import asyncio
import copy
import hashlib
import importlib.util
import io
import json
import shutil
import sys
import tempfile
import threading
import types
import unittest
import zipfile
from pathlib import Path
from unittest import mock

# Match the Decky backend module path configured by main.py.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py_modules"))

from trainerdeck_core import METADATA_FILENAME, TrainerDeckError
from trainerdeck_runtime import BRIDGE_ASSET_FILENAMES, TrainerRuntimeError, TrainerRuntimeManager


ROOT = Path(__file__).resolve().parents[1]


class LibraryRpcTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name).resolve()
        self.home = self.root / "home"
        self.home.mkdir()
        self.assets = self.root / "bridge-assets"
        self.assets.mkdir()
        for filename in BRIDGE_ASSET_FILENAMES:
            (self.assets / filename).write_bytes(b"MZ-test-bridge-asset")
        self.archive = self.root / "download-payload.zip"
        with zipfile.ZipFile(self.archive, "w") as archive:
            archive.writestr("Game Trainer.exe", b"MZ" + b"\0" * 64)
            archive.writestr("readme.txt", "RPC integration fixture")
        self.archive_hash = hashlib.sha256(self.archive.read_bytes()).hexdigest()

        fake_decky = types.ModuleType("decky")
        fake_decky.DECKY_USER_HOME = str(self.home)
        fake_decky.DECKY_PLUGIN_SETTINGS_DIR = str(self.root / "settings")
        fake_decky.DECKY_PLUGIN_RUNTIME_DIR = str(self.root / "runtime")
        fake_decky.DECKY_USER = "deck"
        fake_decky.logger = mock.Mock()
        fake_decky.emit = mock.AsyncMock()
        with mock.patch.dict(sys.modules, {"decky": fake_decky}):
            spec = importlib.util.spec_from_file_location(
                "trainerdeck_library_rpc_integration", ROOT / "main.py",
            )
            if spec is None or spec.loader is None:
                raise AssertionError("The Decky backend entry point is unavailable")
            self.main = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.main)
        self.plugin = self.make_plugin()
        await self.plugin._main()
        self.assertTrue(self.plugin.runtime_started)

    async def asyncTearDown(self):
        await self.plugin._unload()
        self.temporary.cleanup()

    def make_plugin(self):
        plugin = self.main.Plugin()
        # The actual manager uses temporary bridge fixtures rather than touching
        # packaged assets. No runtime methods or deletion guards are mocked.
        plugin.runtime = TrainerRuntimeManager(
            runtime_dir=self.root / "runtime" / "bridge",
            bridge_assets_dir=self.assets,
        )
        return plugin

    async def download(self, version="v1"):
        def fetch_payload(url, destination, max_bytes, official_only):
            self.assertEqual(url, "https://example.test/trainer.zip")
            self.assertGreater(max_bytes, self.archive.stat().st_size)
            self.assertFalse(official_only)
            shutil.copyfile(self.archive, destination)
            return "Game.Trainer.zip", "application/zip", self.archive_hash

        with mock.patch.object(
            self.plugin._ensure_core(), "_download_to_file", side_effect=fetch_payload,
        ) as fetch:
            installed = await self.plugin.download_trainer({
                "provider": "external",
                "game_name": "RPC Example Game",
                "title": "RPC Example Game Trainer",
                "version": version,
                "download_url": "https://example.test/trainer.zip",
            })
        fetch.assert_called_once()
        self.assertRegex(installed["id"], r"^[0-9a-f]{24}$")
        metadata = json.loads(
            (Path(installed["folder"]) / METADATA_FILENAME).read_text(encoding="utf-8")
        )
        self.assertEqual(metadata["id"], installed["id"])
        self.assertEqual(metadata["schema_version"], 3)
        self.assertEqual(metadata["sha256"], self.archive_hash)
        self.assertTrue(Path(installed["executable"]).is_file())
        return installed

    async def prepare_and_bind(self, installed):
        prepared = await self.plugin.prepare_trainer_bridge(
            1234, installed["id"], installed["folder"],
        )
        self.assertTrue(prepared["supported"])
        self.assertTrue(Path(prepared["launch_executable"]).is_file())
        return await self.plugin.bind_trainer(
            1234,
            installed["id"],
            managed_launch_executable=prepared["launch_executable"],
            original_launch_options="MANGOHUD=1 %command%",
            applied_launch_options=f'PROTON_REMOTE_DEBUG_CMD="{prepared["launch_executable"]}" %command%',
            display_name="RPC Example Game",
            target_type="steam",
            launch_options_field="app",
            installation_folder=installed["folder"],
        )

    async def test_downloaded_unbound_version_is_really_deleted(self):
        installed = await self.download()
        other = await self.download("v2")
        self.assertEqual(len(await self.plugin.list_installed()), 2)

        deleted = await self.plugin.delete_installation(installed["id"], installed["folder"])

        self.assertIs(deleted, True)
        self.assertFalse(Path(installed["folder"]).exists())
        remaining = await self.plugin.list_installed()
        self.assertEqual([record["id"] for record in remaining], [other["id"]])
        self.assertTrue(Path(other["executable"]).is_file())

    async def test_snapshot_and_confirmation_round_trip_without_blocking_event_loop(self):
        installed = await self.download()
        core = self.plugin._ensure_core()
        event_thread = threading.get_ident()
        scan = core.list_installed

        def off_loop_scan():
            self.assertNotEqual(threading.get_ident(), event_thread)
            return scan()

        with mock.patch.object(core, "list_installed", side_effect=off_loop_scan) as scans:
            pending = await self.plugin.bind_trainer(
                1234, installed["id"], installed["executable"], "before", "after",
                "Test", "steam", "", "app", installed["folder"], True,
            )
            self.assertTrue(pending["pending_confirmation"])
            self.assertEqual(await self.plugin.get_binding(1234), pending)
            scans.reset_mock()
            snapshot = await self.plugin.library_snapshot()
            scans.assert_called_once()
            self.assertEqual(snapshot["installations"], [installed])
            self.assertEqual(snapshot["bindings"], await self.plugin.list_bindings())
            self.assertTrue(snapshot["bindings"][0]["pending_confirmation"])
            with self.assertRaisesRegex(TrainerDeckError, "已变化"):
                await self.plugin.confirm_trainer_binding(1234, installed["id"], "stale")
            confirmed = await self.plugin.confirm_trainer_binding(
                1234, installed["id"], pending["bound_at"],
            )
            self.assertEqual(confirmed, {**pending, "pending_confirmation": False})
            self.assertFalse((await self.plugin.library_snapshot())["bindings"][0]["pending_confirmation"])

    async def test_corrupt_recovery_data_blocks_binding_even_after_plugin_reload(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        core = self.plugin._ensure_core()
        backup = core.bindings_backup_path.read_bytes()
        await self.plugin._unload()
        core.bindings_path.write_bytes(b'{"1234":')
        self.plugin = self.make_plugin()
        await self.plugin._main()
        self.assertTrue(self.plugin.runtime_started)
        self.assertEqual(self.plugin.runtime._prepared, {})
        self.assertEqual(await self.plugin.list_installed(), [installed])
        with self.assertRaisesRegex(TrainerDeckError, "无法确认绑定状态"):
            await self.plugin.library_snapshot()
        with self.assertRaisesRegex(TrainerDeckError, "无法确认绑定状态"):
            await self.plugin.bind_trainer(5678, installed["id"], installed["executable"])
        self.assertEqual(core.bindings_path.read_bytes(), b'{"1234":')
        self.assertEqual(core.bindings_backup_path.read_bytes(), backup)

    def runtime_ownership(self):
        runtime = self.plugin.runtime
        return copy.deepcopy({
            "prepared": runtime._prepared,
            "tokens": runtime._tokens,
            "owned_installations": runtime._owned_installations,
            "installation_owners": runtime._installation_owners,
            "sessions": runtime._sessions,
            "revisions": runtime._revisions,
        })

    async def deferred_bind(self, installation, preview):
        return await self.plugin.bind_trainer(
            1234, installation["id"], preview["launch_executable"],
            "MANGOHUD=1 %command%", "new launch", "Game", "steam", "", "app",
            installation["folder"], True, True,
        )

    async def test_preview_does_not_displace_an_existing_game_or_claim_a_candidate(self):
        current, candidate = await self.download(), await self.download("v2")
        old = await self.prepare_and_bind(current)
        before = self.runtime_ownership()
        args = candidate["id"], candidate["folder"]
        preview = await self.plugin.prepare_trainer_bridge(1234, *args, True)
        self.assertTrue(preview["supported"])
        self.assertFalse(Path(preview["launch_executable"]).exists())
        self.assertEqual(before, self.runtime_ownership())
        self.assertEqual(old, await self.plugin.get_binding(1234))
        # An abandoned preview must never prevent another game from using it.
        self.assertTrue((await self.plugin.prepare_trainer_bridge(4567, *args))["supported"])
        with self.assertRaisesRegex(TrainerRuntimeError, "AppID 4567"):
            await self.deferred_bind(candidate, preview)
        self.assertEqual(old, await self.plugin.get_binding(1234))

    async def test_failed_deferred_commit_restores_files_owner_and_existing_session(self):
        current, candidate = await self.download(), await self.download("v2")
        old = await self.prepare_and_bind(current)
        core = self.plugin._ensure_core()
        runtime = self.plugin.runtime
        with mock.patch.dict(runtime._sessions, {1234: {"connected": True, "pending": {}}}):
            before = self.runtime_ownership()
            for selected in (current, candidate):
                folder = Path(selected["folder"])
                files = {path.name: path.read_bytes() for path in folder.iterdir()}
                preview = await self.plugin.prepare_trainer_bridge(
                    1234, selected["id"], selected["folder"], True,
                )
                with mock.patch.object(core, "_save_bindings", side_effect=PermissionError("read-only")):
                    with self.assertRaisesRegex(PermissionError, "read-only"):
                        await self.deferred_bind(selected, preview)
                self.assertEqual(files, {path.name: path.read_bytes() for path in folder.iterdir()})
                self.assertEqual(before, self.runtime_ownership())
                self.assertEqual(old, await self.plugin.get_binding(1234))

    async def test_cancelled_deployment_finishes_rollback_before_releasing_the_lock(self):
        current, candidate = await self.download(), await self.download("v2")
        old = await self.prepare_and_bind(current)
        runtime = self.plugin.runtime
        before = self.runtime_ownership()
        preview = await self.plugin.prepare_trainer_bridge(
            1234, candidate["id"], candidate["folder"], True,
        )
        started, release = threading.Event(), threading.Event()
        deploy = runtime._deploy_bridge_files

        def blocked(*args):
            started.set()
            self.assertTrue(release.wait(5))
            return deploy(*args)

        with mock.patch.object(runtime, "_deploy_bridge_files", side_effect=blocked):
            task = asyncio.create_task(self.deferred_bind(candidate, preview))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 3))
                task.cancel()
                await asyncio.sleep(0)
                self.assertTrue(self.plugin._installation_operation_lock.locked())
            finally:
                release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertFalse(Path(preview["launch_executable"]).exists())
        self.assertEqual(before, self.runtime_ownership())
        self.assertEqual(old, await self.plugin.get_binding(1234))

    async def test_deferred_activation_rechecks_assets_and_retains_pending_recovery(self):
        current, candidate = await self.download(), await self.download("v2")
        old = await self.prepare_and_bind(current)
        before = self.runtime_ownership()
        preview = await self.plugin.prepare_trainer_bridge(
            1234, candidate["id"], candidate["folder"], True,
        )
        with mock.patch.object(self.plugin.runtime, "_asset_error", return_value="missing"):
            with self.assertRaisesRegex(TrainerDeckError, "已变化"):
                await self.deferred_bind(candidate, preview)
        self.assertEqual(before, self.runtime_ownership())
        self.assertEqual(old, await self.plugin.get_binding(1234))
        pending = await self.deferred_bind(candidate, preview)
        self.assertTrue(Path(preview["launch_executable"]).is_file())
        self.assertTrue(pending["pending_confirmation"])
        self.assertEqual(old["original_launch_options"], pending["original_launch_options"])
        self.assertIn(old["managed_launch_executable"], pending["candidate_launch_executables"])
        self.assertEqual(pending, await self.plugin.get_binding(1234))
        self.plugin.runtime.validate_prepared_binding(1234, candidate["id"], preview["launch_executable"])
        await self.plugin.confirm_trainer_binding(1234, candidate["id"], pending["bound_at"])
        await self.plugin.save_settings({"trainer_root": str(self.home / "new")})
        await self.plugin._unload()
        self.plugin = self.make_plugin()
        await self.plugin._main()
        self.plugin.runtime.validate_prepared_binding(1234, candidate["id"], preview["launch_executable"])
        self.assertEqual(candidate["folder"], (await self.plugin.get_binding(1234))["folder"])

    async def test_diagnostic_export_reports_state_without_identifying_the_game(self):
        start = await self.plugin.trainer_diagnostics(0)
        self.assertEqual(start["path"], "")
        self.assertEqual(start["report"]["status"], "idle")
        self.assertTrue(start["report"]["runtime_ready"])
        installed = await self.download()
        await self.prepare_and_bind(installed)
        result = await self.plugin.trainer_diagnostics(123456789, True)
        report = result["report"]
        self.assertEqual(report["bindings"], 1)
        path = Path(result["path"])
        self.assertEqual(path.parent, self.plugin.settings_dir / "diagnostics")
        content = path.read_text(encoding="utf-8")
        self.assertEqual(json.loads(content), report)
        for secret in [str(self.root), "123456789", installed["id"], installed["title"], "session_id"]:
            self.assertNotIn(secret, content)
        with self.assertRaises(self.main.TrainerDeckError):
            await self.plugin.trainer_diagnostics(0, "true")

    async def test_version_rpc_revalidates_and_installs_the_selected_older_file_only(self):
        current = await self.download()
        core = self.plugin._ensure_core()
        page_url = "https://flingtrainer.com/trainer/example-trainer/"
        current_url = "https://flingtrainer.com/downloads/current,,"
        older_url = "https://flingtrainer.com/downloads/older,,"
        metadata_path = Path(current["folder"]) / METADATA_FILENAME
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
        metadata.update(provider="fling-official", page_url=page_url, download_url=current_url)
        metadata_path.write_text(json.dumps(metadata), encoding="utf-8")
        await self.prepare_and_bind(current)
        original = metadata_path.read_bytes()
        binding = core.bindings_path.read_bytes()
        rows = """
            <table class="da-attachments-table"><tbody>
              <tr class="zip">
                <td class="attachment-title"><a href="/downloads/current,,">Game.v2.Trainer</a></td>
                <td class="attachment-date">2026-08-30 12:00</td>
              </tr>
              <tr class="zip">
                <td class="attachment-title"><a href="/downloads/older,,">Game.v1.1.Trainer</a></td>
                <td class="attachment-date">2026-07-15 12:30</td>
              </tr>
            </tbody></table>
        """
        event_thread = threading.get_ident()
        requests = []

        def fake_open(request, *, timeout):
            self.assertNotEqual(threading.get_ident(), event_thread)
            url = request.full_url
            self.assertIn(url, (page_url, older_url))
            requests.append(url)
            is_page = url == page_url
            payload = rows.encode("utf-8") if is_page else self.archive.read_bytes()
            response = io.BytesIO(payload)
            response.geturl = lambda: url
            response.headers = mock.Mock()
            response.headers.get.return_value = str(len(payload))
            response.headers.get_content_charset.return_value = "utf-8"
            response.headers.get_content_type.return_value = "text/html" if is_page else "application/zip"
            response.headers.get_filename.return_value = "Game.v1.1.Trainer.zip"
            return response

        with (
            mock.patch("trainerdeck_versions.open_official", side_effect=fake_open),
            mock.patch("urllib.request.urlopen", side_effect=AssertionError("unguarded request")),
        ):
            args = current["id"], current["folder"]
            catalog = await self.plugin.list_trainer_versions(*args)
            self.assertEqual(requests, [page_url])
            self.assertEqual(catalog["update_status"], "same_link")
            candidate = catalog["candidates"][1]["id"]
            with self.assertRaisesRegex(TrainerDeckError, "版本标识无效"):
                await self.plugin.download_trainer_version(*args, older_url)
            self.assertEqual(requests, [page_url])
            history = await self.plugin.download_trainer_version(*args, candidate)
            self.assertEqual(requests, [page_url, page_url, older_url])
            rows = rows.replace("Game.v1.1.Trainer", "Game.v1.2.Trainer")
            with self.assertRaisesRegex(TrainerDeckError, "重新查询"):
                await self.plugin.download_trainer_version(*args, candidate)
            self.assertEqual(requests, [page_url, page_url, older_url, page_url])

        self.assertEqual(history["provider"], "fling-official")
        self.assertEqual(history["download_url"], older_url)
        self.assertEqual(history["download_name"], "Game.v1.1.Trainer.zip")
        self.assertEqual(history["version"], "v1.1")
        self.assertEqual(history["sha256"], self.archive_hash)
        self.assertNotEqual(history["folder"], current["folder"])
        self.assertTrue(Path(history["executable"]).is_file())
        self.assertEqual(len(await self.plugin.list_installed()), 2)
        self.assertEqual(metadata_path.read_bytes(), original)
        self.assertEqual(core.bindings_path.read_bytes(), binding)

    async def test_deletion_check_uses_real_guards_without_mutating_files_records_or_runtime(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        core = self.plugin._ensure_core()
        before_bindings = core.bindings_path.read_bytes()
        before_runtime = self.runtime_ownership()
        with mock.patch("trainerdeck_core.shutil.rmtree", side_effect=AssertionError("check deleted files")) as remove:
            with mock.patch("trainerdeck_core._atomic_write_json", side_effect=AssertionError("check saved records")) as write:
                ordinary = await self.plugin.check_installation_deletion(installed["id"], installed["folder"])
                self.assertFalse(ordinary["can_delete"])
                self.assertIn("绑定", ordinary["error"])
                self.assertEqual(await self.plugin.check_installation_deletion(installed["id"], installed["folder"], [snapshot]), {"can_delete": True, "error": ""})
                with mock.patch.object(core, "_assert_installation_not_running", side_effect=TrainerDeckError("无法确认 Wine 进程（PID 987，进程 wineserver）")):
                    blocked = await self.plugin.check_installation_deletion(installed["id"], installed["folder"], [snapshot])
                    self.assertFalse(blocked["can_delete"])
                    self.assertIn("PID 987", blocked["error"])
        remove.assert_not_called()
        write.assert_not_called()
        self.assertEqual(core.bindings_path.read_bytes(), before_bindings)
        self.assertEqual(self.runtime_ownership(), before_runtime)
        self.assertTrue(Path(installed["executable"]).is_file())

    async def test_deletion_check_of_missing_directory_does_not_remove_orphan_or_revoke_runtime(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        core = self.plugin._ensure_core()
        before_bindings = core.bindings_path.read_bytes()
        before_runtime = self.runtime_ownership()
        shutil.rmtree(installed["folder"])
        with mock.patch("trainerdeck_core.shutil.rmtree", side_effect=AssertionError("check deleted files")) as remove:
            with mock.patch("trainerdeck_core._atomic_write_json", side_effect=AssertionError("check saved records")) as write:
                self.assertEqual(await self.plugin.check_installation_deletion(installed["id"], installed["folder"], [snapshot]), {"can_delete": True, "error": ""})
        remove.assert_not_called()
        write.assert_not_called()
        self.assertEqual(core.bindings_path.read_bytes(), before_bindings)
        self.assertEqual(self.runtime_ownership(), before_runtime)

    async def test_deletion_check_keeps_runtime_session_guard_and_operation_serialization(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        before_runtime = self.runtime_ownership()
        with mock.patch.dict(self.plugin.runtime._sessions, {1234: {"connected": True}}):
            blocked = await self.plugin.check_installation_deletion(installed["id"], installed["folder"], [snapshot])
            self.assertFalse(blocked["can_delete"])
            self.assertIn("仍在运行", blocked["error"])
            self.assertTrue(self.plugin.runtime._sessions[1234]["connected"])
        await self.plugin._installation_operation_lock.acquire()
        check = asyncio.create_task(self.plugin.check_installation_deletion(installed["id"], installed["folder"], [snapshot]))
        try:
            await asyncio.sleep(0)
            self.assertFalse(check.done())
        finally:
            self.plugin._installation_operation_lock.release()
        self.assertEqual(await check, {"can_delete": True, "error": ""})
        self.assertEqual(self.runtime_ownership(), before_runtime)
        self.assertTrue(Path(installed["executable"]).is_file())

    async def test_prepared_bound_then_recovered_installation_deletes_without_reload(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        original_runtime = self.plugin.runtime

        with self.assertRaisesRegex(TrainerDeckError, "绑定"):
            await self.plugin.delete_installation(installed["id"], installed["folder"])
        self.assertTrue(Path(installed["executable"]).is_file())
        self.assertEqual(len(await self.plugin.list_installed()), 1)

        self.assertTrue(await self.plugin.unbind_trainer(1234, True))
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"]))
        self.assertIs(self.plugin.runtime, original_runtime)
        self.assertFalse(Path(installed["folder"]).exists())
        self.assertEqual(await self.plugin.list_installed(), [])
        bindings = await self.plugin.list_bindings()
        self.assertFalse(bindings[0]["active"])
        self.assertTrue(bindings[0]["launch_options_restored"])

        await self.plugin._unload()
        self.plugin = self.make_plugin()
        await self.plugin._main()
        self.assertTrue(self.plugin.runtime_started)
        self.assertEqual(await self.plugin.list_installed(), [])
        self.assertIsNone(await self.plugin.get_binding(1234))

    async def test_unrestored_launch_options_remain_protected_until_recovery(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        self.assertTrue(await self.plugin.unbind_trainer(1234, False))

        with self.assertRaisesRegex(TrainerDeckError, "恢复启动项"):
            await self.plugin.delete_installation(installed["id"], installed["folder"])
        self.assertTrue(Path(installed["folder"]).is_dir())

        # The binding is already inactive; this call still records recovery.
        self.assertFalse(await self.plugin.unbind_trainer(1234, True))
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"]))
        self.assertEqual(await self.plugin.list_installed(), [])

    async def binding_snapshot(self, app_id=1234):
        record = next(row for row in await self.plugin.list_bindings() if row["app_id"] == app_id)
        return {key: record[key] for key in ("app_id", "installation_id", "bound_at")}

    async def test_force_forget_releases_old_app_runtime_ownership_for_reinstalled_game(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        self.assertIn(1234, self.plugin.runtime._prepared)
        self.assertTrue(await self.plugin.forget_trainer_binding(
            1234, snapshot["installation_id"], snapshot["bound_at"],
        ))
        self.assertEqual(await self.plugin.list_bindings(), [])
        self.assertNotIn(1234, self.plugin.runtime._prepared)
        self.assertNotIn(1234, self.plugin.runtime._tokens)
        self.assertNotIn(1234, self.plugin.runtime._owned_installations)
        self.assertTrue(Path(installed["executable"]).is_file())
        prepared = await self.plugin.prepare_trainer_bridge(5678, installed["id"], installed["folder"])
        binding = await self.plugin.bind_trainer(
            5678, installed["id"], prepared["launch_executable"],
            installation_folder=installed["folder"],
        )
        self.assertEqual(binding["app_id"], 5678)

    async def test_force_forget_stale_snapshot_does_not_revoke_preparation(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        with self.assertRaisesRegex(TrainerDeckError, "记录已变化"):
            await self.plugin.forget_trainer_binding(1234, snapshot["installation_id"], "stale")
        self.assertIn(1234, self.plugin.runtime._prepared)
        self.assertIsNotNone(await self.plugin.get_binding(1234))

    async def test_replacing_binding_cannot_commit_preparation_revoked_by_forgetting_old_record(self):
        old = await self.download("v1")
        new = await self.download("v2")
        await self.prepare_and_bind(old)
        snapshot = await self.binding_snapshot()
        prepared = await self.plugin.prepare_trainer_bridge(1234, new["id"], new["folder"])
        await self.plugin.forget_trainer_binding(1234, snapshot["installation_id"], snapshot["bound_at"])
        with self.assertRaisesRegex(TrainerRuntimeError, "准备状态已变化"):
            await self.plugin.bind_trainer(1234, new["id"], prepared["launch_executable"], installation_folder=new["folder"])
        self.assertEqual(await self.plugin.list_bindings(), [])
        self.assertNotIn(1234, self.plugin.runtime._tokens)
        prepared = await self.plugin.prepare_trainer_bridge(1234, new["id"], new["folder"])
        self.assertEqual((await self.plugin.bind_trainer(1234, new["id"], prepared["launch_executable"], installation_folder=new["folder"]))["app_id"], 1234)

    async def test_original_executable_binding_does_not_require_bridge_preparation(self):
        installed = await self.download()
        binding = await self.plugin.bind_trainer(1234, installed["id"], installed["executable"], installation_folder=installed["folder"])
        self.assertEqual(binding["app_id"], 1234)
        self.assertNotIn(1234, self.plugin.runtime._prepared)

    async def test_force_delete_discards_confirmed_binding_and_runtime_ownership(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot]))
        self.assertFalse(Path(installed["folder"]).exists())
        self.assertEqual(await self.plugin.list_bindings(), [])
        self.assertNotIn(1234, self.plugin.runtime._prepared)
        self.assertNotIn(1234, self.plugin.runtime._tokens)
        self.assertNotIn(1234, self.plugin.runtime._owned_installations)
        self.assertEqual(self.plugin.runtime._installation_owners, {})

    async def test_force_cleanup_of_missing_directory_requires_snapshot_and_releases_runtime(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        core = self.plugin._ensure_core()
        before = core.bindings_path.read_bytes()
        shutil.rmtree(installed["folder"])
        self.assertEqual(await self.plugin.list_installed(), [])
        self.assertEqual(core.bindings_path.read_bytes(), before)
        with self.assertRaisesRegex(TrainerDeckError, "绑定"):
            await self.plugin.delete_installation(installed["id"], installed["folder"])
        with self.assertRaisesRegex(TrainerDeckError, "记录已变化"):
            await self.plugin.delete_installation(installed["id"], installed["folder"], [dict(snapshot, bound_at="old")])
        self.assertEqual(core.bindings_path.read_bytes(), before)
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot]))
        self.assertEqual(await self.plugin.list_bindings(), [])
        self.assertEqual(self.plugin.runtime._installation_owners, {})
        self.assertNotIn(1234, self.plugin.runtime._prepared)
        self.assertNotIn(1234, self.plugin.runtime._tokens)
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"]))

    async def test_missing_executable_remainder_is_removed_with_exact_binding_confirmation(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        Path(installed["executable"]).unlink()
        self.assertEqual(await self.plugin.list_installed(), [])
        self.assertTrue(Path(installed["folder"]).is_dir())
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot]))
        self.assertFalse(Path(installed["folder"]).exists())
        self.assertEqual(await self.plugin.list_bindings(), [])
        self.assertEqual(self.plugin.runtime._installation_owners, {})

    async def test_missing_files_do_not_bypass_connected_runtime_or_permission_guards(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        core = self.plugin._ensure_core()
        before = core.bindings_path.read_bytes()
        shutil.rmtree(installed["folder"])
        with mock.patch.dict(self.plugin.runtime._sessions, {1234: {"connected": True}}):
            with self.assertRaisesRegex(TrainerRuntimeError, "仍在运行"):
                await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot])
        original = core._reject_link

        def reject(path):
            if path == Path(installed["folder"]):
                raise PermissionError("target permissions are unknown")
            return original(path)

        with mock.patch.object(core, "_reject_link", side_effect=reject):
            with self.assertRaisesRegex(TrainerDeckError, "target permissions are unknown"):
                await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot])
        self.assertEqual(core.bindings_path.read_bytes(), before)
        self.assertIn(1234, self.plugin.runtime._prepared)
        self.assertIn(1234, self.plugin.runtime._tokens)

    async def test_force_delete_cannot_bypass_connected_or_os_process_protection(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        before = self.plugin._ensure_core().bindings_path.read_bytes()
        with mock.patch.dict(self.plugin.runtime._sessions, {1234: {"connected": True}}):
            with self.assertRaisesRegex(TrainerRuntimeError, "仍在运行"):
                await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot])
        with mock.patch.object(self.plugin._ensure_core(), "_assert_installation_not_running", side_effect=TrainerDeckError("Wine 仍在运行")):
            with self.assertRaisesRegex(TrainerDeckError, "Wine 仍在运行"):
                await self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot])
        self.assertEqual(self.plugin._ensure_core().bindings_path.read_bytes(), before)
        self.assertTrue(Path(installed["executable"]).is_file())
        self.assertIn(1234, self.plugin.runtime._prepared)
        self.assertIn(1234, self.plugin.runtime._tokens)

    async def test_force_delete_historical_path_cannot_revoke_connected_new_version(self):
        old = await self.download("v1")
        current = await self.download("v2")
        await self.prepare_and_bind(current)
        core = self.plugin._ensure_core()
        records = json.loads(core.bindings_path.read_text(encoding="utf-8"))
        records["1234"]["candidate_launch_executables"].append(old["executable"])
        core.bindings_path.write_text(json.dumps(records), encoding="utf-8")
        snapshot = await self.binding_snapshot()
        before = core.bindings_path.read_bytes()
        with mock.patch.dict(self.plugin.runtime._sessions, {1234: {"connected": True}}):
            with self.assertRaisesRegex(TrainerDeckError, "关联修改器仍在运行"):
                await self.plugin.delete_installation(old["id"], old["folder"], [snapshot])
        self.assertTrue(Path(old["executable"]).is_file())
        self.assertTrue(Path(current["executable"]).is_file())
        self.assertEqual(core.bindings_path.read_bytes(), before)
        self.assertIn(1234, self.plugin.runtime._prepared)

    async def test_binding_mutations_wait_for_force_delete_transaction(self):
        installed = await self.download()
        await self.prepare_and_bind(installed)
        snapshot = await self.binding_snapshot()
        core = self.plugin._ensure_core()
        remove = core.delete_installation
        entered = threading.Event()
        release = threading.Event()

        def paused_delete(*arguments):
            entered.set()
            if not release.wait(5):
                raise AssertionError("Timed out releasing force deletion")
            return remove(*arguments)

        with mock.patch.object(core, "delete_installation", side_effect=paused_delete):
            deleting = asyncio.create_task(self.plugin.delete_installation(installed["id"], installed["folder"], [snapshot]))
            self.assertTrue(await asyncio.to_thread(entered.wait, 5))
            rebinding = asyncio.create_task(self.plugin.bind_trainer(5678, installed["id"], installation_folder=installed["folder"]))
            unbinding = asyncio.create_task(self.plugin.unbind_trainer(1234, True))
            try:
                await asyncio.sleep(0)
                self.assertFalse(rebinding.done())
                self.assertFalse(unbinding.done())
            finally:
                release.set()
            self.assertTrue(await deleting)
            with self.assertRaisesRegex(TrainerDeckError, "找不到已安装修改器"):
                await rebinding
            self.assertFalse(await unbinding)
        self.assertEqual(await self.plugin.list_bindings(), [])

    async def test_backend_validation_errors_propagate_and_preserve_the_directory(self):
        installed = await self.download()
        metadata_path = Path(installed["folder"]) / METADATA_FILENAME
        before = metadata_path.read_bytes()

        with self.assertRaisesRegex(TrainerDeckError, "不一致"):
            await self.plugin.delete_installation("f" * 24, installed["folder"])
        with self.assertRaisesRegex(TrainerDeckError, "具体修改器版本"):
            await self.plugin.delete_installation(installed["id"], str(self.home))

        self.assertEqual(metadata_path.read_bytes(), before)
        self.assertTrue(Path(installed["executable"]).is_file())
        self.assertEqual(len(await self.plugin.list_installed()), 1)
        # A rejected request must not leave either operation lock stuck.
        self.assertTrue(await self.plugin.delete_installation(installed["id"], installed["folder"]))


if __name__ == "__main__":
    unittest.main()
