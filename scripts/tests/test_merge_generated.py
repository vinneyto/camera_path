"""Use real Git merges in disposable repositories; stub only the generators."""

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import merge_generated as merge


class MergeGeneratedTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.invalid")
        for filename in merge.GENERATED_FILES:
            self.write(filename, "base\n")
        for directory in merge.GENERATED_DIRS:
            self.write(directory + "entry.ts", "base\n")
        self.write("source.txt", "base\n")
        self.git("add", ".")
        self.git("commit", "-m", "base")
        self.git("switch", "-c", "feature")

    def git(self, *args):
        return subprocess.check_output(
            ("git", *args), cwd=self.root, stderr=subprocess.PIPE, text=True
        ).strip()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def commit(self, title):
        self.git("add", ".")
        self.git("commit", "-m", title)

    def diverge(self, *, source_conflict=False):
        self.write("backend/openapi.json", "feature\n")
        self.write("feature.txt", "feature\n")
        if source_conflict:
            self.write("source.txt", "feature\n")
        self.commit("feature")
        self.git("switch", "main")
        self.write("backend/openapi.json", "main\n")
        self.write("main.txt", "main\n")
        if source_conflict:
            self.write("source.txt", "main\n")
        self.commit("main")
        self.git("switch", "feature")

    def regenerate(self, root):
        for filename in merge.GENERATED_FILES:
            self.write(filename, "regenerated\n")
        for directory in merge.GENERATED_DIRS:
            self.write(directory + "entry.ts", "regenerated\n")

    def test_only_generated_conflicts_are_regenerated(self):
        self.diverge()
        original = self.git("rev-parse", "HEAD")
        with patch.object(merge, "regenerate", side_effect=self.regenerate) as generate:
            self.assertEqual(merge.begin_merge(self.root, "main"), 0)
            generate.assert_called_once_with(self.root)
        self.assertEqual(merge.unresolved(self.root), [])
        self.assertEqual(self.git("rev-parse", "HEAD"), original)
        self.assertEqual(self.git("show", ":backend/openapi.json"), "regenerated")
        self.assertTrue(merge.merge_in_progress(self.root))

    def test_source_conflict_pauses_then_resumes_after_staging(self):
        self.diverge(source_conflict=True)
        with patch.object(merge, "regenerate", side_effect=self.regenerate) as generate:
            self.assertEqual(merge.begin_merge(self.root, "main"), 1)
            generate.assert_not_called()
            self.write("source.txt", "both\n")
            self.assertEqual(merge.finish_merge(self.root), 1)
            generate.assert_not_called()
            self.git("add", "source.txt")
            self.write("extra.txt", "untracked\n")
            self.assertEqual(merge.finish_merge(self.root), 1)
            generate.assert_not_called()
            (self.root / "extra.txt").unlink()
            self.assertEqual(merge.finish_merge(self.root), 0)
            generate.assert_called_once_with(self.root)
        self.assertEqual(self.git("show", ":source.txt"), "both")

    def test_generator_failure_does_not_stage_partial_outputs(self):
        self.diverge()
        with (
            patch.object(
                merge, "regenerate", side_effect=RuntimeError("generator failed")
            ),
            self.assertRaises(RuntimeError),
        ):
            merge.begin_merge(self.root, "main")
        self.assertIn("backend/openapi.json", merge.unresolved(self.root))

    def test_dirty_worktree_is_rejected(self):
        self.diverge()
        self.write("source.txt", "unstaged\n")
        with patch.object(merge, "regenerate") as generate:
            self.assertEqual(merge.begin_merge(self.root, "main"), 1)
            generate.assert_not_called()
        self.assertFalse(merge.merge_in_progress(self.root))

    def test_already_up_to_date_does_not_regenerate(self):
        with patch.object(merge, "regenerate") as generate:
            self.assertEqual(merge.begin_merge(self.root, "main"), 0)
            generate.assert_not_called()
        self.assertFalse(merge.merge_in_progress(self.root))


if __name__ == "__main__":
    unittest.main()
