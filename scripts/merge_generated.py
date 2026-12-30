"""Merge a local ref and regenerate tracked derivatives from the merged sources."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GENERATED_FILES = {
    "backend/openapi.json",
    "cli/src/camera_path_cli/agent_operations.json",
    "frontend/docs/frontend-modules.json",
}
GENERATED_DIRS = (
    "frontend/packages/api/src/client/generated/",
    "frontend/packages/types/src/api/",
)
GENERATED_PATHS = (
    *sorted(GENERATED_FILES),
    *(path.rstrip("/") for path in GENERATED_DIRS),
)


def git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ("git", *args),
        cwd=root,
        check=check,
        capture_output=True,
    )


def generated(path: str) -> bool:
    return path in GENERATED_FILES or path.startswith(GENERATED_DIRS)


def unresolved(root: Path) -> list[str]:
    result = git(root, "diff", "--name-only", "--diff-filter=U", "-z")
    return split_paths(result.stdout)


def split_paths(data: bytes) -> list[str]:
    return [os.fsdecode(path) for path in data.split(b"\0") if path]


def merge_in_progress(root: Path) -> bool:
    return git(root, "rev-parse", "--verify", "MERGE_HEAD", check=False).returncode == 0


def regenerate(root: Path) -> None:
    # Each step must succeed before generated paths are staged. In particular,
    # do not stage the Orval output directory after a partially failed clean.
    commands = (
        (root / "backend", ("uv", "run", "--frozen", "openapi-export", "openapi.json")),
        (root, (sys.executable, "cli/generate_agent_operations.py")),
        (root / "frontend", ("npm", "run", "api:generate")),
        (root / "frontend", ("npm", "run", "modules:scan")),
    )
    for cwd, command in commands:
        subprocess.run(command, cwd=cwd, check=True)


def regenerate_with_recovery(root: Path) -> None:
    # Save the working copies, not a parent tree: unmerged files can have
    # conflict markers, and Git must retain the original index stages.
    with tempfile.TemporaryDirectory(prefix="merge-generated-") as temp:
        outputs = [(root / name, Path(temp) / name) for name in GENERATED_PATHS]
        for path, backup in outputs:
            if path.exists() or path.is_symlink():
                backup.parent.mkdir(parents=True, exist_ok=True)
                if path.is_dir() and not path.is_symlink():
                    shutil.copytree(path, backup, symlinks=True)
                else:
                    shutil.copy2(path, backup, follow_symlinks=False)
        try:
            regenerate(root)
        except BaseException:
            # Orval can add or remove files before a later step fails. Restore
            # only generator outputs so the merge can be retried or aborted.
            for path, backup in outputs:
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)
                else:
                    path.unlink(missing_ok=True)
                if backup.exists() or backup.is_symlink():
                    shutil.move(backup, path)
            raise


def finish_merge(root: Path) -> int:
    if not merge_in_progress(root):
        print("No merge in progress.", file=sys.stderr)
        return 1
    source_conflicts = [path for path in unresolved(root) if not generated(path)]
    if source_conflicts:
        print("Resolve and git add these source conflicts first:", file=sys.stderr)
        for path in source_conflicts:
            print(f"  {path}", file=sys.stderr)
        print("Then rerun: python scripts/merge_generated.py --continue", file=sys.stderr)
        return 1

    # Refuse even ignored untracked files in output directories: a generator
    # may remove them, or the helper could stage them if they are not ignored.
    output_extras = split_paths(
        git(root, "ls-files", "--others", "-z", "--", *GENERATED_PATHS).stdout
    )
    if output_extras:
        print("Move these untracked files out of generator-owned paths:", file=sys.stderr)
        for path in output_extras:
            print(f"  {path}", file=sys.stderr)
        return 1

    # Generators read the working tree; unstaged or untracked source inputs
    # would produce outputs that disagree with the merge commit's index.
    unstaged = git(root, "diff", "--name-only", "-z").stdout
    untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z").stdout
    local_sources = {path for path in split_paths(unstaged + untracked) if not generated(path)}
    if local_sources:
        print("Stage or remove these source edits before regeneration:", file=sys.stderr)
        for path in sorted(local_sources):
            print(f"  {path}", file=sys.stderr)
        return 1

    regenerate_with_recovery(root)
    # Scope staging to generator-owned paths; never stage an unrelated file.
    git(root, "add", "-A", "--", *GENERATED_PATHS)
    if unresolved(root):
        print("Unresolved paths remain; inspect git status.", file=sys.stderr)
        return 1
    git(root, "diff", "--cached", "--check")
    print("Merge prepared. Review git diff --cached, then git commit; nothing was pushed.")
    return 0


def begin_merge(root: Path, ref: str) -> int:
    if merge_in_progress(root):
        print(
            "A merge is already in progress. Use --continue or git merge --abort.",
            file=sys.stderr,
        )
        return 1
    if git(root, "status", "--porcelain", "--untracked-files=all").stdout:
        print("Start with a clean worktree (including untracked files).", file=sys.stderr)
        return 1
    if git(root, "symbolic-ref", "--quiet", "HEAD", check=False).returncode:
        print("Check out a branch before merging.", file=sys.stderr)
        return 1
    # Resolve a commit, not a Git option or an arbitrary command. Fetching is
    # explicit so callers control exactly which base revision they review.
    target = git(root, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    result = git(
        root,
        "merge",
        "--no-ff",
        "--no-commit",
        "--no-autostash",
        "--no-rerere-autoupdate",
        target.stdout.decode().strip(),
        check=False,
    )
    if result.stdout:
        print(result.stdout.decode(), end="")
    if result.stderr:
        print(result.stderr.decode(), end="", file=sys.stderr)
    if not merge_in_progress(root):
        # Includes already-up-to-date and failures before the merge began.
        return result.returncode
    return finish_merge(root)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("ref", nargs="?", help="local commit/ref; default: origin/main")
    group.add_argument("--continue", dest="resume", action="store_true")
    args = parser.parse_args()
    try:
        if args.resume:
            return finish_merge(ROOT)
        return begin_merge(ROOT, args.ref or "origin/main")
    except (subprocess.CalledProcessError, FileNotFoundError) as error:
        print(f"Merge preparation failed: {error}", file=sys.stderr)
        if isinstance(error, subprocess.CalledProcessError) and error.stderr:
            print(error.stderr.decode(), file=sys.stderr)
        print(
            "Inspect git status. Retry --continue after fixing the error, or git merge --abort.",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
