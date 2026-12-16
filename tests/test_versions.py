"""Offline FLiNG attachment fixtures. No downloads or server connections."""

import sys
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py_modules"))

import trainerdeck_versions as versions
from trainerdeck_core import TrainerDeckCore, TrainerDeckError


PAGE = "https://flingtrainer.com/trainer/example-trainer/"
OLD = "https://flingtrainer.com/downloads/old-1,,"
NEW = "https://flingtrainer.com/downloads/new_2,,"
LOCAL_ID = "a" * 24
FOLDER = "/example/installed/v1"


def attachment(href, filename, added, kind="zip", size="951 KB"):
    return f"""
      <tr class="{kind}">
        <td class="attachment-title"><a href="{href}" class="attachment-link">
          <b>{filename}</b>
        </a></td>
        <td class="attachment-date">{added}</td>
        <td class="attachment-size">{size}</td>
      </tr>
    """


def page(*rows):
    return """
        <script>Game Version: poisoned, Last Updated: 2049.12.01</script>
        <p>Game Version: <svg><title>Steam</title></svg> v1.0-v2.0+ · Last Updated: 2026.12.10</p>
        <table class="da-attachments-table"><tbody>
    """ + "".join(rows) + """
        </tbody></table>
        <a href="/downloads/not-an-attachment">Comment</a>
    """


OLD_ROW = attachment(OLD, "Example.v1.0.Plus.10.Trainer-FLiNG", "2026-09-04 23:53")
NEW_ROW = attachment("/downloads/new_2,,", "Example.v1.0-v2.0.Plus.15.Trainer-FLiNG", "2026-11-16 17:42")
HTML = page(OLD_ROW, NEW_ROW, NEW_ROW)


class VersionTests(unittest.TestCase):
    def setUp(self):
        self.core = Mock(spec=TrainerDeckCore)
        self.installed = {
            "id": LOCAL_ID, "folder": FOLDER, "provider": "fling-official",
            "page_url": PAGE, "download_url": OLD,
            "game_name": "Example", "title": "Example Trainer",
            "version": "local version", "sha256": "b" * 64,
        }
        self.core.get_installation.return_value = self.installed

    def test_page_dates_and_candidate_dates_are_distinct_and_files_are_deduplicated(self):
        with patch.object(versions, "_fetch_page", return_value=HTML) as fetch:
            catalog = versions.list_trainer_versions(self.core, LOCAL_ID, FOLDER)
        self.core.get_installation.assert_called_once_with(LOCAL_ID, FOLDER)
        fetch.assert_called_once_with(PAGE)
        self.assertEqual(catalog["game_version"], "v1.0-v2.0+")
        self.assertEqual(catalog["page_updated"], "2026-12-10")
        latest, old = catalog["candidates"]
        self.assertEqual(catalog["latest_id"], latest["id"])
        self.assertEqual(catalog["update_status"], "newer_candidate")
        self.assertEqual(latest["added_at"], "2026-11-16 17:42")
        self.assertEqual(latest["size"], "951 KB")
        self.assertEqual(latest["version"], "v1.0-v2.0")
        self.assertEqual(old["version"], "v1.0")
        self.assertTrue(old["matches_installed"])
        self.assertFalse(latest["matches_installed"])
        self.assertNotIn("https://", str(catalog))

    def test_same_link_or_unknown_is_not_reported_as_a_confirmed_new_release(self):
        for url, expected in (
            (NEW, "same_link"),
            (NEW.replace("https://", "https://www."), "same_link"),
            ("", "unknown"),
            ("https://example.com/downloads/old-1,,", "unknown"),
        ):
            with self.subTest(url=url):
                catalog, _ = versions._parse_catalog(HTML, PAGE, url)
                self.assertEqual(catalog["update_status"], expected)

    def test_no_latest_claim_for_missing_tied_or_uncertain_dates(self):
        for added in ("", "2026-02-31", "2026-09-04", "2026-09-04 23:53", "yesterday"):
            html = page(OLD_ROW, attachment(NEW, "Example.Trainer", added, "exe", "not-a-size"))
            catalog, _ = versions._parse_catalog(html, PAGE, OLD)
            self.assertEqual(catalog["latest_id"], "")
            self.assertEqual(catalog["update_status"], "unknown")
            entry = next(item for item in catalog["candidates"] if not item["matches_installed"])
            self.assertEqual(entry["version"], "")
            self.assertEqual(entry["size"], "")

    def test_only_attached_official_files_are_selectable(self):
        rejected = (
            "https://flingtrainer.com.example.org/downloads/example",
            "http://flingtrainer.com/downloads/example",
            "https://name@flingtrainer.com/downloads/example",
            "https://flingtrainer.com:8080/downloads/example",
            "//other.example/downloads/fake", "file:///downloads/example",
            "/downloads/../../private", "/downloads/%2e%2e/phish",
            "/downloads/token?next=https://other.example", "/releases/file",
        )
        html = page(
            *(attachment(url, "Fake Trainer", "2026-09-20") for url in rejected),
            attachment(NEW, "Unsupported.rar", "2026-11-16", "rar"),
            "<script>" + NEW_ROW + "</script>",
            "<template>" + NEW_ROW + "</template>",
            '<table class="other">' + NEW_ROW + "</table>",
        )
        with self.assertRaisesRegex(TrainerDeckError, "没有可识别"):
            versions._parse_catalog(html, PAGE, OLD)

    def test_nonofficial_or_damaged_metadata_fails_before_any_network_access(self):
        for change in (
            {"provider": "external"},
            {"page_url": "https://example.com/trainer/example/"},
            {"page_url": "https://user@flingtrainer.com/trainer/example/"},
            {"page_url": OLD},
            {"page_url": "https://flingtrainer.com/trainer/../private"},
            {"page_url": "https://flingtrainer.com/trainer/example/?url=other"},
        ):
            self.core.get_installation.return_value = {**self.installed, **change}
            with patch.object(versions, "_fetch_page") as fetch, self.assertRaises(TrainerDeckError):
                versions.list_trainer_versions(self.core, LOCAL_ID, FOLDER)
            fetch.assert_not_called()

    def test_redirects_must_preserve_the_same_official_download_or_page(self):
        guard = versions._OfficialRedirects()
        for source, target in ((OLD, NEW), (OLD, PAGE), (PAGE, "https://other.example/")):
            with self.assertRaises(TrainerDeckError):
                guard.redirect_request(urllib.request.Request(source), None, 302, "", {}, target)
        redirected = guard.redirect_request(
            urllib.request.Request(PAGE[:-1]), None, 301, "", {}, PAGE,
        )
        self.assertEqual(redirected.full_url, PAGE)

    def test_historical_candidate_fetched_again_without_reusing_the_current_hash(self):
        with patch.object(versions, "_fetch_page", side_effect=[HTML, page(NEW_ROW, OLD_ROW)]) as fetch:
            catalog = versions.list_trainer_versions(self.core, LOCAL_ID, FOLDER)
            selected = versions.selected_version_entry(
                self.core, LOCAL_ID, FOLDER, catalog["candidates"][1]["id"],
            )
        self.assertEqual(fetch.call_count, 2)
        self.assertEqual(selected["download_url"], OLD)
        self.assertEqual(selected["version"], "v1.0")
        self.assertNotIn("sha256", selected)
        self.assertEqual(selected["provider"], "fling-official")

    def test_a_missing_or_changed_file_does_not_silently_download_a_different_version(self):
        with patch.object(versions, "_fetch_page", return_value=HTML):
            catalog = versions.list_trainer_versions(self.core, LOCAL_ID, FOLDER)
        candidate = catalog["latest_id"]
        for changed in (page(OLD_ROW), HTML.replace("Plus.15", "Plus.16")):
            with patch.object(versions, "_fetch_page", return_value=changed):
                with self.assertRaisesRegex(TrainerDeckError, "重新查询"):
                    versions.selected_version_entry(self.core, LOCAL_ID, FOLDER, candidate)
        with patch.object(versions, "_fetch_page") as fetch, self.assertRaises(TrainerDeckError):
            versions.selected_version_entry(self.core, LOCAL_ID, FOLDER, NEW)
        fetch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
