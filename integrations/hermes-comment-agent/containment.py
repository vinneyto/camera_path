"""Linux file and TCP containment for the embedded worker (Landlock ABI >= 4)."""

import ctypes as c
import os
import platform
import sys
from pathlib import Path


class Ruleset(c.Structure):
    _fields_ = [("fs", c.c_uint64), ("net", c.c_uint64)]


class PathRule(c.Structure):
    _pack_ = 1
    _fields_ = [("allowed", c.c_uint64), ("parent_fd", c.c_int32)]


class NetRule(c.Structure):
    _fields_ = [("allowed", c.c_uint64), ("port", c.c_uint64)]


READ_FILE = 1 << 2
READ_DIR = 1 << 3
# All filesystem rights in ABI 3 (through truncate). Leave execution off inside the worker.
FILESYSTEM = (1 << 15) - 1
CONNECT_TCP = 1 << 1


def freeze_worker_files() -> None:
    """Deny new writes (including Hermes API-error dumps) after agent construction."""
    libc = c.CDLL(None, use_errno=True)
    # Handle only mutation rights; preserve the first layer's read and egress policy.
    rules = Ruleset(FILESYSTEM & ~(1 | READ_FILE | READ_DIR), 0)
    ruleset = libc.syscall(444, c.byref(rules), c.sizeof(rules), 0)
    if ruleset == -1:
        raise OSError(c.get_errno(), "Comment worker filesystem freeze is unavailable")
    try:
        if libc.syscall(446, ruleset, 0) == -1:
            raise OSError(
                c.get_errno(), "Comment worker filesystem freeze is unavailable"
            )
    finally:
        os.close(ruleset)


def contain(runtime: Path, folder: Path, integration: Path, provider_port: int) -> None:
    if sys.platform != "linux" or platform.machine() not in {"x86_64", "aarch64"}:
        raise RuntimeError(
            "Comment worker containment requires Linux x86_64 or aarch64"
        )
    libc = c.CDLL(None, use_errno=True)

    def checked(value):
        if value == -1:
            raise OSError(c.get_errno(), "Comment worker containment is unavailable")
        return value

    if checked(libc.syscall(444, None, 0, 1)) < 4:
        raise RuntimeError("Comment worker containment requires Landlock ABI 4")
    rules = Ruleset(
        FILESYSTEM, 3
    )  # Handle TCP bind and connect; grant connect to one port only.
    ruleset = checked(libc.syscall(444, c.byref(rules), c.sizeof(rules), 0))
    try:

        def path_rule(path, access):
            if not path.exists():
                return
            if not path.is_dir():
                access &= READ_FILE | (1 << 1) | (1 << 14)
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                rule = PathRule(access, fd)
                checked(libc.syscall(445, ruleset, 1, c.byref(rule), 0))
            finally:
                os.close(fd)

        for path in (
            runtime,
            Path(sys.prefix),
            Path(sys.base_prefix),
            Path("/lib"),
            Path("/lib64"),
            Path("/usr/lib"),
            Path("/usr/lib64"),
            Path("/etc/ssl"),
            Path("/etc/resolv.conf"),
            Path("/etc/hosts"),
            Path("/etc/nsswitch.conf"),
            Path("/etc/localtime"),
            Path("/usr/share/zoneinfo"),
            Path("/dev/null"),
            Path("/dev/urandom"),
            integration / "profile.json",
        ):
            path_rule(path, READ_FILE | READ_DIR)
        path_rule(folder, FILESYSTEM & ~1)
        rule = NetRule(CONNECT_TCP, provider_port)
        checked(libc.syscall(445, ruleset, 2, c.byref(rule), 0))
        checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
        checked(libc.syscall(446, ruleset, 0))
    finally:
        os.close(ruleset)
