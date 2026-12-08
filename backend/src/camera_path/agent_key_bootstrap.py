"""Request a local agent key and write it to a file owned by the Linux caller."""

import argparse
import os
import re
import socket
import stat
import sys
import tempfile
from pathlib import Path

DEFAULT_SOCKET = Path("/run/camera-path/agent-keys.sock")
DEFAULT_KEY_FILE = Path.home() / ".config" / "camera-path" / "agent.key"
KEY_PATTERN = re.compile(rb"cpkey_[A-Za-z0-9_-]{43}")


def _request_key(socket_path: Path) -> bytes:
    if not socket_path.is_absolute():
        raise ValueError("Configure an absolute issuer socket path.")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(10)
        connection.connect(str(socket_path))
        connection.sendall(b"issue\n")
        with connection.makefile("rb") as response:
            line = response.readline(128)
    if line.startswith(b"ok ") and line.endswith(b"\n") and KEY_PATTERN.fullmatch(line[3:-1]):
        return line[3:-1]
    if line == b"denied\n":
        raise ValueError("This Linux user is not authorized to obtain an agent key.")
    if line == b"editor-required\n":
        raise ValueError("Initialize the Camera Path editor before obtaining an agent key.")
    raise ValueError("The local issuer did not return an agent key.")


def _write_key(socket_path: Path, key_file: Path, *, rotate: bool) -> None:
    import fcntl

    parent = key_file.parent
    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = parent.stat()
    if directory.st_uid != os.geteuid() or directory.st_mode & 0o077:
        raise ValueError("Use an agent-owned directory with permissions 0700 for the key file.")

    lock_path = key_file.with_name(f".{key_file.name}.lock")
    lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(lock, "rb") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        if key_file.exists() or key_file.is_symlink():
            existing = key_file.lstat()
            if (
                not stat.S_ISREG(existing.st_mode)
                or existing.st_uid != os.geteuid()
                or existing.st_mode & 0o077
            ):
                raise ValueError("The key path must be a private regular file owned by the agent.")
            if not rotate:
                with key_file.open("rb") as saved:
                    if not KEY_PATTERN.fullmatch(saved.read(128).strip()):
                        raise ValueError("The existing key file is invalid. Run with --rotate.")
                return

        with tempfile.NamedTemporaryFile(dir=parent, prefix=".agent-key-", delete=False) as output:
            temporary = Path(output.name)
            try:
                output.write(_request_key(socket_path) + b"\n")
                output.flush()
                os.fsync(output.fileno())
                os.replace(temporary, key_file)
            finally:
                temporary.unlink(missing_ok=True)


def run() -> None:
    parser = argparse.ArgumentParser(description="Obtain a Camera Path key from its local issuer")
    parser.add_argument("--socket", default=DEFAULT_SOCKET, type=Path)
    parser.add_argument("--key-file", default=DEFAULT_KEY_FILE, type=Path)
    parser.add_argument("--rotate", action="store_true", help="Replace the existing key")
    args = parser.parse_args()
    if not sys.platform.startswith("linux"):
        parser.error("The local key bootstrap requires Linux.")
    try:
        _write_key(args.socket, args.key_file, rotate=args.rotate)
    except OSError:
        parser.exit(1, "Could not contact the issuer or save the key. Check the socket and file.\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
