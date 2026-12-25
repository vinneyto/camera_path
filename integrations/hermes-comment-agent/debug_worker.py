"""Run the same contained Hermes worker against a local, read-only JSON fixture."""

import argparse
import json
import os
import socket
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from uuid import uuid4


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path)
    parser.add_argument(
        "fixture", type=Path, help="JSON with conversation input and read_scene data"
    )
    parser.add_argument("--python", type=Path)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    args = parser.parse_args()
    runtime = args.runtime.resolve(strict=True)
    integration = Path(__file__).resolve().parent
    interpreter = (args.python or runtime / ".venv/bin/python").absolute()
    fixture = json.loads(args.fixture.read_text())
    key = os.environ["CP_COMMENT_DEBUG_PROVIDER_KEY"]
    url = urlsplit(args.base_url)
    if (
        not url.hostname
        or url.username is not None
        or url.query
        or url.fragment
        or not (
            url.scheme == "https"
            or (url.scheme == "http" and url.hostname in {"localhost", "127.0.0.1", "::1"})
        )
    ):
        parser.error("Use a configured HTTPS model endpoint or loopback HTTP")
    with TemporaryDirectory(prefix="cp-comment-debug-") as temporary:
        folder = Path(temporary)
        parent, child = socket.socketpair()
        read_fd, write_fd = os.pipe()
        with (
            parent,
            child,
            os.fdopen(read_fd, "rb"),
            os.fdopen(write_fd, "wb") as owner,
        ):
            parent.settimeout(45)
            with subprocess.Popen(
                [
                    str(interpreter),
                    "-IB",
                    str(integration / "launch.py"),
                    str(runtime),
                    str(child.fileno()),
                    str(read_fd),
                    str(time.monotonic_ns() + 40_000_000_000),
                ],
                env={
                    "PATH": os.defpath,
                    "LANG": "C.UTF-8",
                    "HOME": temporary,
                    "TMPDIR": temporary,
                    "HERMES_HOME": str(folder / "home"),
                    "HERMES_INSTALL_STATE_DIR": str(folder / "install"),
                    "HERMES_DISABLE_LAZY_INSTALLS": "1",
                    "CP_COMMENT_MODEL": args.model,
                    "CP_COMMENT_BASE_URL": args.base_url,
                    "CP_COMMENT_PROVIDER_KEY": key,
                    "CP_COMMENT_PROVIDER_PORT": str(
                        url.port or (443 if url.scheme == "https" else 80)
                    ),
                },
                cwd=folder,
                pass_fds=(child.fileno(), read_fd),
                start_new_session=True,
                stdin=subprocess.DEVNULL,
            ) as worker:
                child.close()
                try:
                    with parent.makefile("rwb") as stream:
                        frame = {"conversation": fixture["conversation"]}
                        stream.write((json.dumps(frame) + "\n").encode())
                        stream.flush()
                        final = None
                        for line in stream:
                            frame = json.loads(line)
                            visible = {"tool": frame["tool"]} if "tool" in frame else frame
                            print(json.dumps(visible), flush=True)
                            if "done" in frame:
                                final = frame["done"]
                                break
                            name = frame.get("tool")
                            if name == "read_scene" and frame.get("args") == {}:
                                reply = {
                                    "ok": True,
                                    "result": fixture[name],
                                    "graph_receipt": uuid4().hex,
                                }
                            else:
                                reply = {
                                    "ok": False,
                                    "error": "This debug tool or arguments are not allowed",
                                }
                            stream.write((json.dumps(reply) + "\n").encode())
                            stream.flush()
                    status = worker.wait(timeout=5)
                    return status or (0 if isinstance(final, str) and final else 1)
                finally:
                    owner.close()  # The guardian stops and reaps its own group.


if __name__ == "__main__":
    raise SystemExit(main())
