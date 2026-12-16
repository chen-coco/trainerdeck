import json
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import release_notes as notes


class ReleaseNotesTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.directory = self.root / "docs" / "releases"
        self.directory.mkdir(parents=True)
        self.version = "0.8.6"
        self.path = self.directory / f"{self.version}.md"
        self.heading = f"## {self.version} 更新内容\n\n"
        self.changes = self.heading + "- 修复了下拉列表不刷新的问题。\n- 升级组件后请重启游戏。"

    def test_missing_or_unfinished_changes_fail(self):
        with self.assertRaisesRegex(ValueError, "缺少"):
            notes.read_changes(self.directory, self.version)
        for body in (
            "", self.heading, self.changes.replace("0.8.6", "0.8.5"),
            self.heading + "- 修复下拉框\n- 修复下拉框 ",
            self.heading + "- Fixed menu\n- Restart the game",
            self.heading + "- 改\n- 好",
            self.heading + "- 待定\n- 待写",
            self.heading + "- 新增功能\n- 修复问题",
            self.heading + "```md\n- 样例一不算正文\n- 样例二不算正文\n```",
            self.heading + "<!--\n- 这是示例\n- 这是注释\n-->",
            self.changes + "\n- 待补充", self.changes + "\n- TODO",
        ):
            with self.subTest(body=body), self.assertRaises(ValueError):
                self.path.write_text(body, encoding="utf-8")
                notes.read_changes(self.directory, self.version)

    def test_checks_version_before_resolving_path_or_using_tag(self):
        for version, tag in (("../0.8.6", None), ("", None), ("0.8.6", "0.8.6"),
                             ("0.8.6", "v0.8.5"), ("1.0.0-rc.1", "v1.0.0")):
            with self.subTest(version=version, tag=tag), self.assertRaises(ValueError):
                notes.release_tag(version, tag)

    def test_build_uses_package_version_and_validates_tag(self):
        self.path.write_text(self.changes, encoding="utf-8-sig")
        (self.root / "package.json").write_text(json.dumps({"version": self.version}), encoding="utf-8")
        target = self.root / "release" / "NOTES.md"
        with patch.object(notes, "ROOT", self.root), patch.object(sys, "argv", ["notes", "--output", str(target)]), \
                patch.dict(os.environ, GITHUB_REF_TYPE="branch", GITHUB_REF_NAME="main"):
            notes.main()
            body = target.read_text(encoding="utf-8")
            self.assertTrue(body.startswith(self.changes))
            self.assertIn("/download/v0.8.6/TrainerDeck-0.8.6.zip.sha256", body)
            self.assertNotIn("候选版", body)
            os.environ.update(GITHUB_REF_TYPE="tag", GITHUB_REF_NAME="v0.8.5")
            with patch("sys.stderr"), self.assertRaises(SystemExit) as error:
                notes.main()
            self.assertNotEqual(error.exception.code, 0)

    def test_versioned_files_and_downloads(self):
        directory = notes.ROOT / "docs" / "releases"
        for path in directory.glob("[0-9]*.md"):
            with self.subTest(version=path.stem):
                notes.read_changes(directory, path.stem)
        for tag in ("1.0.0-rc.1", "v1.0.0-rc.1"):
            body = notes.render_notes(directory, "1.0.0-rc.1", tag)
            self.assertIn("候选版", body)
            self.assertIn(f"/download/{tag}/TrainerDeck-1.0.0-rc.1.zip", body)
            self.assertIn(f"--source-ref refs/tags/{tag}", body)

    def test_publish_uses_verified_notes_and_only_marks_candidates_as_prereleases(self):
        workflow = (notes.ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")

        def step(name):
            section = workflow.split(f"      - name: {name}\n", 1)[1].split("        run: |\n", 1)[1]
            return textwrap.dedent(section.split("\n      - ", 1)[0].split("\n\n  ", 1)[0])

        verify = step("Verify release digest and matching notes")
        publish = step("Publish verified release")
        # Exercise the same Bash as CI with a local stand-in for the GitHub CLI.
        bash = r"C:\Program Files\Git\bin\bash.exe" if os.name == "nt" else "bash"
        script = (
            "gh() { printf '%s\\n' \"$@\"; }\n"
            'sha256sum "$1" > "$1.sha256"\n'
            + verify + "\nsource ./env\n" + publish
        )
        for tag in ("v0.9.4", "1.0.0-rc.1", "v1.0.0-rc.1"):
            version = tag.removeprefix("v")
            archive = f"TrainerDeck-{version}.zip"
            (self.root / archive).write_bytes(b"test")
            body = notes.render_notes(notes.ROOT / "docs/releases", version, tag)
            for contents in ("", "## 0.0.1 更新内容\n", body):
                with self.subTest(tag=tag, valid=contents == body):
                    (self.root / "NOTES.md").write_text(contents, encoding="utf-8", newline="\n")
                    result = subprocess.run([bash, "-ec", script, "test", archive], cwd=self.root, capture_output=True,
                                            encoding="utf-8", env=dict(os.environ, GITHUB_REF_NAME=tag, GITHUB_ENV="env"))
                    if contents != body:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertEqual(result.stdout, "")
                        continue
                    self.assertEqual(result.returncode, 0, result.stderr)
                    args = result.stdout.splitlines()
                    self.assertEqual(args[:5], ["release", "create", tag, archive, archive + ".sha256"])
                    self.assertEqual(args[args.index("--notes-file") + 1], "NOTES.md")
                    self.assertNotIn("--generate-notes", args)
                    self.assertEqual("--prerelease" in args, "-rc." in tag)
                    self.assertEqual("--latest=false" in args, "-rc." in tag)
