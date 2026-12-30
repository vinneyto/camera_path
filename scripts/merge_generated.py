"""Merge a local ref and regenerate tracked derivatives from the merged sources."""

from __future__ import annotations

import argparse
import subprocess
import sys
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
    return [path.decode("utf-8") for path in result.stdout.split(b"\0") if path]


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


def finish_merge(root: Path) -> int:
    if not merge_in_progress(root):
        print("No merge in progress.", file=sys.stderr)
        return 1
    source_conflicts = [path for path in unresolved(root) if not generated(path)]
    if source_conflicts:
        print("Resolve and git add these source conflicts first:", file=sys.stderr)
        for path in source_conflicts:
            print(f"  {path}", file=sys.stderr)
        print(
            "Then rerun: python scripts/merge_generated.py --continue", file=sys.stderr
        )
        return 1

    # Generators read the working tree; unstaged or untracked source inputs
    # would produce outputs that disagree with the merge commit's index.
    unstaged = git(root, "diff", "--name-only", "-z").stdout
    untracked = git(root, "ls-files", "--others", "--exclude-standard", "-z").stdout
    local_sources = {
        path.decode("utf-8")
        for path in (unstaged + untracked).split(b"\0")
        if path and not generated(path.decode("utf-8"))
    }
    if local_sources:
        print(
            "Stage or remove these source edits before regeneration:", file=sys.stderr
        )
        for path in sorted(local_sources):
            print(f"  {path}", file=sys.stderr)
        return 1

    regenerate(root)
    # Scope staging to generator-owned paths; never stage an unrelated file.
    git(root, "add", "-A", "--", *GENERATED_PATHS)
    if unresolved(root):
        print("Unresolved paths remain; inspect git status.", file=sys.stderr)
        return 1
    git(root, "diff", "--cached", "--check")
    print(
        "Merge prepared. Review git diff --cached, then git commit; nothing was pushed."
    )
    return 0


def begin_merge(root: Path, ref: str) -> int:
    if merge_in_progress(root):
        print(
            "A merge is already in progress. Use --continue or git merge --abort.",
            file=sys.stderr,
        )
        return 1
    if git(root, "status", "--porcelain", "--untracked-files=all").stdout:
        print(
            "Start with a clean worktree (including untracked files).", file=sys.stderr
        )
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
