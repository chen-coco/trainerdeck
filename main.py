from __future__ import annotations

import asyncio
import os
import sys
import threading
from pathlib import Path
from typing import TYPE_CHECKING, Any

PLUGIN_ROOT = Path(__file__).resolve().parent
PY_MODULES = PLUGIN_ROOT / "py_modules"
if PY_MODULES.is_dir() and str(PY_MODULES) not in sys.path:
    sys.path.insert(0, str(PY_MODULES))

try:
    import decky
except ImportError:  # Older Decky Loader releases exposed only this alias.
    import decky_plugin as decky

from trainerdeck_core import TrainerDeckCore, TrainerDeckError

if TYPE_CHECKING:
    from trainerdeck_runtime import TrainerRuntimeManager


class Plugin:
    def __init__(self):
        self.user_home = Path(
            getattr(decky, "DECKY_USER_HOME", "")
            or os.environ.get("DECKY_USER_HOME")
            or os.environ.get("HOME")
            or "/home/deck"
        )
        decky_home = Path(
            getattr(decky, "DECKY_HOME", "")
            or os.environ.get("DECKY_HOME")
            or self.user_home / "homebrew"
        )
        plugin_directory = os.environ.get("DECKY_PLUGIN_NAME") or "TrainerDeck"
        self.settings_dir = Path(
            getattr(decky, "DECKY_PLUGIN_SETTINGS_DIR", "")
            or os.environ.get("DECKY_PLUGIN_SETTINGS_DIR")
            or decky_home / "settings" / plugin_directory
        )
        self.runtime_dir = Path(
            getattr(decky, "DECKY_PLUGIN_RUNTIME_DIR", "")
            or os.environ.get("DECKY_PLUGIN_RUNTIME_DIR")
            or decky_home / "data" / plugin_directory
        )
        self.user_name = (
            getattr(decky, "DECKY_USER", "")
            or os.environ.get("DECKY_USER")
            or os.environ.get("USER")
            or self.user_home.name
            or "deck"
        )
        # Decky instantiates Plugin before it creates the callable socket. Keep
        # construction free of filesystem I/O so a stale root-owned directory
        # cannot make every frontend call remain pending until it times out.
        self.core: TrainerDeckCore | None = None
        self.runtime: TrainerRuntimeManager | None = None
        self.core_start_error = ""
        self.runtime_started = False
        self.runtime_start_error = ""
        self._installation_operation_lock = asyncio.Lock()

    def _ensure_core(self) -> TrainerDeckCore:
        if self.core is not None:
            return self.core
        try:
            self.core = TrainerDeckCore(
                settings_dir=self.settings_dir,
                runtime_dir=self.runtime_dir,
                user_home=self.user_home,
                user_name=self.user_name,
            )
            self.core_start_error = ""
            return self.core
        except Exception as error:
            self.core_start_error = str(error)
            raise RuntimeError(
                f"TrainerDeck 存储初始化失败：{error}"
            ) from error

    def _ensure_runtime(self) -> TrainerRuntimeManager:
        if self.runtime is not None:
            return self.runtime
        try:
            # Decky's backend is a frozen PyInstaller executable. Import the
            # optional bridge only after the callable socket exists so a
            # missing frozen stdlib module cannot disable settings/downloads.
            from trainerdeck_runtime import TrainerRuntimeManager

            self.runtime = TrainerRuntimeManager(
                runtime_dir=self.runtime_dir / "bridge",
                bridge_assets_dir=PLUGIN_ROOT / "bin" / "bridge",
            )
            self.runtime_start_error = ""
            return self.runtime
        except Exception as error:
            self.runtime_start_error = str(error)
            raise RuntimeError(
                f"TrainerDeck 同步组件初始化失败：{error}"
            ) from error

    def _require_runtime(self) -> TrainerRuntimeManager:
        if self.runtime is None or not self.runtime_started:
            detail = self.runtime_start_error or "同步组件尚未启动"
            raise RuntimeError(f"TrainerDeck 修改器面板不可用：{detail}")
        return self.runtime

    async def _main(self):
        core = None
        try:
            core = self._ensure_core()
        except Exception:
            decky.logger.exception(
                "TrainerDeck storage failed; callable socket remains available"
            )
        try:
            runtime = self._ensure_runtime()
            await runtime.start(self._emit_runtime_snapshot)
            self.runtime_started = True
            # Keep startup ownership checks and preparation in the same order
            # as manual bind/delete operations, without blocking Decky events.
            async with self._installation_operation_lock:
                try:
                    bindings = await asyncio.to_thread(core.list_bindings) if core else {}
                except (OSError, TrainerDeckError) as error:
                    decky.logger.warning("Cannot restore trainer bindings: %s", error)
                    bindings = {}
                for app_id, installation in bindings.items():
                    try:
                        await asyncio.to_thread(runtime.prepare_bridge, app_id, installation)
                    except Exception as error:
                        runtime.record_prepare_failure(app_id, installation, error)
                        decky.logger.warning(
                            "Unable to refresh trainer bridge for app %s: %s",
                            app_id,
                            error,
                        )
            decky.logger.info("TrainerDeck backend started")
        except Exception as error:
            self.runtime_start_error = str(error)
            decky.logger.exception(
                "TrainerDeck direct-sync runtime failed; settings and search remain available"
            )

    async def _unload(self):
        if self.runtime_started and self.runtime is not None:
            await self.runtime.stop()
        decky.logger.info("TrainerDeck backend stopped")

    async def _uninstall(self):
        # Installed trainers are user data and are intentionally preserved.
        decky.logger.info("TrainerDeck uninstalled; downloaded trainers were preserved")

    async def backend_status(self) -> dict[str, Any]:
        if self.core is None:
            try:
                self._ensure_core()
            except Exception:
                # Health calls must report startup errors instead of turning
                # them into another unresolved/failed frontend operation.
                pass
        return {
            "ok": self.core is not None,
            "version": "1.0.0",
            "python_version": sys.version.split()[0],
            "core_ready": self.core is not None,
            "core_error": self.core_start_error,
            "runtime_ready": self.runtime_started,
            "runtime_error": self.runtime_start_error,
            "settings_dir": str(self.settings_dir),
            "runtime_dir": str(self.runtime_dir),
        }

    async def trainer_diagnostics(self, app_id: int = 0, export: bool = False):
        from trainerdeck_diagnostics import collect_diagnostics, export_diagnostics

        if type(app_id) is not int or not 0 <= app_id < 2 ** 32 or type(export) is not bool:
            raise TrainerDeckError("诊断请求无效")
        status = await self.backend_status()
        snapshot = None
        if app_id and self.runtime_started and self.runtime is not None:
            snapshot = self.runtime.get_snapshot(app_id)

        def inspect():
            bindings = root = None
            if self.core is not None:
                try:
                    bindings = self.core.list_binding_records()
                except (TrainerDeckError, OSError, ValueError):
                    pass  # Distinguish unreadable records from a zero count.
                try:
                    root = self.core._validated_trainer_root(self.core.get_settings()["trainer_root"])
                except (TrainerDeckError, OSError, ValueError, TypeError):
                    pass
            report = collect_diagnostics(
                status, self.settings_dir, self.runtime_dir, PLUGIN_ROOT / "bin" / "bridge",
                snapshot, bindings, root,
            )
            return {
                "report": report,
                "path": export_diagnostics(self.settings_dir, report) if export else "",
            }

        return await asyncio.to_thread(inspect)

    async def get_settings(self):
        return await asyncio.to_thread(self._ensure_core().get_settings)

    async def save_settings(self, settings: dict):
        return await asyncio.to_thread(self._ensure_core().save_settings, settings)

    async def search_trainers(self, query: str):
        core = self._ensure_core()
        try:
            return await asyncio.wait_for(
                asyncio.to_thread(core.search_trainers, query),
                timeout=15,
            )
        except asyncio.TimeoutError:
            return {
                "items": [],
                "warnings": ["FLiNG 搜索超时，请检查网络后重试"],
            }

    async def download_trainer(self, entry: dict):
        core = self._ensure_core()
        return await asyncio.to_thread(core.download_trainer, entry)

    async def list_installed(self):
        core = self._ensure_core()
        return await asyncio.to_thread(core.list_installed)

    async def library_snapshot(self):
        return await asyncio.to_thread(self._ensure_core().library_snapshot)

    async def list_trainer_versions(self, installation_id: str, installation_folder: str):
        from trainerdeck_versions import list_trainer_versions

        return await asyncio.to_thread(
            list_trainer_versions, self._ensure_core(), installation_id, installation_folder,
        )

    async def download_trainer_version(
        self, installation_id: str, installation_folder: str, candidate_id: str,
    ):
        return await asyncio.to_thread(
            self._ensure_core().download_trainer_version,
            installation_id, installation_folder, candidate_id,
        )

    def _assert_deletion_sessions_idle(self, force_bindings: list[dict] | None):
        # A historical candidate path can reference this folder while the
        # same binding now runs another version. Both checks and deletion must
        # refuse that live connection without revoking or otherwise editing it.
        if self.runtime is not None and isinstance(force_bindings, list):
            for snapshot in force_bindings:
                if (
                    isinstance(snapshot, dict)
                    and type(snapshot.get("app_id")) is int
                    and self.runtime.get_snapshot(snapshot["app_id"]).get("connected")
                ):
                    raise TrainerDeckError("关联修改器仍在运行，请退出游戏和修改器后再清理")

    async def check_installation_deletion(
        self, installation_id: str, folder: str,
        force_bindings: list[dict] | None = None,
    ) -> dict[str, Any]:
        """Read-only diagnostic using the exact deletion guards, not a reservation."""
        try:
            core = self._ensure_core()

            def check():
                self._assert_deletion_sessions_idle(force_bindings)
                return core.delete_installation(
                    installation_id, folder, force_bindings, dry_run=True,
                )

            async with self._installation_operation_lock:
                if self.runtime is not None:
                    await asyncio.to_thread(
                        self.runtime.check_unused_installation, folder, check,
                    )
                else:
                    await asyncio.to_thread(check)
            return {"can_delete": True, "error": ""}
        except Exception as error:
            return {"can_delete": False, "error": str(error)}

    async def delete_installation(
        self, installation_id: str, folder: str,
        force_bindings: list[dict] | None = None,
    ):
        core = self._ensure_core()

        def remove():
            self._assert_deletion_sessions_idle(force_bindings)
            return core.delete_installation(installation_id, folder, force_bindings)

        async with self._installation_operation_lock:
            if self.runtime is not None:
                removed = await asyncio.to_thread(
                    self.runtime.delete_unused_installation, folder, remove,
                )
            else:
                removed = await asyncio.to_thread(remove)
            if removed and self.runtime_started and self.runtime is not None:
                for snapshot in force_bindings or []:
                    await self.runtime.revoke_app(snapshot["app_id"])
            return removed

    async def get_option_favorites(self, app_id: int, trainer_sha256: str):
        return await asyncio.to_thread(
            self._ensure_core().get_option_favorites, app_id, trainer_sha256,
        )

    async def set_option_favorite(
        self, app_id: int, trainer_sha256: str, option_id: str, favorite: bool,
    ):
        return await asyncio.to_thread(
            self._ensure_core().set_option_favorite, app_id, trainer_sha256, option_id, favorite,
        )

    async def get_binding(self, app_id: int):
        return await asyncio.to_thread(self._ensure_core().get_binding, app_id)

    async def list_bindings(self):
        return await asyncio.to_thread(self._ensure_core().list_binding_records)

    async def bind_trainer(
        self,
        app_id: int,
        installation_id: str,
        managed_launch_executable: str = "",
        original_launch_options: str | None = None,
        applied_launch_options: str = "",
        display_name: str = "",
        target_type: str = "",
        shortcut_exe: str = "",
        launch_options_field: str = "",
        installation_folder: str = "",
        pending_confirmation: bool = False,
        defer_activation: bool = False,
    ):
        if type(defer_activation) is not bool:
            raise TrainerDeckError("同步组件准备模式无效")
        async with self._installation_operation_lock:
            core = self._ensure_core()
            arguments = (
                app_id,
                installation_id,
                managed_launch_executable,
                original_launch_options,
                applied_launch_options,
                display_name,
                target_type,
                shortcut_exe,
                launch_options_field,
                installation_folder,
                pending_confirmation,
            )
            if not defer_activation:
                if (
                    managed_launch_executable
                    and Path(managed_launch_executable).name.casefold() == "trainerdeckbridgelauncher.exe"
                ):
                    self._require_runtime().validate_prepared_binding(
                        app_id, installation_id, managed_launch_executable,
                    )
                return await asyncio.to_thread(core.bind_trainer, *arguments)

            runtime = self._require_runtime()
            installation = await asyncio.to_thread(
                core.get_installation, installation_id, installation_folder,
            )
            cancelled = threading.Event()
            saved = None

            def commit(launch_path: str):
                nonlocal saved
                if cancelled.is_set():
                    raise TrainerDeckError("绑定操作已取消")
                if launch_path != managed_launch_executable:
                    raise TrainerDeckError("同步组件准备状态已变化，请重新添加修改器")
                saved = core.bind_trainer(*arguments)

            async def activate():
                await asyncio.to_thread(
                    runtime.prepare_bridge, app_id, installation, commit_binding=commit,
                )
                await runtime.invalidate_app(app_id)
                await runtime.emit_snapshot(app_id)
                return saved

            # A worker cannot be cancelled by abandoning its asyncio future.
            # Hold the operation lock until rollback or publication completes.
            task = asyncio.create_task(activate())
            try:
                return await asyncio.shield(task)
            except asyncio.CancelledError:
                cancelled.set()
                await asyncio.gather(task, return_exceptions=True)
                raise

    async def confirm_trainer_binding(
        self, app_id: int, expected_installation_id: str, expected_bound_at: str,
    ):
        async with self._installation_operation_lock:
            return await asyncio.to_thread(
                self._ensure_core().confirm_trainer_binding,
                app_id, expected_installation_id, expected_bound_at,
            )

    async def set_binding_suspended(
        self, app_id: int, expected_installation_id: str, expected_bound_at: str, suspended: bool,
    ):
        async with self._installation_operation_lock:
            return await asyncio.to_thread(
                self._ensure_core().set_binding_suspended,
                app_id, expected_installation_id, expected_bound_at, suspended,
            )

    async def unbind_trainer(
        self,
        app_id: int,
        launch_options_restored: bool = False,
    ):
        async with self._installation_operation_lock:
            removed = await asyncio.to_thread(
                self._ensure_core().unbind_trainer,
                app_id,
                launch_options_restored,
            )
            if self.runtime_started and self.runtime is not None:
                await self.runtime.revoke_app(app_id)
            return removed

    async def forget_trainer_binding(
        self, app_id: int, expected_installation_id: str, expected_bound_at: str,
    ):
        async with self._installation_operation_lock:
            removed = await asyncio.to_thread(
                self._ensure_core().forget_trainer_binding,
                app_id, expected_installation_id, expected_bound_at,
            )
            if removed and self.runtime_started and self.runtime is not None:
                await self.runtime.revoke_app(app_id)
            return removed

    async def prepare_trainer_bridge(
        self, app_id: int, installation_id: str, installation_folder: str = "",
        defer_activation: bool = False,
    ):
        if type(defer_activation) is not bool:
            raise TrainerDeckError("同步组件准备模式无效")
        async with self._installation_operation_lock:
            core = self._ensure_core()
            runtime = self._require_runtime()
            installation = await asyncio.to_thread(
                core.get_installation, installation_id, installation_folder,
            )
            if defer_activation:
                return await asyncio.to_thread(
                    runtime.prepare_bridge, app_id, installation, preview_only=True,
                )
            prepared = await asyncio.to_thread(
                runtime.prepare_bridge,
                app_id,
                installation,
            )
            await runtime.invalidate_app(app_id)
            await runtime.emit_snapshot(app_id)
            return prepared

    async def get_changed_trainer_runtime(
        self, app_id: int, epoch: int, session_id: str, revision: int,
    ):
        return self._require_runtime().get_changed_snapshot(app_id, epoch, session_id, revision)

    async def get_trainer_runtime(self, app_id: int):
        return self._require_runtime().get_snapshot(app_id)

    async def set_trainer_option(
        self,
        app_id: int,
        session_id: str,
        option_id: str,
        desired: bool,
        expected_revision: int,
    ):
        return await self._require_runtime().set_option(
            app_id,
            session_id,
            option_id,
            desired,
            expected_revision,
        )

    async def set_trainer_option_value(
        self,
        app_id: int,
        session_id: str,
        option_id: str,
        value: str,
        expected_value: str,
        expected_revision: int,
        from_list: bool = False,
    ):
        return await self._require_runtime().set_option_value(
            app_id,
            session_id,
            option_id,
            value,
            expected_value,
            expected_revision,
            from_list,
        )

    async def invoke_trainer_option(
        self,
        app_id: int,
        session_id: str,
        option_id: str,
        expected_revision: int,
    ):
        return await self._require_runtime().invoke_option_action(
            app_id,
            session_id,
            option_id,
            expected_revision,
        )

    async def _emit_runtime_snapshot(self, snapshot: dict):
        try:
            await decky.emit("trainer_runtime_changed", snapshot)
        except Exception as error:
            # The CEF websocket may be absent while the game/plugin UI is closed.
            # Runtime snapshots remain cached and are fetched on the next mount.
            decky.logger.debug("Runtime event was not delivered: %s", error)
