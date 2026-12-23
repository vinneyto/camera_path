"""Private bounded geometry and frontend rendering workers."""

import json
import os
import re
import shutil
import signal
import struct
import subprocess
import tempfile
from pathlib import Path
from uuid import uuid4

from camera_path_api import Rejected


GLB_LIMIT = 32 << 20
HERE = Path(__file__).resolve().parent


def glb_check(data):
    if not 20 <= len(data) <= GLB_LIMIT:
        raise Rejected("GLB size outside the supported range")
    magic, version, file_len, chunk_len, chunk_type = struct.unpack_from("<4sIII4s", data)
    if (magic, version, file_len, chunk_type) != (b"glTF", 2, len(data), b"JSON") or not 1 <= chunk_len <= len(data) - 20:
        raise Rejected("Invalid GLB header")
    try:
        model = json.loads(data[20:20 + chunk_len])
        if not model.get("meshes"):
            raise ValueError()
        if any("uri" in item for key in ("buffers", "images") for item in model.get(key, [])):
            raise ValueError()
    except (ValueError, AttributeError, TypeError):
        raise Rejected("Expected a self-contained GLB with mesh geometry") from None
    return model


def clean_environment(home=None):
    allowed = ("PATH", "LANG", "LC_ALL", "HOME", "XDG_RUNTIME_DIR")
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    if home is not None:
        env.pop("XDG_RUNTIME_DIR", None)
        env["HOME"] = str(home)
    return env


class Sculta:
    def __init__(self, image):
        self.image = image

    def run(self, folder, program, source, timeout):
        if (not self.image or not re.fullmatch(r"sha256:[a-f0-9]{64}", self.image)
                or not shutil.which("podman") or os.geteuid() == 0):
            raise Rejected("An immutable local Sculta image and rootless Podman are required")
        with tempfile.TemporaryDirectory(prefix="sculta-", dir=folder) as temp:
            job = Path(temp)
            inputs = job / "input"
            inputs.mkdir(mode=0o700)
            (inputs / "program.sculta").write_text(program, encoding="utf-8")
            if source is not None:
                glb_check(source)
                (inputs / "source.glb").write_bytes(source)
            name = "cp-geometry-" + uuid4().hex
            env = clean_environment()
            command = ["podman", "run", "--name", name, "--rm", "--pull=never", "--userns=keep-id",
                       "--network=none", "--read-only", "--read-only-tmpfs=false", "--image-volume=ignore",
                       "--ipc=private", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                       "--pids-limit=32", "--memory=768m", "--cpus=1", "--ulimit=fsize=33554432:33554432",
                       "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=48m", "--log-driver=none",
                       "-v", f"{inputs}:/input:ro", self.image]
            result_path = job / "output.glb"
            try:
                with result_path.open("wb") as out:
                    result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL, stdout=out,
                                            stderr=subprocess.DEVNULL, timeout=timeout, check=False)
            except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
                try:
                    subprocess.run(["podman", "rm", "--force", "--ignore", name], env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=6, check=True)
                except (OSError, subprocess.SubprocessError):
                    raise Rejected("Sculta interrupted; operator must verify container cleanup") from None
                if isinstance(error, KeyboardInterrupt):
                    raise
                raise Rejected("Sculta timed out; container removed") from None
            if result.returncode or result_path.stat().st_size > GLB_LIMIT:
                raise Rejected("Sculta strict evaluation failed or exceeded its output limit")
            payload = result_path.read_bytes()
            glb_check(payload)
            return payload


class Renderer:
    def __init__(self, chromium):
        self.chromium = chromium

    def run(self, folder, variant, rows, view, timeout):
        snapshot = folder / f"{variant}.json"
        output = folder / f"{variant}.png"
        output.unlink(missing_ok=True)
        snapshot.write_text(json.dumps({"objects": rows, "view": view}, allow_nan=False), encoding="utf-8")
        try:
            with subprocess.Popen(
                ["node", str(HERE / "render.mjs"), str(snapshot), str(output), self.chromium or ""],
                env=clean_environment(folder), cwd=folder, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            ) as child:
                try:
                    status = child.wait(timeout=timeout)
                except (subprocess.TimeoutExpired, KeyboardInterrupt):
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
                    raise
        except subprocess.TimeoutExpired:
            raise Rejected("Camera Path renderer timed out") from None
        if status or not output.is_file():
            raise Rejected("Camera Path frontend did not return a confirmed frame")
        return output