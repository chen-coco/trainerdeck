"""Local health indicators. No logs, file contents, identifiers or network I/O."""

from __future__ import annotations

import json
import os
import re
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


_STATUSES = {
    "idle", "unknown", "not_prepared", "unsupported", "waiting",
    "connected", "disconnected", "error",
}
_VERSION = re.compile(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}(?:-rc\.[0-9]{1,3})?")
_BRIDGE_ASSETS = ("TrainerDeckBridgeLauncher.exe", "Mono.Cecil.dll")


def _public_report(source: dict[str, Any]) -> dict[str, Any]:
    """Rebuild the output from a closed set of fields, including on export."""
    result: dict[str, Any] = {"schema_version": 1}
    for key in ("plugin_version", "python_version", "bridge_version"):
        value = source.get(key)
        result[key] = value if type(value) is str and _VERSION.fullmatch(value) else ""
    status = source.get("status")
    result["status"] = status if type(status) is str and status in _STATUSES else "unknown"
    for key in (
        "core_ready", "runtime_ready", "settings_writable", "runtime_writable",
        "bridge_assets_ready", "connected", "selection_snapshot_v2", "guarded_commands",
    ):
        result[key] = source.get(key) is True
    for key in ("trainer_writable", "game_available"):
        value = source.get(key)
        result[key] = value if type(value) is bool else None
    for key in ("bindings", "pending_bindings"):
        number = source.get(key)
        result[key] = number if type(number) is int and 0 <= number <= 1_000_000 else None
    for key in ("options", "unknown_options", "pending_commands", "choice_issues"):
        number = source.get(key)
        result[key] = number if type(number) is int and 0 <= number <= 256 else 0
    return result


def _writable(path: str | Path) -> bool:
    # A permission check only. Opening the diagnostics page creates no probes.
    try:
        directory = Path(path)
        return directory.is_absolute() and directory.is_dir() and os.access(directory, os.W_OK | os.X_OK)
    except (TypeError, ValueError, OSError):
        return False


def _assets_available(directory: str | Path) -> bool:
    try:
        for filename in _BRIDGE_ASSETS:
            path = Path(directory) / filename
            metadata = path.lstat()
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_size == 0 or not os.access(path, os.R_OK):
                return False
        return True
    except (TypeError, ValueError, OSError):
        return False


def collect_diagnostics(
    status: dict[str, Any],
    settings_dir: str | Path,
    runtime_dir: str | Path,
    bridge_assets_dir: str | Path,
    snapshot: dict[str, Any] | None = None,
    bindings: list[dict[str, Any]] | None = None,
    trainer_root: str | Path | None = None,
) -> dict[str, Any]:
    """Summarize existing state. Unknown data stays distinct from healthy data."""
    backend = status if isinstance(status, dict) else {}
    runtime = snapshot if isinstance(snapshot, dict) else {}
    raw_options = runtime.get("options")
    options = [item for item in raw_options[:256] if isinstance(item, dict)] if isinstance(raw_options, list) else []
    capabilities = runtime.get("capabilities")
    active = None
    if isinstance(bindings, list) and all(isinstance(item, dict) for item in bindings):
        active = [item for item in bindings if item.get("active", True) is True]
    return _public_report({
        "plugin_version": backend.get("version"),
        "python_version": backend.get("python_version"),
        "core_ready": backend.get("core_ready"),
        "runtime_ready": backend.get("runtime_ready"),
        "settings_writable": _writable(settings_dir),
        "runtime_writable": _writable(runtime_dir),
        "trainer_writable": _writable(trainer_root) if trainer_root is not None else None,
        "bridge_assets_ready": _assets_available(bridge_assets_dir),
        "bindings": len(active) if active is not None else None,
        "pending_bindings": sum(item.get("pending_confirmation") is True for item in active)
        if active is not None else None,
        "status": "idle" if snapshot is None else runtime.get("status"),
        "connected": runtime.get("connected"),
        "game_available": runtime.get("game_available"),
        "bridge_version": runtime.get("bridge_version"),
        "selection_snapshot_v2": isinstance(capabilities, list) and "selection_snapshot_v2" in capabilities,
        "guarded_commands": isinstance(capabilities, list) and all(
            name in capabilities for name in ("queued_command_guard_v1", "selection_source_v1")
        ),
        "options": len(options),
        "unknown_options": sum(item.get("kind") == "unknown" for item in options),
        "pending_commands": sum(
            any(item.get(field) is True for field in ("pending", "value_pending", "action_pending"))
            for item in options
        ),
        "choice_issues": sum(
            item.get("kind") == "select" and item.get("choice_status", "ready") != "ready" for item in options
        ),
    })


def _write_report(directory: Path, filename: str, data: bytes) -> None:
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or getattr(directory, "is_junction", lambda: False)():
        raise OSError("Unsafe diagnostics directory")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    # SteamOS supports directory-relative creation. Pin the directory while
    # writing and refuse a link swapped into its place after the initial check.
    directory_fd = None
    target: str | Path = directory / filename
    if os.name == "posix":
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        target = filename
    try:
        descriptor = os.open(target, flags, 0o600, dir_fd=directory_fd)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(data)
        except OSError:
            os.unlink(target, dir_fd=directory_fd)
            raise
    finally:
        if directory_fd is not None:
            os.close(directory_fd)


def export_diagnostics(settings_dir: str | Path, report: dict[str, Any]) -> str:
    """Return a local output path separately from the shareable JSON."""
    data = (json.dumps(_public_report(report), indent=2, sort_keys=True) + "\n").encode("utf-8")
    try:
        root = Path(settings_dir)
        if not root.is_absolute() or not root.is_dir():
            raise OSError("Missing plugin settings directory")
        directory = root.resolve(strict=True) / "diagnostics"
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        filename = f"TrainerDeck-{stamp}-{os.urandom(6).hex()}.json"
        _write_report(directory, filename, data)
        return str(directory / filename)
    except (OSError, TypeError, ValueError, RuntimeError):
        # Decky may display Python errors verbatim. Keep filenames out of them.
        raise OSError("无法保存诊断报告，请检查插件设置目录的写入权限") from None
