"""On-demand version lookup for an existing, official FLiNG installation."""

from __future__ import annotations

import re
import urllib.parse
import urllib.request
from datetime import datetime
from typing import Any

from trainerdeck_core import (
    MAX_REMOTE_TEXT_BYTES,
    OFFICIAL_HOSTS,
    USER_AGENT,
    TrainerDeckCore,
    TrainerDeckError,
    _TrainerPageParser,
    _stable_id,
    _trusted_ssl_context,
)


_PAGE_PATH = re.compile(r"/trainer/[a-zA-Z0-9][a-zA-Z0-9_.~-]*/?")
_FILE_PATH = re.compile(r"/downloads/[a-zA-Z0-9_~-][a-zA-Z0-9_,.~-]*/?")
_VERSION = re.compile(
    r"(?<![a-z0-9])v\d+(?:\.(?:\d+[a-z]?|x))*"
    r"(?:[-–]v?\d+(?:\.(?:\d+[a-z]?|x))*)?\+?(?![a-z0-9])", re.I,
)


def _official_path(url: Any, *, page: bool) -> str:
    if (
        not isinstance(url, str) or len(url) > 2048
        or re.search(r"[\x00-\x20\\?#\x7f]", url)
    ):
        return ""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return ""
    if parts.scheme != "https" or parts.netloc.lower() not in OFFICIAL_HOSTS:
        return ""
    pattern = _PAGE_PATH if page else _FILE_PATH
    return parts.path.rstrip("/") if pattern.fullmatch(parts.path) else ""


class _OfficialRedirects(urllib.request.HTTPRedirectHandler):
    """Check each destination before urllib sends another request."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        previous = req.full_url
        page = bool(_official_path(previous, page=True))
        if not _official_path(previous, page=page) or (
            _official_path(previous, page=page) != _official_path(newurl, page=page)
        ):
            raise TrainerDeckError("FLiNG 重定向到了不受支持的地址，已停止请求")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_official(request: urllib.request.Request, *, timeout: int):
    url = request.full_url
    if not (_official_path(url, page=True) or _official_path(url, page=False)):
        raise TrainerDeckError("FLiNG 来源地址无效")
    opener = urllib.request.build_opener(
        _OfficialRedirects(), urllib.request.HTTPSHandler(context=_trusted_ssl_context()),
    )
    return opener.open(request, timeout=timeout)


def _fetch_page(url: str) -> str:
    request = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Accept": "text/html"},
    )
    try:
        with open_official(request, timeout=12) as response:
            if _official_path(response.geturl(), page=True) != _official_path(url, page=True):
                raise TrainerDeckError("FLiNG 详情页地址无效")
            raw = response.read(MAX_REMOTE_TEXT_BYTES + 1)
            if len(raw) > MAX_REMOTE_TEXT_BYTES:
                raise TrainerDeckError("远程响应超过大小上限")
            return raw.decode(response.headers.get_content_charset() or "utf-8", errors="replace")
    except (OSError, LookupError, ValueError) as error:
        raise TrainerDeckError(f"查询 FLiNG 版本失败：{error}") from error


def _date(value: str) -> str:
    # The website supplies local wall-clock dates without a timezone.
    value = value.strip().replace(".", "-")
    if not re.fullmatch(r"\d{4}-\d\d-\d\d(?: \d\d:\d\d(?::\d\d)?)?", value):
        return ""
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return ""
    return value


def _newer(left: str, right: str) -> bool:
    # Date-only entries cannot be ordered against a time on the same day.
    precision = min(len(left), len(right))
    return left[:precision] > right[:precision]


class _VersionParser(_TrainerPageParser):
    """Extract attachment rows without combining dates from unrelated links."""

    def __init__(self) -> None:
        super().__init__()
        self.rows: list[dict[str, str]] = []
        self._table_depth = 0
        self._row: dict[str, str] | None = None
        self._cell = ""

    def handle_starttag(self, tag, attrs):
        super().handle_starttag(tag, attrs)
        if self._ignored_tags:
            return
        attributes = dict(attrs)
        classes = (attributes.get("class") or "").split()
        if tag == "table":
            if self._table_depth or "da-attachments-table" in classes:
                self._table_depth += 1
        elif self._table_depth == 1:
            if tag == "tr":
                self._row = {"date": "", "size": "", "format": " ".join(classes)}
            elif tag == "td":
                self._cell = next(
                    (name for name in ("title", "date", "size") if "attachment-" + name in classes),
                    "",
                )
            elif tag == "a" and self._cell == "title" and self._row is not None:
                self._row["label"] = attributes.get("title") or ""

    def handle_data(self, data):
        super().handle_data(data)
        if (
            not self._ignored_tags and self._table_depth == 1
            and self._row is not None and self._cell in ("date", "size")
        ):
            self._row[self._cell] += data

    def handle_endtag(self, tag):
        before = len(self.links)
        ignored = bool(self._ignored_tags)
        super().handle_endtag(tag)
        if ignored:
            return
        if tag == "table" and self._table_depth:
            self._table_depth -= 1
        elif self._table_depth == 1 and self._row is not None:
            if tag == "a" and self._cell == "title" and len(self.links) > before:
                href, text = self.links[-1]
                self._row.update(href=href, name=text or self._row.get("label", ""))
            elif tag == "td":
                self._cell = ""
            elif tag == "tr":
                if self._row.get("href"):
                    self.rows.append(self._row)
                self._row = None
                self._cell = ""


def _parse_catalog(
    html: str, page_url: str, installed_url: str,
) -> tuple[dict[str, Any], dict[str, str]]:
    parser = _VersionParser()
    parser.feed(html)
    game_version = page_updated = ""
    for line in parser.lines():
        game = re.search(r"Game Version:\s*([^·|]{1,120})", line, re.I)
        updated = re.search(r"Last Updated:\s*(\d{4}[.-]\d\d[.-]\d\d)", line, re.I)
        if game and not game_version:
            game_version = game[1].strip()
        if updated and not page_updated:
            page_updated = _date(updated[1])

    urls: dict[str, str] = {}
    seen: set[str] = set()
    installed_path = _official_path(installed_url, page=False)
    candidates: list[dict[str, Any]] = []
    for row in parser.rows:
        try:
            url = urllib.parse.urljoin(page_url, row["href"])
        except ValueError:
            continue
        path = _official_path(url, page=False)
        if not path or path in seen:
            continue
        name = re.sub(r"\s+", " ", row["name"]).strip()[:300]
        formats = row["format"].lower().split()
        if not name or not {"zip", "exe"}.intersection(formats) or name.lower().endswith(".rar"):
            continue
        seen.add(path)
        added = _date(row["date"])
        size = row["size"].strip()
        if not re.fullmatch(r"\d+(?:[.,]\d+)?\s*[KMG]?B", size, re.I):
            size = ""
        match = _VERSION.search(name)
        identity = _stable_id("fling-version", page_url, path, name, added, size, length=24)
        urls[identity] = url
        candidates.append({
            "id": identity, "download_name": name, "added_at": added,
            "size": size, "version": match[0] if match else "",
            "matches_installed": path == installed_path,
        })
    if not candidates:
        raise TrainerDeckError("FLiNG 详情页没有可识别的独立修改器版本")
    # Do not claim a newer release on the basis of table position, a page
    # edit, a changed URL, or the player's local installation date.
    latest_id = ""
    status = "unknown"
    if all(item["added_at"] for item in candidates):
        candidates.sort(key=lambda item: item["added_at"], reverse=True)
        latest = candidates[0]
        if all(_newer(latest["added_at"], item["added_at"]) for item in candidates[1:]):
            latest_id = latest["id"]
            if latest["matches_installed"]:
                status = "same_link"
            elif any(item["matches_installed"] for item in candidates):
                status = "newer_candidate"
    return {
        "game_version": game_version,
        "page_updated": page_updated,
        "latest_id": latest_id,
        "update_status": status,
        "candidates": candidates,
    }, urls


def _installation(
    core: TrainerDeckCore, installation_id: str, installation_folder: str,
) -> dict[str, Any]:
    if (
        not isinstance(installation_id, str) or not re.fullmatch(r"[0-9a-f]{24}", installation_id)
        or not isinstance(installation_folder, str) or not installation_folder.strip()
    ):
        raise TrainerDeckError("请先选择本地修改器版本")
    installation = core.get_installation(installation_id, installation_folder)
    if (
        installation.get("provider") != "fling-official"
        or not _official_path(installation.get("page_url"), page=True)
    ):
        raise TrainerDeckError("仅支持查询来自 FLiNG 官方详情页的安装")
    return installation


def list_trainer_versions(
    core: TrainerDeckCore, installation_id: str, installation_folder: str,
) -> dict[str, Any]:
    installation = _installation(core, installation_id, installation_folder)
    page = installation["page_url"]
    catalog, _ = _parse_catalog(_fetch_page(page), page, installation.get("download_url", ""))
    return catalog


def selected_version_entry(
    core: TrainerDeckCore, installation_id: str, installation_folder: str, candidate_id: str,
) -> dict[str, str]:
    """Resolve an opaque ID against today's page. Never take a URL from the UI."""
    if not isinstance(candidate_id, str) or not re.fullmatch(r"[0-9a-f]{24}", candidate_id):
        raise TrainerDeckError("下载版本标识无效")
    installation = _installation(core, installation_id, installation_folder)
    page = installation["page_url"]
    catalog, urls = _parse_catalog(_fetch_page(page), page, installation.get("download_url", ""))
    selected = next((item for item in catalog["candidates"] if item["id"] == candidate_id), None)
    if selected is None:
        raise TrainerDeckError("所选版本已变化或已下架，请重新查询")
    return {
        "provider": "fling-official",
        "game_name": installation["game_name"],
        "title": installation["title"],
        "page_url": page,
        "version": selected["version"],
        "download_url": urls[candidate_id],
        "download_name": selected["download_name"],
    }
