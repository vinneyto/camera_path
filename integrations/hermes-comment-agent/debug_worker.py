"""Run the same contained Hermes worker against a local, read-only JSON fixture."""

import argparse
import json
import os
import socket
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", type=Path)
    parser.add_argument(
        "fixture", type=Path, help="JSON with conversation input and scripted scene queries"
    )
    parser.add_argument("--python", type=Path)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--provider", choices=("custom", "openai-api"), default="custom")
    parser.add_argument(
        "--api-mode", choices=("chat_completions", "codex_responses"), required=True
    )
    args = parser.parse_args()
    runtime = args.runtime.resolve(strict=True)
    integration = Path(__file__).resolve().parent
    interpreter = (args.python or runtime / ".venv/bin/python").absolute()
    fixture = json.loads(args.fixture.read_text())
    key = os.environ["CP_COMMENT_DEBUG_PROVIDER_KEY"]
    provider_env = {
        "CAMERA_PATH_HERMES_COMMENT_PROVIDER": args.provider,
        "CAMERA_PATH_HERMES_COMMENT_API_MODE": args.api_mode,
        "CAMERA_PATH_HERMES_COMMENT_BASE_URL": args.base_url,
        "CAMERA_PATH_HERMES_COMMENT_MODEL": args.model,
        "CAMERA_PATH_HERMES_COMMENT_API_KEY": key,
    }
    launcher = [str(interpreter), "-IB", str(integration / "launch.py")]
    if subprocess.run(
        [*launcher, "--check-provider"], env=provider_env, timeout=5, check=False
    ).returncode:
        return 2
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
                    *launcher,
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
                    **provider_env,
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
                            reply = {
                                "ok": False,
                                "error": "This debug tool or arguments are not allowed",
                            }
                            if frame.get("tool") == "query_scene_objects":
                                for query in fixture.get("queries", []):
                                    if frame.get("args") == query["args"]:
                                        reply = {"ok": True, "result": query["result"]}
                                        break
                            stream.write((json.dumps(reply) + "\n").encode())
                            stream.flush()
                    status = worker.wait(timeout=5)
                    return status or (0 if isinstance(final, str) and final else 1)
                finally:
                    owner.close()  # The guardian stops and reaps its own group.


if __name__ == "__main__":
    raise SystemExit(main())
