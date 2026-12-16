"""Exercise release ref checks against a disposable local Git remote."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "finish-1.0.sh"
BRANCH = "codex/release-1.0.0"


class ReleaseGuards(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.git("init", "-b", "main")
        self.git("config", "user.email", "test@example.test")
        self.git("config", "user.name", "Release fixture")
        self.git("config", "commit.gpgsign", "false")
        self.git("init", "--bare", "remote.git")
        self.git("remote", "add", "origin", str(self.repo / "remote.git"))
        self.git("commit", "--allow-empty", "-m", "base")
        self.git("switch", "-c", BRANCH)
        self.git("commit", "--allow-empty", "-m", "tested")
        self.git("tag", "v1.0.0")
        self.git("push", "origin", "main", BRANCH, "refs/tags/v1.0.0")
        self.sha = self.git("rev-parse", "HEAD")

    def git(self, *args):
        return subprocess.run(["git", *args], cwd=self.repo, check=True,
                              capture_output=True, text=True).stdout.strip()

    def finish(self, ref="refs/tags/v1.0.0"):
        return subprocess.run(["bash", str(SCRIPT)], cwd=self.repo, capture_output=True,
                              env={**os.environ, "GITHUB_REPOSITORY": "chen-coco/trainerdeck",
                                   "GITHUB_EVENT_NAME": "push", "GITHUB_REF": ref, "GITHUB_SHA": self.sha})

    def test_fast_forward_and_delete(self):
        result = self.finish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.git("ls-remote", "--heads", "origin"), self.sha + "\trefs/heads/main")

    def test_candidate_cannot_publish_or_merge(self):
        before = self.git("ls-remote", "origin")
        self.assertNotEqual(self.finish("refs/heads/" + BRANCH).returncode, 0)
        self.assertEqual(self.git("ls-remote", "origin"), before)

    def test_newer_release_branch_is_preserved(self):
        self.git("commit", "--allow-empty", "-m", "later")
        self.git("push", "origin", BRANCH)
        self.git("switch", "--detach", self.sha)
        before = self.git("ls-remote", "origin")
        self.assertNotEqual(self.finish().returncode, 0)
        self.assertEqual(self.git("ls-remote", "origin"), before)

    def test_diverged_main_is_preserved(self):
        self.git("switch", "main")
        self.git("commit", "--allow-empty", "-m", "divergence")
        self.git("push", "origin", "main")
        self.git("switch", "--detach", self.sha)
        before = self.git("ls-remote", "origin")
        self.assertNotEqual(self.finish().returncode, 0)
        self.assertEqual(self.git("ls-remote", "origin"), before)
