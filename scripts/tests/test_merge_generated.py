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
            self.write("source.txt", "feature source\n")
        self.commit("feature")
        self.git("switch", "main")
        self.write("backend/openapi.json", "main\n")
        self.write("main.txt", "main\n")
        if source_conflict:
            self.write("source.txt", "main source\n")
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

    def test_fetched_fast_forward_target_leaves_a_pending_merge(self):
        original = self.git("rev-parse", "HEAD")
        self.git("switch", "main")
        self.write("source.txt", "fetched source\n")
        self.commit("upstream source")
        target = self.git("rev-parse", "HEAD")
        self.git("switch", "feature")
        # A local fetch exercises FETCH_HEAD without fetching anything remotely.
        self.git("fetch", ".", "refs/heads/main")
        with patch.object(merge, "regenerate", side_effect=self.regenerate) as generate:
            self.assertEqual(merge.begin_merge(self.root, "FETCH_HEAD"), 0)
            generate.assert_called_once_with(self.root)
        self.assertEqual(self.git("rev-parse", "HEAD"), original)
        self.assertEqual(self.git("rev-parse", "MERGE_HEAD"), target)
        self.assertEqual(self.git("show", ":source.txt"), "fetched source")

    def test_source_conflict_pauses_then_resumes_after_staging(self):
        self.diverge(source_conflict=True)
        with patch.object(merge, "regenerate", side_effect=self.regenerate) as generate:
            self.assertEqual(merge.begin_merge(self.root, "main"), 1)
            generate.assert_not_called()
            self.write("source.txt", "both\n")
            self.assertEqual(merge.finish_merge(self.root), 1)
            generate.assert_not_called()
            self.git("add", "source.txt")
            self.write("source.txt", "not staged\n")
            self.assertEqual(merge.finish_merge(self.root), 1)
            generate.assert_not_called()
            self.assertEqual(self.git("show", ":source.txt"), "both")
            self.write("source.txt", "both\n")
            self.write("extra.txt", "untracked\n")
            self.assertEqual(merge.finish_merge(self.root), 1)
            generate.assert_not_called()
            (self.root / "extra.txt").unlink()
            self.assertEqual(merge.finish_merge(self.root), 0)
            generate.assert_called_once_with(self.root)
        self.assertEqual(self.git("show", ":source.txt"), "both")

    def test_untracked_file_under_generated_directory_is_not_touched(self):
        self.diverge(source_conflict=True)
        self.assertEqual(merge.begin_merge(self.root, "main"), 1)
        self.write("source.txt", "both\n")
        self.git("add", "source.txt")
        note = merge.GENERATED_DIRS[0] + "notes.txt"
        self.write(note, "keep this note\n")
        with patch.object(merge, "regenerate", side_effect=self.regenerate) as generate:
            self.assertEqual(merge.finish_merge(self.root), 1)
            self.write(".git/info/exclude", f"/{note}\n")
            self.assertEqual(merge.finish_merge(self.root), 1)
            generate.assert_not_called()
        self.assertEqual((self.root / note).read_text(), "keep this note\n")
        self.assertEqual(self.git("ls-files", note), "")

    def test_rerere_does_not_stage_a_handwritten_conflict(self):
        self.diverge(source_conflict=True)
        self.git("config", "rerere.enabled", "true")
        self.git("config", "rerere.autoupdate", "true")
        with self.assertRaises(subprocess.CalledProcessError):
            self.git("merge", "--no-commit", "main")
        self.write("source.txt", "previous resolution\n")
        self.git("rerere")
        self.git("merge", "--abort")

        with patch.object(merge, "regenerate", side_effect=self.regenerate) as generate:
            self.assertEqual(merge.begin_merge(self.root, "main"), 1)
            generate.assert_not_called()
        self.assertIn("source.txt", merge.unresolved(self.root))
        self.assertTrue(merge.merge_in_progress(self.root))

    def test_partial_generator_failure_preserves_merge_and_allows_abort(self):
        self.diverge()
        self.git("switch", "main")
        report = "frontend/docs/frontend-modules.json"
        self.write(report, "updated on main\n")
        self.commit("update report")
        self.git("switch", "feature")
        original = self.git("rev-parse", "HEAD")
        new_output = merge.GENERATED_DIRS[0] + "new.ts"
        old_output = merge.GENERATED_DIRS[1] + "entry.ts"

        def fail(root):
            self.write(report, "partial report\n")
            self.write(new_output, "partial client\n")
            (root / old_output).unlink()
            raise subprocess.CalledProcessError(1, ["generator"])

        with (
            patch.object(merge, "regenerate", side_effect=fail),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            merge.begin_merge(self.root, "main")
        self.assertIn("backend/openapi.json", merge.unresolved(self.root))
        self.assertEqual(self.git("show", f":{report}"), "updated on main")
        self.git("merge", "--abort")
        self.assertEqual(self.git("rev-parse", "HEAD"), original)
        self.assertEqual(self.git("status", "--porcelain"), "")

    def test_partial_generator_failure_can_resume_and_stage_deletions(self):
        self.diverge(source_conflict=True)
        self.assertEqual(merge.begin_merge(self.root, "main"), 1)
        self.write("source.txt", "both\n")
        self.git("add", "source.txt")
        original_index = self.git("ls-files", "--stage")
        conflict = self.root / "backend/openapi.json"
        original_conflict = conflict.read_bytes()
        new_output = merge.GENERATED_DIRS[1] + "new.ts"
        old_output = merge.GENERATED_DIRS[1] + "entry.ts"

        def fail(root):
            self.write("backend/openapi.json", "partial schema\n")
            (root / old_output).unlink()
            self.write(new_output, "partial type\n")
            raise subprocess.CalledProcessError(1, ["generator"])

        with (
            patch.object(merge, "regenerate", side_effect=fail),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            merge.finish_merge(self.root)
        self.assertEqual(self.git("ls-files", "--stage"), original_index)
        self.assertEqual(conflict.read_bytes(), original_conflict)
        self.assertEqual((self.root / old_output).read_text(), "base\n")
        self.assertFalse((self.root / new_output).exists())

        def generate(root):
            self.regenerate(root)
            (root / old_output).unlink()
            self.write(new_output, "generated type\n")

        with patch.object(merge, "regenerate", side_effect=generate):
            self.assertEqual(merge.finish_merge(self.root), 0)
        self.assertEqual(self.git("show", ":source.txt"), "both")
        self.assertEqual(self.git("show", f":{new_output}"), "generated type")
        self.assertEqual(self.git("ls-files", old_output), "")
        self.assertEqual(self.git("diff", "--name-only"), "")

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
