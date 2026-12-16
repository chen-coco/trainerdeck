"""Backend core for TrainerDeck.

The module deliberately uses only Python's standard library so that the Decky
runtime does not need pip packages. Network providers are isolated from
installation and binding logic to keep site-specific changes replaceable.
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import shutil
import ssl
import stat
import tempfile
import threading
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from functools import wraps
from http.client import HTTPException
from pathlib import Path, PurePosixPath
from typing import Any, Iterable


PLUGIN_VERSION = "1.0.0"
SCHEMA_VERSION = 3
SETTINGS_FILENAME = "settings.json"
BINDINGS_FILENAME = "bindings.json"
FAVORITES_FILENAME = "option-favorites.json"
METADATA_FILENAME = "trainerdeck.json"
MAX_FAVORITE_SCOPES = 4096
MAX_FAVORITES_PER_SCOPE = 512
MAX_FAVORITES_BYTES = 4 * 1024 * 1024
_CORE_STATE_LOCK = threading.RLock()
_FAVORITES_LOCK = threading.RLock()
OFFICIAL_HOSTS = {"flingtrainer.com", "www.flingtrainer.com"}
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    f"(KHTML, like Gecko) TrainerDeck/{PLUGIN_VERSION}"
)
MAX_REMOTE_TEXT_BYTES = 20 * 1024 * 1024
MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024
MAX_ARCHIVE_FILES = 1000
MAX_UNPACKED_BYTES = 512 * 1024 * 1024
SYSTEM_CA_BUNDLES = (
    "/etc/ssl/cert.pem",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
)
_SSL_CONTEXT: ssl.SSLContext | None = None

class TrainerDeckError(RuntimeError):
    """A user-facing backend failure."""


class _InstallationIndex:
    """One scan per request, preserving the newest-first fallback for old IDs."""

    def __init__(self, installations: list[dict[str, Any]]) -> None:
        self._entries: dict[tuple[str, str], dict[str, Any]] = {}
        for installation in installations:
            identity = installation["id"]
            folder = str(Path(installation["folder"]).resolve())
            self._entries.setdefault((identity, folder), installation)
            self._entries.setdefault((identity, ""), installation)

    def find(self, identity: str, folder: str = "") -> dict[str, Any] | None:
        key = str(Path(folder).resolve()) if folder else ""
        return self._entries.get((identity, key))


def _atomic_write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent,
    )
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _serialized_state(method):
    """Share one lock across core instances and worker threads in this backend."""
    @wraps(method)
    def wrapped(*args, **kwargs):
        with _CORE_STATE_LOCK:
            return method(*args, **kwargs)
    return wrapped


def _read_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return copy.deepcopy(default)
    except (OSError, json.JSONDecodeError):
        return copy.deepcopy(default)


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _safe_component(value: str, fallback: str = "trainer") -> str:
    cleaned = unicodedata.normalize("NFKC", str(value))
    cleaned = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    return (cleaned[:100] or fallback).strip()


def _normal_search_text(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value).casefold()
    return " ".join(re.findall(r"[\w]+", normalized, flags=re.UNICODE))


def _stable_id(*parts: str, length: int = 16) -> str:
    digest = hashlib.sha256("\0".join(parts).encode("utf-8")).hexdigest()
    return digest[:length]


def _trusted_ssl_context() -> ssl.SSLContext:
    """Use Decky's CA bundle, with verified system/default fallbacks."""

    global _SSL_CONTEXT
    if _SSL_CONTEXT is not None:
        return _SSL_CONTEXT

    candidates = [
        os.environ.get("SSL_CERT_FILE", ""),
        os.environ.get("REQUESTS_CA_BUNDLE", ""),
    ]
    try:
        # Decky Loader itself depends on certifi and uses the same bundle for
        # fetchNoCors. Keep this import lazy for non-Decky test environments.
        import certifi  # type: ignore[import-not-found]

        candidates.append(certifi.where())
    except (ImportError, OSError):
        pass
    candidates.extend(SYSTEM_CA_BUNDLES)

    seen: set[str] = set()
    for candidate in candidates:
        if not candidate:
            continue
        try:
            resolved = str(Path(candidate).expanduser().resolve())
            if resolved in seen or not Path(resolved).is_file():
                continue
            seen.add(resolved)
            _SSL_CONTEXT = ssl.create_default_context(cafile=resolved)
            return _SSL_CONTEXT
        except (OSError, ssl.SSLError):
            continue

    # This remains fully verified. If the frozen runtime has no usable trust
    # store, the request fails closed instead of disabling certificate checks.
    _SSL_CONTEXT = ssl.create_default_context()
    return _SSL_CONTEXT


_HTML_ENTITIES = {
    "amp": "&",
    "apos": "'",
    "copy": "\u00a9",
    "divide": "\u00f7",
    "gt": ">",
    "hellip": "\u2026",
    "laquo": "\u00ab",
    "ldquo": "\u201c",
    "lsquo": "\u2018",
    "lt": "<",
    "mdash": "\u2014",
    "middot": "\u00b7",
    "nbsp": "\u00a0",
    "ndash": "\u2013",
    "plusmn": "\u00b1",
    "quot": '"',
    "raquo": "\u00bb",
    "rdquo": "\u201d",
    "reg": "\u00ae",
    "rsquo": "\u2019",
    "times": "\u00d7",
    "trade": "\u2122",
}
_HTML_CHARREF_RE = re.compile(
    r"&(?:#(?P<decimal>[0-9]{1,8})|#[xX](?P<hex>[0-9A-Fa-f]{1,8})|"
    r"(?P<named>[A-Za-z][A-Za-z0-9]{1,31}));?"
)
_WINDOWS_1252_CHARREFS = {
    0x80: "\u20ac",
    0x82: "\u201a",
    0x83: "\u0192",
    0x84: "\u201e",
    0x85: "\u2026",
    0x86: "\u2020",
    0x87: "\u2021",
    0x88: "\u02c6",
    0x89: "\u2030",
    0x8A: "\u0160",
    0x8B: "\u2039",
    0x8C: "\u0152",
    0x8E: "\u017d",
    0x91: "\u2018",
    0x92: "\u2019",
    0x93: "\u201c",
    0x94: "\u201d",
    0x95: "\u2022",
    0x96: "\u2013",
    0x97: "\u2014",
    0x98: "\u02dc",
    0x99: "\u2122",
    0x9A: "\u0161",
    0x9B: "\u203a",
    0x9C: "\u0153",
    0x9E: "\u017e",
    0x9F: "\u0178",
}


def _decode_html_charrefs(value: str) -> str:
    """Decode the character references used by FLiNG without importing html.*."""

    def replace(match: re.Match[str]) -> str:
        named = match.group("named")
        if named is not None:
            return _HTML_ENTITIES.get(named.casefold(), match.group(0))

        raw_number = match.group("hex") or match.group("decimal") or ""
        radix = 16 if match.group("hex") is not None else 10
        try:
            codepoint = int(raw_number, radix)
        except ValueError:
            return match.group(0)
        if codepoint in _WINDOWS_1252_CHARREFS:
            return _WINDOWS_1252_CHARREFS[codepoint]
        if codepoint == 0 or codepoint > 0x10FFFF or 0xD800 <= codepoint <= 0xDFFF:
            return "\ufffd"
        return chr(codepoint)

    return _HTML_CHARREF_RE.sub(replace, value)


def _tag_end(markup: str, start: int) -> int:
    """Return the closing > while respecting quotes inside a tag."""

    quote = ""
    for index in range(start + 1, len(markup)):
        character = markup[index]
        if quote:
            if character == quote:
                quote = ""
        elif character in {'"', "'"}:
            quote = character
        elif character == ">":
            return index
    return -1


def _tag_attributes(source: str) -> list[tuple[str, str | None]]:
    attributes: list[tuple[str, str | None]] = []
    position = 0
    while position < len(source):
        while position < len(source) and source[position].isspace():
            position += 1
        if position >= len(source):
            break

        name_start = position
        while (
            position < len(source)
            and not source[position].isspace()
            and source[position] not in "=/<>"
        ):
            position += 1
        if position == name_start:
            position += 1
            continue
        name = source[name_start:position].casefold()
        while position < len(source) and source[position].isspace():
            position += 1

        value: str | None = None
        if position < len(source) and source[position] == "=":
            position += 1
            while position < len(source) and source[position].isspace():
                position += 1
            if position < len(source) and source[position] in {'"', "'"}:
                quote = source[position]
                position += 1
                value_start = position
                while position < len(source) and source[position] != quote:
                    position += 1
                value = source[value_start:position]
                if position < len(source):
                    position += 1
            else:
                value_start = position
                while position < len(source) and not source[position].isspace():
                    position += 1
                value = source[value_start:position]
            value = _decode_html_charrefs(value)
        attributes.append((name, value))
    return attributes


class _LightweightHTMLParser:
    """Small, forgiving HTML tokenizer for the two FLiNG extractors below."""

    RAW_TEXT_TAGS = {"script", "style"}
    TAG_NAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9:._-]*")

    def handle_starttag(
        self,
        tag: str,
        attrs: list[tuple[str, str | None]],
    ) -> None:
        pass

    def handle_data(self, data: str) -> None:
        pass

    def handle_endtag(self, tag: str) -> None:
        pass

    def feed(self, markup: str) -> None:
        position = 0
        while position < len(markup):
            tag_start = markup.find("<", position)
            if tag_start < 0:
                self.handle_data(_decode_html_charrefs(markup[position:]))
                return
            if tag_start > position:
                self.handle_data(_decode_html_charrefs(markup[position:tag_start]))

            if markup.startswith("<!--", tag_start):
                comment_end = markup.find("-->", tag_start + 4)
                if comment_end < 0:
                    return
                position = comment_end + 3
                continue

            end = _tag_end(markup, tag_start)
            if end < 0:
                self.handle_data(_decode_html_charrefs(markup[tag_start:]))
                return

            body = markup[tag_start + 1 : end].strip()
            if not body or body[0] in "!?":
                position = end + 1
                continue

            if body.startswith("/"):
                match = self.TAG_NAME_RE.match(body.lstrip("/ "))
                if match:
                    self.handle_endtag(match.group(0).casefold())
                    position = end + 1
                    continue
            else:
                match = self.TAG_NAME_RE.match(body)
                if match:
                    tag = match.group(0).casefold()
                    trailing_slash = len(body.rstrip()) - 1
                    slash_is_separator = (
                        trailing_slash >= match.end()
                        and body[trailing_slash] == "/"
                        and (
                            trailing_slash == match.end()
                            or body[trailing_slash - 1].isspace()
                            or body[trailing_slash - 1] in {'"', "'"}
                        )
                    )
                    attribute_source = body[match.end() :]
                    if slash_is_separator:
                        attribute_source = body[match.end() : trailing_slash]
                    self.handle_starttag(tag, _tag_attributes(attribute_source))
                    position = end + 1
                    if slash_is_separator:
                        self.handle_endtag(tag)
                    elif tag in self.RAW_TEXT_TAGS:
                        closing = re.search(
                            rf"</\s*{re.escape(tag)}\s*>",
                            markup[position:],
                            flags=re.IGNORECASE,
                        )
                        if closing is None:
                            self.handle_data(markup[position:])
                            return
                        self.handle_data(markup[position : position + closing.start()])
                        self.handle_endtag(tag)
                        position += closing.end()
                    continue

            # A malformed tag-like fragment is text, not a reason to drop the page.
            self.handle_data(_decode_html_charrefs(markup[tag_start : end + 1]))
            position = end + 1


class _AnchorParser(_LightweightHTMLParser):
    def __init__(self) -> None:
        self.links: list[tuple[str, str]] = []
        self._href: str | None = None
        self._text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.casefold() == "a" and self._href is None:
            attributes = dict(attrs)
            self._href = attributes.get("href")
            self._text = []

    def handle_data(self, data: str) -> None:
        if self._href is not None:
            self._text.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag.casefold() == "a" and self._href is not None:
            text = re.sub(r"\s+", " ", " ".join(self._text)).strip()
            self.links.append((self._href, text))
            self._href = None
            self._text = []


class _TrainerPageParser(_AnchorParser):
    BLOCK_TAGS = {
        "br",
        "div",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "li",
        "p",
        "section",
        "td",
        "tr",
    }
    IGNORED_TAGS = {"noscript", "script", "style", "svg", "template"}

    def __init__(self) -> None:
        super().__init__()
        self.text_parts: list[str] = []
        self._ignored_tags: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lowered = tag.casefold()
        if self._ignored_tags:
            if lowered in self.IGNORED_TAGS:
                self._ignored_tags.append(lowered)
            return
        if lowered in self.IGNORED_TAGS:
            self._ignored_tags.append(lowered)
            return
        super().handle_starttag(tag, attrs)
        if lowered == "br":
            self.text_parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._ignored_tags:
            return
        super().handle_data(data)
        if data.strip():
            self.text_parts.append(data.strip())

    def handle_endtag(self, tag: str) -> None:
        lowered = tag.casefold()
        if self._ignored_tags:
            if lowered in self._ignored_tags:
                ignored_index = len(self._ignored_tags) - 1 - self._ignored_tags[::-1].index(
                    lowered
                )
                del self._ignored_tags[ignored_index:]
            return
        super().handle_endtag(tag)
        if lowered in self.BLOCK_TAGS:
            self.text_parts.append("\n")

    def lines(self) -> list[str]:
        joined = " ".join(self.text_parts)
        joined = re.sub(r"[ \t]*\n[ \t]*", "\n", joined)
        return [
            re.sub(r"\s+", " ", line).strip()
            for line in joined.splitlines()
            if line.strip()
        ]


class TrainerDeckCore:
    def __init__(
        self,
        settings_dir: str | Path,
        runtime_dir: str | Path,
        user_home: str | Path,
        user_name: str = "deck",
    ) -> None:
        self.settings_dir = Path(settings_dir).resolve()
        self.runtime_dir = Path(runtime_dir).resolve()
        self.user_home = Path(user_home).resolve()
        self.user_name = user_name
        self.settings_path = self.settings_dir / SETTINGS_FILENAME
        self.bindings_path = self.settings_dir / BINDINGS_FILENAME
        self.bindings_backup_path = self.settings_dir / (BINDINGS_FILENAME + ".bak")
        self.favorites_path = self.settings_dir / FAVORITES_FILENAME
        self.settings_dir.mkdir(parents=True, exist_ok=True)
        self.runtime_dir.mkdir(parents=True, exist_ok=True)

    def _defaults(self) -> dict[str, Any]:
        return {
            "schema_version": SCHEMA_VERSION,
            "trainer_root": str(self.user_home / "Downloads" / "trainer"),
            "auto_search_and_add": False,
            "restore_input_on_qam_close": False,
        }

    def get_settings(self) -> dict[str, Any]:
        loaded = _read_json(self.settings_path, self._defaults())
        if not isinstance(loaded, dict):
            loaded = {}
        merged = self._defaults()
        merged.update({key: loaded[key] for key in merged if key in loaded})
        try:
            loaded_schema = int(loaded.get("schema_version", 0))
        except (TypeError, ValueError):
            loaded_schema = 0
        legacy_defaults = {
            str(self.user_home / "Documents" / "TrainerDeck"),
            str(self.user_home / "trainer"),
        }
        if (
            loaded_schema < SCHEMA_VERSION
            and merged.get("trainer_root") in legacy_defaults
        ):
            legacy_root = Path(str(merged["trainer_root"]))
            has_existing_trainers = legacy_root.is_dir() and any(
                legacy_root.rglob(METADATA_FILENAME)
            )
            if not has_existing_trainers:
                merged["trainer_root"] = self._defaults()["trainer_root"]
        merged["schema_version"] = SCHEMA_VERSION
        try:
            self._validated_trainer_root(merged["trainer_root"]).mkdir(
                parents=True,
                exist_ok=True,
            )
        except (OSError, TrainerDeckError):
            pass
        return merged

    def _allowed_trainer_roots(self) -> list[Path]:
        roots = [self.user_home, self.runtime_dir]
        if os.name != "nt":
            roots.append(Path("/run/media") / self.user_name)
        return [root.resolve() for root in roots]

    def _validated_trainer_root(self, value: Any) -> Path:
        if not isinstance(value, str) or not value.strip():
            raise TrainerDeckError("修改器目录不能为空")
        candidate = Path(value).expanduser()
        if not candidate.is_absolute():
            raise TrainerDeckError("修改器目录必须是绝对路径")
        resolved = candidate.resolve()
        if not any(_is_within(resolved, root) for root in self._allowed_trainer_roots()):
            allowed = "、".join(str(root) for root in self._allowed_trainer_roots())
            raise TrainerDeckError(f"目录必须位于以下可写位置之一：{allowed}")
        return resolved

    @_serialized_state
    def save_settings(self, settings: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(settings, dict):
            raise TrainerDeckError("设置格式无效")
        current = self.get_settings()
        if "trainer_root" in settings:
            new_root = str(self._validated_trainer_root(settings["trainer_root"]))
            if new_root != current["trainer_root"] and any(
                binding.get("active", True) and not binding.get("installation_folder")
                for binding in self._strict_bindings().values()
            ):
                raise TrainerDeckError("旧版绑定缺少安装目录，请先恢复并解除旧版绑定再更换下载目录")
            current["trainer_root"] = new_root
        if "auto_search_and_add" in settings:
            if not isinstance(settings["auto_search_and_add"], bool):
                raise TrainerDeckError("auto_search_and_add 必须是布尔值")
            current["auto_search_and_add"] = settings[
                "auto_search_and_add"
            ]
        if "restore_input_on_qam_close" in settings:
            if not isinstance(settings["restore_input_on_qam_close"], bool):
                raise TrainerDeckError(
                    "restore_input_on_qam_close 必须是布尔值"
                )
            current["restore_input_on_qam_close"] = settings[
                "restore_input_on_qam_close"
            ]
        current["schema_version"] = SCHEMA_VERSION
        Path(current["trainer_root"]).mkdir(parents=True, exist_ok=True)
        _atomic_write_json(self.settings_path, current)
        return current

    @staticmethod
    def _favorite_scope(app_id: int, trainer_sha256: str) -> str:
        if type(app_id) is not int or not 0 < app_id <= 0xFFFFFFFF:
            raise TrainerDeckError("Steam AppID 无效")
        if not isinstance(trainer_sha256, str) or not re.fullmatch(
            r"[0-9a-fA-F]{64}", trainer_sha256,
        ):
            raise TrainerDeckError("修改器指纹无效，请等待面板连接后再收藏")
        return f"{app_id}:{trainer_sha256.lower()}"

    @staticmethod
    def _valid_option_id(option_id: Any) -> bool:
        return (
            isinstance(option_id, str)
            and 0 < len(option_id) <= 128
            and bool(option_id.strip())
            and not any(
                ord(character) < 32 or ord(character) == 127
                for character in option_id
            )
        )

    def _favorite_records(self) -> dict[str, list[str]]:
        try:
            if self.favorites_path.stat().st_size > MAX_FAVORITES_BYTES:
                raise TrainerDeckError("收藏文件过大，请检查收藏数据")
            stored = json.loads(self.favorites_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as error:
            raise TrainerDeckError("无法读取收藏数据，请检查收藏文件") from error
        if (
            not isinstance(stored, dict)
            or type(stored.get("schema_version")) is not int
            or stored.get("schema_version") != 1
            or not isinstance(stored.get("favorites"), dict)
        ):
            raise TrainerDeckError("收藏数据格式无效")
        records = stored["favorites"]
        if len(records) > MAX_FAVORITE_SCOPES:
            raise TrainerDeckError("收藏分组数量超出限制")
        for scope, options in records.items():
            if not isinstance(scope, str) or not re.fullmatch(
                r"[1-9][0-9]{0,9}:[0-9a-f]{64}", scope,
            ):
                raise TrainerDeckError("收藏数据格式无效")
            if (
                int(scope.split(":", 1)[0]) > 0xFFFFFFFF
                or not isinstance(options, list)
                or len(options) > MAX_FAVORITES_PER_SCOPE
            ):
                raise TrainerDeckError("收藏数据格式无效")
            if not all(self._valid_option_id(option) for option in options):
                raise TrainerDeckError("收藏数据格式无效")
        return records

    def get_option_favorites(self, app_id: int, trainer_sha256: str) -> list[str]:
        scope = self._favorite_scope(app_id, trainer_sha256)
        with _FAVORITES_LOCK:
            return sorted(set(self._favorite_records().get(scope, [])))

    def set_option_favorite(
        self, app_id: int, trainer_sha256: str, option_id: str, favorite: bool,
    ) -> list[str]:
        scope = self._favorite_scope(app_id, trainer_sha256)
        if not self._valid_option_id(option_id) or type(favorite) is not bool:
            raise TrainerDeckError("收藏选项格式无效")
        with _FAVORITES_LOCK:
            records = self._favorite_records()
            options = set(records.get(scope, []))
            if favorite:
                options.add(option_id)
            else:
                options.discard(option_id)
            if len(options) > MAX_FAVORITES_PER_SCOPE:
                raise TrainerDeckError("单个修改器最多收藏 512 项")
            if options:
                records[scope] = sorted(options)
            else:
                records.pop(scope, None)
            value = {"schema_version": 1, "favorites": records}
            byte_count = len(
                json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8")
            ) + 1
            if len(records) > MAX_FAVORITE_SCOPES or byte_count > MAX_FAVORITES_BYTES:
                raise TrainerDeckError("收藏数量超出存储限制，请先取消部分收藏")
            _atomic_write_json(self.favorites_path, value)
            return sorted(options)

    @staticmethod
    def _request(url: str, timeout: int = 20) -> urllib.response.addinfourl:
        request = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "text/html,application/json;q=0.9,*/*;q=0.8",
            },
        )
        return urllib.request.urlopen(
            request,
            timeout=timeout,
            context=_trusted_ssl_context(),
        )

    @classmethod
    def _fetch_text(
        cls,
        url: str,
        max_bytes: int = MAX_REMOTE_TEXT_BYTES,
        timeout: int = 12,
    ) -> str:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != "https" or not parsed.netloc:
            raise TrainerDeckError("只允许读取 HTTPS 地址")
        try:
            with cls._request(url, timeout=timeout) as response:
                data = response.read(max_bytes + 1)
                if len(data) > max_bytes:
                    raise TrainerDeckError("远程响应超过大小上限")
                charset = response.headers.get_content_charset() or "utf-8"
                return data.decode(charset, errors="replace")
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise TrainerDeckError(f"网络请求失败：{error}") from error

    @staticmethod
    def _official_url(url: str) -> bool:
        try:
            parsed = urllib.parse.urlparse(url)
            return parsed.scheme == "https" and parsed.hostname in OFFICIAL_HOSTS
        except ValueError:
            return False

    def _search_official(self, query: str) -> list[dict[str, Any]]:
        search_url = "https://flingtrainer.com/?" + urllib.parse.urlencode(
            {"s": query}
        )
        parser = _AnchorParser()
        parser.feed(self._fetch_text(search_url))
        query_text = _normal_search_text(query)
        query_tokens = set(query_text.split())
        candidates: list[tuple[int, dict[str, Any]]] = []
        seen: set[str] = set()

        for raw_href, raw_title in parser.links:
            try:
                href = urllib.parse.urljoin(search_url, raw_href)
                parsed = urllib.parse.urlparse(href)
            except ValueError:
                continue
            title = raw_title.strip()
            if (
                not self._official_url(href)
                or "/trainer/" not in parsed.path
                or "trainer" not in title.casefold()
                or href in seen
            ):
                continue
            seen.add(href)
            game_name = re.sub(
                r"\s*[-–—]?\s*trainer.*$",
                "",
                title,
                flags=re.IGNORECASE,
            ).strip()
            searchable = _normal_search_text(game_name)
            searchable_tokens = set(searchable.split())
            overlap = len(query_tokens & searchable_tokens)
            coverage = overlap / max(1, len(query_tokens))
            if query_text == searchable:
                score = 1000
            elif query_text and query_text in searchable:
                score = 500
            else:
                score = 100 * overlap
            if query_tokens and coverage < 0.6:
                continue
            candidates.append(
                (
                    score,
                    {
                        "id": _stable_id("fling-official", href),
                        "provider": "fling-official",
                        "game_name": game_name or title,
                        "title": title,
                        "version": "",
                        "page_url": href,
                        "download_url": "",
                    },
                )
            )

        candidates.sort(key=lambda item: (-item[0], item[1]["title"]))
        return [entry for _, entry in candidates[:12]]

    def search_trainers(self, query: str) -> dict[str, Any]:
        query = re.sub(r"\s+", " ", str(query)).strip()[:120]
        if len(query) < 2:
            raise TrainerDeckError("搜索词至少需要 2 个字符")
        warnings: list[str] = []
        entries: list[dict[str, Any]] = []

        try:
            entries.extend(self._search_official(query))
        except TrainerDeckError as error:
            warnings.append(f"FLiNG 官方站搜索失败：{error}")

        deduplicated: list[dict[str, Any]] = []
        seen: set[str] = set()
        for entry in entries:
            identity = entry.get("page_url") or entry.get("download_url") or entry["id"]
            if identity in seen:
                continue
            seen.add(identity)
            deduplicated.append(entry)
            if len(deduplicated) >= 20:
                break
        if not deduplicated and not re.search(r"[A-Za-z]", query):
            warnings.append(
                "FLiNG 官方索引使用英文游戏名；请使用 Steam 英文名搜索"
            )
        return {"items": deduplicated, "warnings": warnings}

    def _page_details(self, entry: dict[str, Any]) -> dict[str, Any]:
        page_url = str(entry.get("page_url") or "")
        if not self._official_url(page_url):
            raise TrainerDeckError("官方页面地址无效")
        parser = _TrainerPageParser()
        parser.feed(self._fetch_text(page_url))

        downloads: list[tuple[str, str]] = []
        for raw_href, title in parser.links:
            try:
                href = urllib.parse.urljoin(page_url, raw_href)
                parsed = urllib.parse.urlparse(href)
            except ValueError:
                continue
            if (
                self._official_url(href)
                and parsed.path.startswith("/downloads/")
                and href not in {item[0] for item in downloads}
            ):
                downloads.append((href, title))
        if not downloads:
            raise TrainerDeckError("页面中没有找到可下载的独立修改器")

        version = str(entry.get("version") or "")
        for line in parser.lines():
            if not version:
                version_match = re.search(
                    r"Game Version:\s*(.+?)(?:\s*[·|]\s*|$)",
                    line,
                    flags=re.IGNORECASE,
                )
                if version_match:
                    version = version_match.group(1).strip()

        download_url, download_title = downloads[0]
        detailed = copy.deepcopy(entry)
        detailed["download_url"] = download_url
        detailed["download_name"] = download_title
        detailed["version"] = version
        return detailed

    @staticmethod
    def _content_disposition_name(response: Any) -> str:
        try:
            return response.headers.get_filename() or ""
        except (AttributeError, KeyError, TypeError):
            return ""

    def _download_to_file(
        self,
        url: str,
        destination: Path,
        max_bytes: int,
        official_only: bool,
        *,
        selected_version: bool = False,
    ) -> tuple[str, str, str]:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme != "https" or not parsed.netloc:
            raise TrainerDeckError("下载地址必须使用 HTTPS")
        if official_only and not self._official_url(url):
            raise TrainerDeckError("官方来源跳转到了非官方域名")

        request = urllib.request.Request(
            url,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/octet-stream,application/zip,*/*;q=0.8",
                "Referer": "https://flingtrainer.com/",
            },
        )
        digest = hashlib.sha256()
        written = 0
        try:
            if selected_version:
                from trainerdeck_versions import open_official

                response = open_official(request, timeout=45)
            else:
                response = urllib.request.urlopen(
                    request, timeout=45, context=_trusted_ssl_context(),
                )
            with response:
                final_url = response.geturl()
                if urllib.parse.urlparse(final_url).scheme != "https":
                    raise TrainerDeckError("下载重定向到了非 HTTPS 地址")
                if official_only and not self._official_url(final_url):
                    raise TrainerDeckError("官方来源跳转到了非官方域名")
                if getattr(response, "status", None) == 206:
                    raise TrainerDeckError("服务器只返回了部分文件，请重新下载")
                length_header = response.headers.get("Content-Length")
                expected_size = int(length_header) if length_header is not None else None
                if expected_size is not None and expected_size < 0:
                    raise TrainerDeckError("下载文件长度无效")
                if expected_size is not None and expected_size > max_bytes:
                    raise TrainerDeckError("文件超过安全下载大小上限")
                suggested_name = self._content_disposition_name(response)
                content_type = response.headers.get_content_type()
                with destination.open("wb") as output:
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > max_bytes:
                            raise TrainerDeckError("文件超过安全下载大小上限")
                        digest.update(chunk)
                        output.write(chunk)
                # A bounded HTTPResponse.read() can reach EOF without raising
                # IncompleteRead. Do not install a truncated direct EXE as valid.
                if expected_size is not None and written != expected_size:
                    raise TrainerDeckError("下载文件不完整，请重新下载")
                return suggested_name, content_type, digest.hexdigest()
        except (TrainerDeckError, HTTPException, OSError, ValueError) as error:
            destination.unlink(missing_ok=True)
            if isinstance(error, TrainerDeckError):
                raise
            raise TrainerDeckError(f"修改器下载失败：{error}") from error

    @staticmethod
    def _safe_extract_zip(archive: Path, destination: Path) -> None:
        with zipfile.ZipFile(archive) as zipped:
            members = zipped.infolist()
            if len(members) > MAX_ARCHIVE_FILES:
                raise TrainerDeckError("压缩包文件数量异常")
            total_size = 0
            for member in members:
                normalized_name = member.filename.replace("\\", "/")
                member_path = PurePosixPath(normalized_name)
                if (
                    member_path.is_absolute()
                    or ".." in member_path.parts
                    or re.match(r"^[A-Za-z]:", normalized_name)
                ):
                    raise TrainerDeckError("压缩包包含越界路径")
                mode = member.external_attr >> 16
                if (mode & 0o170000) == 0o120000:
                    raise TrainerDeckError("压缩包包含不允许的符号链接")
                total_size += member.file_size
                if total_size > MAX_UNPACKED_BYTES:
                    raise TrainerDeckError("压缩包解压后超过大小上限")
            zipped.extractall(destination)

    @staticmethod
    def _find_trainer_executable(root: Path) -> Path:
        executables = [
            path
            for path in root.rglob("*")
            if path.is_file() and path.suffix.casefold() == ".exe"
        ]
        if not executables:
            raise TrainerDeckError("下载内容中没有找到修改器 EXE")

        def rank(path: Path) -> tuple[int, int, str]:
            lowered = path.name.casefold()
            unwanted = any(
                word in lowered
                for word in ("unins", "uninstall", "updater", "crashreport")
            )
            trainer_named = "trainer" in lowered
            return (1 if unwanted else 0, 0 if trainer_named else 1, lowered)

        return sorted(executables, key=rank)[0]

    @staticmethod
    def _direct_executable_name(
        suggested_name: str,
        download_url: str,
        entry: dict[str, Any],
    ) -> str:
        """Choose a safe, meaningful filename for a directly downloaded PE."""

        def clean(value: Any, *, allow_extensionless: bool) -> str:
            raw = urllib.parse.unquote(str(value or "")).strip()
            leaf = raw.replace("\\", "/").rsplit("/", 1)[-1].strip()
            if not leaf:
                return ""
            lowered = leaf.casefold()
            if lowered.endswith(".exe"):
                leaf = leaf[:-4]
            elif "." in leaf and not allow_extensionless:
                return ""
            elif not allow_extensionless:
                return ""
            stem = _safe_component(leaf, fallback="")[:96].rstrip(" .")
            if not stem:
                return ""
            if stem.casefold() in {
                "con",
                "prn",
                "aux",
                "nul",
                "com1",
                "com2",
                "com3",
                "com4",
                "com5",
                "com6",
                "com7",
                "com8",
                "com9",
                "lpt1",
                "lpt2",
                "lpt3",
                "lpt4",
                "lpt5",
                "lpt6",
                "lpt7",
                "lpt8",
                "lpt9",
            }:
                stem = f"_{stem}"
            return f"{stem}.exe"

        parsed_path_name = ""
        try:
            parsed_path_name = PurePosixPath(
                urllib.parse.urlparse(download_url).path
            ).name
        except ValueError:
            pass

        strict_candidates = (suggested_name, parsed_path_name)
        for candidate in strict_candidates:
            cleaned = clean(candidate, allow_extensionless=False)
            if cleaned:
                return cleaned

        descriptive_candidates = (
            entry.get("download_name"),
            entry.get("title"),
            entry.get("game_name"),
        )
        for candidate in descriptive_candidates:
            cleaned = clean(candidate, allow_extensionless=True)
            if cleaned:
                return cleaned
        return "trainer.exe"

    def _prepare_payload(
        self,
        payload: Path,
        extract_root: Path,
        direct_executable_name: str = "trainer.exe",
    ) -> Path:
        if zipfile.is_zipfile(payload):
            self._safe_extract_zip(payload, extract_root)
            return self._find_trainer_executable(extract_root)

        with payload.open("rb") as payload_file:
            signature = payload_file.read(8)
        if signature[:2] == b"MZ":
            direct = extract_root / direct_executable_name
            if direct.parent != extract_root or direct.suffix.casefold() != ".exe":
                raise TrainerDeckError("下载文件名无效")
            shutil.copy2(payload, direct)
            return direct
        if signature.startswith(b"Rar!\x1a\x07"):
            raise TrainerDeckError("当前 MVP 尚不支持 RAR；请使用 ZIP 版本或先手动解压")
        raise TrainerDeckError("下载内容不是受支持的 ZIP 或 EXE")

    @staticmethod
    def _next_available(path: Path) -> Path:
        if not path.exists():
            return path
        for index in range(2, 1000):
            candidate = path.with_name(f"{path.name}-{index}")
            if not candidate.exists():
                return candidate
        raise TrainerDeckError("目标目录中存在过多同名版本")

    def download_trainer(self, raw_entry: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(raw_entry, dict):
            raise TrainerDeckError("搜索结果格式无效")
        entry = copy.deepcopy(raw_entry)
        provider = str(entry.get("provider") or "")
        if provider == "fling-official" or (
            entry.get("page_url") and not entry.get("download_url")
        ):
            entry = self._page_details(entry)
        return self._install_download(entry)

    def download_trainer_version(
        self, installation_id: str, installation_folder: str, candidate_id: str,
    ) -> dict[str, Any]:
        from trainerdeck_versions import selected_version_entry

        entry = selected_version_entry(self, installation_id, installation_folder, candidate_id)
        return self._install_download(entry, selected_version=True)

    def _install_download(
        self, entry: dict[str, Any], *, selected_version: bool = False,
    ) -> dict[str, Any]:
        provider = str(entry.get("provider") or "")
        download_url = str(entry.get("download_url") or "")
        if not download_url:
            raise TrainerDeckError("这个结果没有可用下载地址")
        settings = self.get_settings()
        trainer_root = self._validated_trainer_root(settings["trainer_root"])
        trainer_root.mkdir(parents=True, exist_ok=True)

        with tempfile.TemporaryDirectory(dir=self.runtime_dir) as temporary_name:
            temporary = Path(temporary_name)
            payload = temporary / "payload.bin"
            options = {"official_only": provider == "fling-official"}
            if selected_version:
                options["selected_version"] = True
            suggested_name, content_type, sha256 = self._download_to_file(
                download_url,
                payload,
                max_bytes=MAX_DOWNLOAD_BYTES,
                **options,
            )
            expected_hash = str(entry.get("sha256") or "").casefold()
            if expected_hash and expected_hash != sha256:
                raise TrainerDeckError("下载文件的 SHA-256 与预期值不一致")

            extract_root = temporary / "extracted"
            extract_root.mkdir()
            direct_executable_name = self._direct_executable_name(
                suggested_name,
                download_url,
                entry,
            )
            executable = self._prepare_payload(
                payload,
                extract_root,
                direct_executable_name,
            )
            relative_executable = executable.relative_to(extract_root)
            game_dir = trainer_root / _safe_component(
                str(entry.get("game_name") or entry.get("title") or "trainer")
            )
            version_name = _safe_component(
                str(
                    entry.get("version")
                    or entry.get("download_name")
                    or suggested_name
                    or entry.get("title")
                    or "latest"
                ),
                fallback="latest",
            )
            installation_id = _stable_id(
                sha256,
                str(entry.get("game_name") or ""),
                str(entry.get("version") or ""),
                length=24,
            )
            metadata = {
                "schema_version": SCHEMA_VERSION,
                "id": installation_id,
                "provider": provider or "external",
                "game_name": str(entry.get("game_name") or entry.get("title") or ""),
                "title": str(entry.get("title") or entry.get("game_name") or ""),
                "version": str(entry.get("version") or ""),
                "page_url": str(entry.get("page_url") or ""),
                "download_url": download_url,
                "download_name": suggested_name
                or str(entry.get("download_name") or "")
                or direct_executable_name,
                "content_type": content_type,
                "sha256": sha256,
                "executable_relative": relative_executable.as_posix(),
                "installed_at": datetime.now(timezone.utc).isoformat(),
            }
            # Copy off the state lock. Readers must never see a staging folder
            # as the live installation, even when two downloads finish together.
            game_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".", suffix=".staging", dir=game_dir) as scratch:
                staging = Path(scratch) / "payload"
                shutil.copytree(extract_root, staging)
                _atomic_write_json(staging / METADATA_FILENAME, metadata)
                with _CORE_STATE_LOCK:
                    target = self._next_available(game_dir / version_name)
                    os.replace(staging, target)

        return self._installation_record(target, metadata)

    @staticmethod
    def _installation_record(folder: Path, metadata: dict[str, Any]) -> dict[str, Any]:
        executable = folder / str(metadata.get("executable_relative") or "")
        public_fields = (
            "schema_version",
            "id",
            "provider",
            "game_name",
            "title",
            "version",
            "page_url",
            "download_url",
            "download_name",
            "content_type",
            "sha256",
            "executable_relative",
            "installed_at",
        )
        record = {
            field: copy.deepcopy(metadata[field])
            for field in public_fields
            if field in metadata
        }
        record["folder"] = str(folder)
        record["executable"] = str(executable)
        return record

    def _read_installation(self, metadata_path: Path) -> dict[str, Any] | None:
        """Isolate one damaged installation without masking binding-file errors."""
        try:
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            if not isinstance(metadata, dict) or not isinstance(metadata.get("id"), str) or not metadata["id"]:
                return None
            relative = metadata.get("executable_relative")
            if not isinstance(relative, str) or not relative:
                return None
            folder = metadata_path.parent
            # Older manifests can omit optional fields or store nulls.
            record = self._installation_record(
                folder, {key: value for key, value in metadata.items() if value is not None},
            )
            for field, value in record.items():
                if field == "schema_version":
                    if type(value) is not int:
                        return None
                    continue
                if not isinstance(value, str) or "\0" in value:
                    return None
                value.encode("utf-8")
            executable = Path(record["executable"])
            if executable.is_file() and _is_within(executable.resolve(), folder.resolve()):
                return record
        except (OSError, ValueError, RuntimeError):
            # Includes truncated UTF-8, JSON errors and excessive nesting.
            pass
        return None

    def _saved_installation(self, binding: dict[str, Any]) -> dict[str, Any] | None:
        """A new download location does not move previously bound files."""
        saved = binding.get("installation_folder")
        if not saved or not binding.get("active", True):
            return None
        try:
            folder = self._validated_trainer_root(saved)
            if folder != Path(saved):
                return None
            record = self._read_installation(folder / METADATA_FILENAME)
        except (OSError, ValueError, RuntimeError):
            return None
        if record and record["id"] == (binding.get("installation_id") or binding.get("id")):
            return record
        return None

    @_serialized_state
    def list_installed(self) -> list[dict[str, Any]]:
        settings = self.get_settings()
        root = self._validated_trainer_root(settings["trainer_root"])
        if not root.exists():
            return []
        records: list[dict[str, Any]] = []
        for metadata_path in root.rglob(METADATA_FILENAME):
            if any(
                name.startswith(".") and name.endswith(".staging")
                for name in metadata_path.relative_to(root).parts
            ):
                continue
            record = self._read_installation(metadata_path)
            if record is not None:
                records.append(record)
        records.sort(
            key=lambda record: str(record.get("installed_at") or ""),
            reverse=True,
        )
        return records

    @_serialized_state
    def get_installation(
        self, installation_id: str, installation_folder: str = "",
    ) -> dict[str, Any]:
        wanted = str(installation_id)
        if not isinstance(installation_folder, str):
            raise TrainerDeckError("修改器安装目录无效")
        folder = str(Path(installation_folder).resolve()) if installation_folder else ""
        installation = next(
            (
                item
                for item in self.list_installed()
                if item["id"] == wanted
                and (not folder or str(Path(item["folder"]).resolve()) == folder)
            ),
            None,
        )
        if installation is None and folder:
            for binding in self._strict_bindings().values():
                if (binding.get("installation_folder") == folder
                        and (binding.get("installation_id") or binding.get("id")) == wanted):
                    installation = self._saved_installation(binding)
                    if installation is not None:
                        break
        if installation is None:
            raise TrainerDeckError("找不到已安装修改器")
        return installation

    @staticmethod
    def _reject_link(path: Path) -> os.stat_result:
        information = path.lstat()
        if stat.S_ISLNK(information.st_mode) or getattr(
            information, "st_file_attributes", 0,
        ) & 0x400:
            raise TrainerDeckError("安装目录包含符号链接或目录联接，无法安全清理")
        return information

    @staticmethod
    def _assert_installation_not_running(
        folder: Path, executable: Path, process_root: Path = Path("/proc"),
        process_user_id: int | None = None,
    ) -> None:
        """Check live Linux processes, including Wine's external cached EXE.

        The launcher gives cached trainers their original working directory and
        TRAINERDECK_BRIDGE_MANIFEST. Both are necessary: cached argv can point
        outside the installation, while fail-open launches have no manifest env.
        """
        if os.name == "nt" and process_root == Path("/proc"):
            return  # Production Decky uses Linux; Windows has no /proc surface.
        normalized = str(folder.resolve()).replace("\\", "/").rstrip("/").casefold()
        # A version name must not match a sibling such as v1-2. Allow quoted
        # shell arguments and Wine's Z: prefix without accepting path substrings.
        reference = re.compile(
            r"(?:^|[\s\x00\"'=:(])" + re.escape(normalized)
            + r"(?=$|[/\x00\"'])"
        )
        # Wine may keep Windows cwd/environment outside Linux /proc. Its cached
        # argv still contains this generation directory, derived from the EXE
        # hash (the installation metadata hash instead describes the archive).
        digest = hashlib.sha256()
        executable_missing = False
        executable_hash = ""
        try:
            with executable.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            executable_hash = digest.hexdigest()
        except FileNotFoundError:
            # An incomplete installation is still removable. The metadata's
            # sha256 describes the downloaded archive, not this EXE, so never
            # use it to exclude a potentially matching cached Wine process.
            # A retained manifest can describe an older generation as well;
            # with no EXE, match every cache generation of the same filename.
            executable_missing = True
        except OSError as error:
            raise TrainerDeckError("无法检查修改器进程，请稍后重试") from error
        cached_executable = re.compile(
            r"/" + (re.escape(executable_hash[:16]) if executable_hash else r"[0-9a-f]{16}")
            + r"-a[0-9]+-s[0-9a-f]{16}/"
            + re.escape(executable.name.casefold()) + r"(?=$|[\s\x00\"'])"
        )

        def matches(value: str) -> bool:
            normalized_value = value.replace("\\", "/").casefold()
            return bool(
                reference.search(normalized_value)
                or cached_executable.search(normalized_value)
            )

        def read_process_file(path: Path) -> str:
            with path.open("rb") as stream:
                data = stream.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024:
                raise OSError("process metadata exceeds the inspection limit")
            return os.fsdecode(data)

        try:
            processes = list(process_root.iterdir())
        except OSError as error:
            raise TrainerDeckError(
                "无法检查运行中的修改器，请确认游戏和修改器已退出后重试"
            ) from error
        names = {executable.name.casefold(), "trainerdeckbridgelauncher.exe"}
        short_names = {os.fsdecode(name.encode("utf-8")[:15]) for name in names}
        for process in processes:
            if not process.name.isdigit():
                continue
            command = ""
            command_unreadable = False
            try:
                command = read_process_file(process / "cmdline")
            except FileNotFoundError:
                continue  # Processes may exit between enumeration and inspection.
            except OSError:
                command_unreadable = True
            if matches(command):
                raise TrainerDeckError("这个修改器仍在运行，请退出游戏和修改器后再清理")

            paths: list[str] = []
            inaccessible = False
            for field in ("exe", "cwd"):
                try:
                    value = os.readlink(process / field)
                    paths.append(value)
                    if matches(value.removesuffix(" (deleted)")):
                        raise TrainerDeckError("这个修改器仍在运行，请退出游戏和修改器后再清理")
                except FileNotFoundError:
                    continue
                except OSError:
                    inaccessible = True
            try:
                comm = read_process_file(process / "comm").strip().casefold()
            except OSError:
                comm = ""
            arguments = [
                part.strip("\"'").replace("\\", "/").rsplit("/", 1)[-1].casefold()
                for part in command.split("\0") if part
            ]
            plausible_trainer = comm in short_names or any(
                argument in names for argument in arguments
            )
            if executable_missing and plausible_trainer:
                # Without the original EXE its name is the only identity for
                # ordinary (non-generation-cache) launches. Do not assume a
                # readable same-name process is unrelated, even without env.
                raise TrainerDeckError("这个修改器或同名启动器仍在运行，请退出后再清理")
            other_executable = not plausible_trainer and any(
                argument.endswith(".exe") and argument not in names
                for argument in arguments
            )
            # Ignore inaccessible unrelated Steam/kernel/other-user processes.
            # Read environments only for Wine/EXE candidates, never treat an
            # unrelated process's permission error as proof this trainer is busy.
            wine_process = plausible_trainer or comm.startswith("wine") or any(
                "wine" in Path(path).name.casefold() for path in paths
            ) or any(
                argument.endswith(".exe") or argument.startswith("wine")
                for argument in arguments
            )
            if not wine_process:
                continue
            environment_unreadable = False
            try:
                environment = read_process_file(process / "environ")
                for value in environment.split("\0"):
                    if value.startswith((
                        "TRAINERDECK_BRIDGE_MANIFEST=", "PROTON_REMOTE_DEBUG_CMD=",
                    )) and matches(value.split("=", 1)[1]):
                        raise TrainerDeckError("这个修改器仍在运行，请退出游戏和修改器后再清理")
            except FileNotFoundError:
                continue
            except OSError:
                environment_unreadable = True
            if other_executable:
                continue  # Known different EXE; unreadable env is not our usage.
            if process_user_id is not None:
                try:
                    if process.stat().st_uid != process_user_id:
                        continue  # Inaccessible metadata from another user's Wine.
                except FileNotFoundError:
                    continue
                except OSError:
                    pass
            # Steam/Proton can deny cwd/environ access for unrelated Wine
            # helpers even to the same user. With a readable, non-matching
            # command line those permission errors alone are not evidence
            # that this installation is in use. Same-name trainers/launchers
            # and Wine processes with an unreadable command remain protected.
            if (
                plausible_trainer and (
                    environment_unreadable or (command_unreadable and inaccessible)
                )
            ) or (
                wine_process and command_unreadable
            ):
                # Retry can succeed as soon as this possibly matching process
                # exits; no permanent in-memory 'was prepared' lock is retained.
                if process.exists():
                    raise TrainerDeckError(
                        "无法确认修改器或 Wine 进程是否已退出，请关闭游戏和修改器后重试"
                        f"（PID {process.name}，进程 {comm or 'unknown'}）"
                    )

    def _strict_bindings(self) -> dict[str, Any]:
        """Never turn unreadable recovery data into an empty writable state."""
        def unique_fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
            fields = dict(pairs)
            if len(fields) != len(pairs):
                raise ValueError("duplicate binding field")
            return fields

        try:
            try:
                source = self.bindings_path.read_text(encoding="utf-8")
            except FileNotFoundError:
                if self.bindings_path.is_symlink():
                    raise
                try:
                    self.bindings_backup_path.lstat()
                except FileNotFoundError:
                    return {}
                # A backup may predate a deliberate removal. Never silently
                # revive it or overwrite it as if this were a fresh install.
                raise ValueError("missing primary binding file")
            bindings = json.loads(source, object_pairs_hook=unique_fields)
            if not isinstance(bindings, dict):
                raise ValueError("invalid bindings object")
            for key, record in bindings.items():
                if not isinstance(record, dict):
                    raise ValueError("invalid binding")
                self._binding_snapshot(key, record)
                identity = record.get("installation_id") or record.get("id")
                if not isinstance(identity, str) or not identity.strip() or "\0" in identity:
                    raise ValueError("invalid installation ID")
                for field in ("active", "launch_options_restored", "pending_confirmation", "suspended"):
                    if field in record and type(record[field]) is not bool:
                        raise ValueError(field)
                for field in (
                    "original_launch_options", "applied_launch_options", "installation_folder",
                    "managed_launch_executable", "bound_at", "shortcut_exe",
                    "target_type", "launch_options_field",
                ):
                    value = record.get(field)
                    if value is not None and (not isinstance(value, str) or "\0" in value):
                        raise ValueError(field)
                paths = record.get("candidate_launch_executables", [])
                if not isinstance(paths, list) or any(
                    not isinstance(path, str) or "\0" in path for path in paths
                ):
                    raise ValueError("invalid launch paths")
                if record.get("pending_confirmation") and (
                    record.get("active") is False
                    or not record.get("bound_at")
                    or record.get("original_launch_options") is None
                    or not record.get("applied_launch_options")
                ):
                    raise ValueError("incomplete pending binding")
        except (OSError, ValueError, RecursionError, TrainerDeckError) as error:
            raise TrainerDeckError(
                "无法确认绑定状态，已停止操作。请检查 bindings.json 及备份 bindings.json.bak"
            ) from error
        return bindings

    def _save_bindings(self, previous: dict[str, Any], updated: dict[str, Any]) -> None:
        """Keep the previous verified recovery data, including on the first bind."""
        if self._strict_bindings() != previous:
            raise TrainerDeckError("绑定记录已变化，请刷新后重试")
        if not previous and not self.bindings_path.exists():
            # Establish an empty primary before creating the first backup.
            # If publishing the first binding fails, a retry can distinguish
            # this fresh install from a lost primary with real recovery data.
            _atomic_write_json(self.bindings_path, {})
        _atomic_write_json(self.bindings_backup_path, previous or updated)
        _atomic_write_json(self.bindings_path, updated)

    @staticmethod
    def _binding_snapshot(app_id: str, binding: dict[str, Any]) -> dict[str, Any]:
        try:
            numeric_app_id = int(app_id)
        except (TypeError, ValueError) as error:
            raise TrainerDeckError("绑定记录中的 Steam AppID 无效") from error
        if not 0 < numeric_app_id < 2 ** 32 or str(numeric_app_id) != app_id:
            raise TrainerDeckError("绑定记录中的 Steam AppID 无效")
        return {
            "app_id": numeric_app_id,
            "installation_id": str(binding.get("installation_id") or binding.get("id") or ""),
            "bound_at": str(binding.get("bound_at") or ""),
        }

    def _installation_binding_references(
        self, installation_id: str, target: Path, bindings: dict[str, Any],
    ) -> dict[str, dict[str, Any]]:
        references: dict[str, dict[str, Any]] = {}
        for key, binding in bindings.items():
            if not isinstance(binding, dict):
                raise TrainerDeckError("无法确认绑定状态，暂不能清理")
            if (
                binding.get("active", True) is False
                and binding.get("launch_options_restored") is True
            ):
                continue
            bound_id = binding.get("installation_id") or binding.get("id")
            if not isinstance(bound_id, str) or not bound_id:
                raise TrainerDeckError("无法确认绑定状态，暂不能清理")
            paths = [binding.get("installation_folder"), binding.get("managed_launch_executable")]
            candidates = binding.get("candidate_launch_executables", [])
            if isinstance(candidates, list):
                paths.extend(candidates)
            # A repeated download ID and historical launch paths both protect
            # this folder until their individual records are explicitly released.
            if bound_id == installation_id or any(
                isinstance(value, str) and value
                and _is_within(Path(value).resolve(), target)
                for value in paths
            ):
                references[key] = binding
        return references

    def _validate_binding_removal_confirmation(
        self, references: dict[str, dict[str, Any]], force_bindings: Any,
    ) -> None:
        if force_bindings is None:
            if references:
                raise TrainerDeckError(
                    "这个修改器仍有游戏绑定或待恢复启动项，"
                    "请先解除绑定并恢复启动项再清理"
                )
            return
        if not isinstance(force_bindings, list):
            raise TrainerDeckError("强制清理绑定快照无效")
        confirmed: dict[str, dict[str, Any]] = {}
        for snapshot in force_bindings:
            if (
                not isinstance(snapshot, dict)
                or type(snapshot.get("app_id")) is not int
                or not 0 < snapshot["app_id"] < 2 ** 32
                or not isinstance(snapshot.get("installation_id"), str)
                or not isinstance(snapshot.get("bound_at"), str)
            ):
                raise TrainerDeckError("强制清理绑定快照无效")
            key = str(snapshot["app_id"])
            if key in confirmed:
                raise TrainerDeckError("强制清理绑定快照重复")
            confirmed[key] = {field: snapshot[field] for field in ("app_id", "installation_id", "bound_at")}
        current = {key: self._binding_snapshot(key, binding) for key, binding in references.items()}
        if current != confirmed:
            raise TrainerDeckError("绑定记录已变化，请刷新后重新确认强制删除")

    @_serialized_state
    def delete_installation(
        self, installation_id: str, folder: str,
        force_bindings: list[dict[str, Any]] | None = None,
        *, dry_run: bool = False,
    ) -> bool:
        """Validate/delete one exact installation; dry runs never remove files or records."""
        if not isinstance(installation_id, str) or not re.fullmatch(
            r"[0-9a-f]{24}", installation_id,
        ):
            raise TrainerDeckError("修改器安装标识无效")
        if not isinstance(folder, str) or not folder or "\0" in folder:
            raise TrainerDeckError("修改器安装目录无效")
        requested = Path(folder)
        if not requested.is_absolute() or ".." in requested.parts:
            raise TrainerDeckError("修改器安装目录必须是受管目录的完整路径")
        settings = self.get_settings()
        configured_root = Path(settings["trainer_root"]).expanduser()
        root = self._validated_trainer_root(str(configured_root))
        target = requested.resolve()
        # Downloads always have exactly the game/version layout. In particular,
        # a copied metadata file at the root or game level cannot grant deletion.
        if (
            target == root or not _is_within(target, root)
            or len(target.relative_to(root).parts) != 2
        ):
            raise TrainerDeckError("只能清理当前下载目录中的具体修改器版本")
        try:
            if requested != target:
                raise TrainerDeckError("安装目录不是有效的受管目录")
            self._reject_link(configured_root)
            target_information = None
            for candidate in (requested, *requested.parents):
                try:
                    information = self._reject_link(candidate)
                except FileNotFoundError:
                    # Check every existing ancestor even when a child has
                    # already gone. Permission errors and dangling links are
                    # not proof that this managed installation is absent.
                    continue
                if candidate == requested:
                    target_information = information
                if candidate == root:
                    break
            if target_information is None:
                bindings = self._strict_bindings()
                references = self._installation_binding_references(installation_id, target, bindings)
                self._validate_binding_removal_confirmation(references, force_bindings)
                try:
                    requested.lstat()
                except FileNotFoundError:
                    pass
                else:
                    raise TrainerDeckError("安装目录已重新出现，请刷新后重新确认清理")
                # No files remain to delete. Only an explicitly confirmed
                # binding snapshot may be discarded, just as with forgetting
                # an orphaned game; never mutate records from list_installed.
                if dry_run:
                    return True
                if references:
                    remaining = {key: value for key, value in bindings.items() if key not in references}
                    self._save_bindings(bindings, remaining)
                return True
            if not stat.S_ISDIR(target_information.st_mode):
                raise TrainerDeckError("安装目录不是有效的受管目录")
            metadata_path = target / METADATA_FILENAME
            metadata_stat = self._reject_link(metadata_path)
            if (
                not stat.S_ISREG(metadata_stat.st_mode)
                or metadata_stat.st_size > 1024 * 1024
            ):
                raise TrainerDeckError("安装元数据无效，无法安全清理")
            metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
            if not isinstance(metadata, dict) or metadata.get("id") != installation_id:
                raise TrainerDeckError("安装标识与选中的目录不一致")
            if (
                type(metadata.get("schema_version")) is not int
                or not 1 <= metadata["schema_version"] <= SCHEMA_VERSION
            ):
                raise TrainerDeckError("安装元数据版本无效")
            if not isinstance(metadata.get("sha256"), str) or not re.fullmatch(
                r"[0-9a-fA-F]{64}", metadata["sha256"],
            ):
                raise TrainerDeckError("安装元数据指纹无效")
            relative = metadata.get("executable_relative")
            if (
                not isinstance(relative, str) or not relative
                or "\\" in relative or ":" in relative
            ):
                raise TrainerDeckError("安装元数据中的修改器路径无效")
            executable_relative = PurePosixPath(relative)
            executable = target / relative
            if (
                executable_relative.is_absolute()
                or ".." in executable_relative.parts
                or not _is_within(executable.resolve(), target)
            ):
                raise TrainerDeckError("修改器 EXE 必须位于选中的安装目录内")
            try:
                executable_information = self._reject_link(executable)
            except FileNotFoundError:
                pass  # Clean up the remaining managed files below.
            else:
                if not stat.S_ISREG(executable_information.st_mode):
                    raise TrainerDeckError("修改器 EXE 必须是安装目录内的普通文件")
            bindings = self._strict_bindings()
            references = self._installation_binding_references(installation_id, target, bindings)
            self._validate_binding_removal_confirmation(references, force_bindings)
            target_device = target.stat().st_dev

            # Decky runs on Linux. Keep this independent of bridge startup so
            # an unavailable/restarted runtime cannot bypass live-process checks.
            self._assert_installation_not_running(
                target, executable, process_user_id=self.user_home.stat().st_uid,
            )

            def scan_error(error: OSError) -> None:
                raise error

            for directory, directories, files in os.walk(
                target, followlinks=False, onerror=scan_error,
            ):
                for name in [*directories, *files]:
                    path = Path(directory) / name
                    information = self._reject_link(path)
                    if information.st_dev != target_device or not (
                        stat.S_ISDIR(information.st_mode) or stat.S_ISREG(information.st_mode)
                    ) or (stat.S_ISREG(information.st_mode) and information.st_nlink > 1):
                        raise TrainerDeckError("安装目录包含外部关联文件，无法安全清理")
                    if path != metadata_path and path.name == METADATA_FILENAME:
                        raise TrainerDeckError("安装目录包含其他安装记录，无法安全清理")
            # Re-read after potentially slow process and filesystem inspection.
            # Every new reference needs a fresh confirmation, while unrelated
            # records must be preserved. Core writers share this transaction lock.
            bindings = self._strict_bindings()
            references = self._installation_binding_references(installation_id, target, bindings)
            self._validate_binding_removal_confirmation(references, force_bindings)
            if dry_run:
                return True
            shutil.rmtree(target)
            if references:
                remaining = {key: value for key, value in bindings.items() if key not in references}
                try:
                    self._save_bindings(bindings, remaining)
                except (OSError, TrainerDeckError) as error:
                    # Never release binding ownership before deletion succeeds.
                    # An unsuccessful persistence leaves the old recovery data
                    # intact; it can still be explicitly forgotten afterwards.
                    raise TrainerDeckError(
                        "修改器文件已删除，但绑定记录保存失败；请刷新后强制移除残留绑定"
                    ) from error
        except (OSError, ValueError) as error:
            raise TrainerDeckError(f"无法安全清理这个修改器：{error}") from error
        return True

    @_serialized_state
    def bind_trainer(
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
    ) -> dict[str, Any]:
        try:
            numeric_app_id = int(app_id)
        except (TypeError, ValueError) as error:
            raise TrainerDeckError("Steam AppID 无效") from error
        if not 0 < numeric_app_id < 2 ** 32 or isinstance(app_id, bool):
            raise TrainerDeckError("Steam AppID 无效")
        if type(pending_confirmation) is not bool:
            raise TrainerDeckError("启动项确认状态无效")
        if any(
            isinstance(item, str) and "\0" in item
            for item in (installation_id, original_launch_options, applied_launch_options)
        ):
            raise TrainerDeckError("绑定参数包含无效字符")
        if pending_confirmation and (
            not isinstance(original_launch_options, str)
            or not isinstance(applied_launch_options, str)
            or not applied_launch_options.strip()
        ):
            raise TrainerDeckError("待确认绑定缺少启动项备份或目标启动项")
        normalized_target_type = str(target_type or "").strip().casefold()
        if normalized_target_type and normalized_target_type not in {
            "steam",
            "shortcut",
        }:
            raise TrainerDeckError("Steam 目标类型无效")
        normalized_launch_options_field = str(
            launch_options_field or ""
        ).strip().casefold()
        if (
            normalized_launch_options_field
            and normalized_launch_options_field not in {"app", "shortcut"}
        ):
            raise TrainerDeckError("Steam 启动项字段无效")
        if (
            normalized_target_type == "steam"
            and normalized_launch_options_field == "shortcut"
        ):
            raise TrainerDeckError("Steam 游戏只能使用普通启动项字段")
        normalized_shortcut_exe = str(shortcut_exe or "").strip()
        if len(normalized_shortcut_exe) > 4096 or "\0" in normalized_shortcut_exe:
            raise TrainerDeckError("非 Steam 快捷方式路径无效")
        installation = (
            self.get_installation(installation_id, installation_folder)
            if installation_folder else self.get_installation(installation_id)
        )
        managed_path = Path(
            managed_launch_executable or installation["executable"]
        ).resolve()
        folder = Path(installation["folder"]).resolve()
        allowed_paths = {
            Path(installation["executable"]).resolve(),
            (folder / "TrainerDeckBridgeLauncher.exe").resolve(),
        }
        if managed_path not in allowed_paths or not managed_path.is_file():
            raise TrainerDeckError("绑定的修改器启动路径无效")
        bindings = self._strict_bindings()
        key = str(numeric_app_id)
        wanted_installation_id = str(installation["id"])
        wanted_folder_key = os.path.normcase(
            os.path.normpath(str(folder.resolve()))
        )
        legacy_index = None
        for raw_app_id, raw_binding in bindings.items():
            if raw_app_id == key or not isinstance(raw_binding, dict):
                continue
            if raw_binding.get("active", True) is False:
                continue
            bound_installation_id = str(
                raw_binding.get("installation_id")
                or raw_binding.get("id")
                or ""
            )
            bound_folder_value = str(
                raw_binding.get("installation_folder") or ""
            ).strip()
            if not bound_folder_value and bound_installation_id:
                if legacy_index is None:
                    legacy_index = _InstallationIndex(self.list_installed())
                bound_installation = legacy_index.find(bound_installation_id)
                if bound_installation is not None:
                    bound_folder_value = str(
                        bound_installation.get("folder") or ""
                    )
            bound_folder_key = (
                os.path.normcase(
                    os.path.normpath(
                        str(Path(bound_folder_value).resolve())
                    )
                )
                if bound_folder_value
                else ""
            )
            if (
                bound_installation_id != wanted_installation_id
                and bound_folder_key != wanted_folder_key
            ):
                continue
            try:
                owner_app_id = int(raw_app_id)
            except (TypeError, ValueError):
                owner_app_id = raw_app_id
            raise TrainerDeckError(
                "这个修改器安装已绑定到 Steam AppID "
                f"{owner_app_id}，请先解除原绑定"
            )
        previous = bindings.get(key)
        previous = previous if isinstance(previous, dict) else {}
        previous_active = bool(previous.get("active", True))
        previous_target_type = str(previous.get("target_type") or "").casefold()
        previous_launch_options_field = str(
            previous.get("launch_options_field") or ""
        ).casefold()
        if (
            not normalized_target_type
            and previous_active
            and previous_target_type in {"steam", "shortcut"}
        ):
            normalized_target_type = previous_target_type
        if (
            not normalized_launch_options_field
            and previous_active
            and previous_launch_options_field in {"app", "shortcut"}
        ):
            normalized_launch_options_field = previous_launch_options_field
        if (
            normalized_target_type == "steam"
            and normalized_launch_options_field == "shortcut"
        ):
            raise TrainerDeckError("Steam 游戏只能使用普通启动项字段")
        if (
            not normalized_shortcut_exe
            and previous_active
            and isinstance(previous.get("shortcut_exe"), str)
        ):
            normalized_shortcut_exe = str(previous["shortcut_exe"])
        previous_candidates = (
            previous.get("candidate_launch_executables", [])
            if previous_active
            else []
        )
        if not isinstance(previous_candidates, list):
            previous_candidates = []
        candidate_paths = {
            str(path)
            for path in previous_candidates
            if isinstance(path, str) and path
        }
        if previous_active and previous.get("managed_launch_executable"):
            candidate_paths.add(previous["managed_launch_executable"])
        candidate_paths.add(str(managed_path))
        record = {
            "installation_id": installation["id"],
            "installation_folder": str(folder),
            "managed_launch_executable": str(managed_path),
            "candidate_launch_executables": sorted(candidate_paths),
            "applied_launch_options": str(applied_launch_options or ""),
            "display_name": str(display_name or previous.get("display_name") or ""),
            "target_type": normalized_target_type or None,
            "launch_options_field": normalized_launch_options_field or None,
            "shortcut_exe": normalized_shortcut_exe,
            "bound_at": datetime.now(timezone.utc).isoformat(),
            "active": True,
            "pending_confirmation": pending_confirmation,
            "launch_options_restored": False,
        }
        if previous_active and previous.get("pending_confirmation") and isinstance(
            previous.get("original_launch_options"), str
        ):
            # Retrying a write whose result is unknown must not turn the
            # attempted Steam command into its own recovery baseline.
            record["original_launch_options"] = previous["original_launch_options"]
        elif isinstance(original_launch_options, str):
            record["original_launch_options"] = original_launch_options
        elif previous_active and isinstance(
            previous.get("original_launch_options"), str
        ):
            record["original_launch_options"] = previous[
                "original_launch_options"
            ]
        self._save_bindings(bindings, {**bindings, key: record})
        return {**installation, **self._binding_record(numeric_app_id, record, installation)}

    @staticmethod
    def _binding_record(
        app_id: int, value: dict[str, Any], installation: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """Keep launch recovery usable even when the installation is offline."""
        managed = str(value.get("managed_launch_executable") or "")
        candidates = {path for path in value.get("candidate_launch_executables", []) if path}
        if not managed and installation is not None:
            # Legacy records could target either the trainer or the launcher.
            launcher = Path(installation["folder"]) / "TrainerDeckBridgeLauncher.exe"
            executable = Path(installation["executable"])
            managed = str(launcher if launcher.is_file() else executable)
            candidates.update((str(launcher.resolve()), str(executable.resolve())))
        if managed:
            candidates.add(managed)
        target_type = str(value.get("target_type") or "").casefold()
        launch_field = str(value.get("launch_options_field") or "").casefold()
        return {
            "app_id": app_id,
            "installation_id": value.get("installation_id") or value.get("id"),
            "installation_folder": value.get("installation_folder") or (installation or {}).get("folder") or "",
            "title": (installation or {}).get("title") or value.get("display_name") or f"Steam App {app_id}",
            "display_name": str(value.get("display_name") or ""),
            "managed_launch_executable": managed,
            "candidate_launch_executables": sorted(candidates),
            "original_launch_options": value.get("original_launch_options"),
            "applied_launch_options": str(value.get("applied_launch_options") or ""),
            "target_type": target_type if target_type in {"steam", "shortcut"} else None,
            "launch_options_field": launch_field if launch_field in {"app", "shortcut"} else None,
            "shortcut_exe": str(value.get("shortcut_exe") or ""),
            "bound_at": str(value.get("bound_at") or ""),
            "active": value.get("active", True),
            "pending_confirmation": value.get("pending_confirmation", False),
            "suspended": value.get("suspended", False),
            "launch_options_restored": value.get("launch_options_restored", False),
            "unbound_at": str(value.get("unbound_at") or ""),
        }

    @_serialized_state
    def get_binding(self, app_id: int) -> dict[str, Any] | None:
        try:
            key = str(int(app_id))
        except (TypeError, ValueError):
            return None
        value = self._strict_bindings().get(key)
        if value is None or not value.get("active", True):
            return None
        try:
            installation = self.get_installation(
                value.get("installation_id") or value.get("id"),
                value.get("installation_folder") or "",
            )
        except TrainerDeckError:
            return None
        return {**installation, **self._binding_record(int(key), value, installation)}

    def _indexed_bindings(
        self, bindings: dict[str, Any], installations: list[dict[str, Any]],
        *, active_only: bool = False,
    ) -> list[dict[str, Any]]:
        index = _InstallationIndex(installations)
        records = []
        for key, value in bindings.items():
            installation = index.find(
                value.get("installation_id") or value.get("id"),
                value.get("installation_folder") or "",
            )
            if installation is None:
                installation = self._saved_installation(value)
            if active_only and (installation is None or not value.get("active", True)):
                continue
            record = self._binding_record(int(key), value, installation)
            records.append({**installation, **record} if active_only else record)
        return sorted(records, key=lambda item: item["app_id"])

    @_serialized_state
    def library_snapshot(self) -> dict[str, list[dict[str, Any]]]:
        bindings = self._strict_bindings()
        installations = self.list_installed()
        return {
            "installations": installations,
            "bindings": self._indexed_bindings(bindings, installations),
        }

    @_serialized_state
    def list_binding_records(self) -> list[dict[str, Any]]:
        """Recovery does not depend on a valid, mounted download directory."""
        bindings = self._strict_bindings()
        if not bindings:
            return []
        try:
            installations = self.list_installed()
        except (OSError, TrainerDeckError):
            installations = []
        return self._indexed_bindings(bindings, installations)

    @_serialized_state
    def list_bindings(self) -> dict[int, dict[str, Any]]:
        bindings = self._strict_bindings()
        if not bindings:
            return {}
        records = self._indexed_bindings(bindings, self.list_installed(), active_only=True)
        return {record["app_id"]: record for record in records}

    @_serialized_state
    def confirm_trainer_binding(
        self, app_id: int, expected_installation_id: str, expected_bound_at: str,
    ) -> dict[str, Any]:
        """Confirm only the exact attempt that Steam has just read back."""
        if type(app_id) is not int or not 0 < app_id < 2 ** 32:
            raise TrainerDeckError("Steam AppID 无效")
        if not isinstance(expected_installation_id, str) or not isinstance(expected_bound_at, str):
            raise TrainerDeckError("绑定记录快照无效")
        bindings = self._strict_bindings()
        key = str(app_id)
        value = bindings.get(key)
        if not value or not value.get("active", True) or self._binding_snapshot(key, value) != {
            "app_id": app_id,
            "installation_id": expected_installation_id,
            "bound_at": expected_bound_at,
        }:
            raise TrainerDeckError("绑定记录已变化，请刷新后重新确认启动项")
        installation = self.get_installation(expected_installation_id, value.get("installation_folder") or "")
        if value.get("pending_confirmation"):
            value = {**value, "pending_confirmation": False}
            self._save_bindings(bindings, {**bindings, key: value})
        return {**installation, **self._binding_record(app_id, value, installation)}

    @_serialized_state
    def set_binding_suspended(
        self, app_id: int, expected_installation_id: str, expected_bound_at: str, suspended: bool,
    ) -> dict[str, Any]:
        """Record a verified launch change, keeping the original recovery baseline."""
        if type(app_id) is not int or not 0 < app_id < 2 ** 32 or type(suspended) is not bool:
            raise TrainerDeckError("游戏或禁用状态无效")
        key = str(app_id)
        bindings = self._strict_bindings()
        value = bindings.get(key)
        if (not value or not value.get("active", True) or value.get("pending_confirmation")
                or not expected_bound_at or self._binding_snapshot(key, value) != {
                    "app_id": app_id, "installation_id": expected_installation_id,
                    "bound_at": expected_bound_at,
                } or not isinstance(value.get("original_launch_options"), str)
                or not value.get("applied_launch_options")):
            raise TrainerDeckError("绑定未确认或已变化，请重新核对启动项")
        installed = self.get_installation(expected_installation_id, value.get("installation_folder") or "")
        if value.get("suspended", False) != suspended:
            value = {**value, "suspended": suspended, "bound_at": datetime.now(timezone.utc).isoformat()}
            self._save_bindings(bindings, {**bindings, key: value})
        return {**installed, **self._binding_record(app_id, value, installed)}

    @_serialized_state
    def unbind_trainer(
        self,
        app_id: int,
        launch_options_restored: bool = False,
    ) -> bool:
        try:
            key = str(int(app_id))
        except (TypeError, ValueError):
            return False
        bindings = self._strict_bindings()
        value = bindings.get(key)
        removed = isinstance(value, dict) and bool(value.get("active", True))
        if isinstance(value, dict):
            value = dict(value)
            value["active"] = False
            value["pending_confirmation"] = False
            value["launch_options_restored"] = bool(launch_options_restored)
            value["unbound_at"] = datetime.now(timezone.utc).isoformat()
            self._save_bindings(bindings, {**bindings, key: value})
        return removed

    @_serialized_state
    def forget_trainer_binding(
        self, app_id: int, expected_installation_id: str, expected_bound_at: str,
    ) -> bool:
        """Explicitly discard one confirmed record without claiming recovery."""
        if type(app_id) is not int or not 0 < app_id < 2 ** 32:
            raise TrainerDeckError("Steam AppID 无效")
        if not isinstance(expected_installation_id, str) or not isinstance(expected_bound_at, str):
            raise TrainerDeckError("绑定记录快照无效")
        bindings = self._strict_bindings()
        key = str(app_id)
        if key not in bindings:
            return False
        value = bindings[key]
        if not isinstance(value, dict):
            raise TrainerDeckError("无法确认绑定状态，请修复绑定记录后重试")
        expected = {
            "app_id": app_id,
            "installation_id": expected_installation_id,
            "bound_at": expected_bound_at,
        }
        if self._binding_snapshot(key, value) != expected:
            raise TrainerDeckError("绑定记录已变化，请刷新后重新确认强制移除")
        self._save_bindings(bindings, {k: v for k, v in bindings.items() if k != key})
        return True
