"""Opt-in Chromium test against the real project editor and a disposable backend."""

import os
import socket
import subprocess
import time

import pytest
from conftest import ROOT


@pytest.mark.skipif(
    os.environ.get("CP_TEST_EDITOR_WINDOW") != "1", reason="requires Chromium"
)
def test_editor_window_browser(editor):
    project = editor.project("Editor automation landmark")
    other = editor.project("Other automation project")
    for fixture in (project, other):
        fixture.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"primitive": '{"type":"cube","color":"#ff0000"}'},
        )
    project.mutate(
        "POST",
        "/scene-text-labels",
        201,
        json={"position": [0, 0.8, 0.5], "text": "Recording landmark"},
    )
    [landmark] = project.get("/scene-objects").json()
    [foreign] = other.get("/scene-objects").json()
    before = project.get().json()["revision"]
    other_before = other.get().json()["revision"]
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = {
        **editor.env,
        "CAMERA_PATH_BACKEND_URL": editor.url,
        "NEXT_TELEMETRY_DISABLED": "1",
        "RAYON_NUM_THREADS": "2",
        "NODE_OPTIONS": "--max-old-space-size=1500",
        "CP_EDITOR_ORIGIN": origin,
        "CP_EDITOR_PROJECT": project.id,
        "CP_EDITOR_OTHER": other.id,
        "CP_EDITOR_LANDMARK": landmark["id"],
        "CP_EDITOR_FOREIGN": foreign["id"],
        "CP_EDITOR_REVISION": str(before),
        "CP_EDITOR_TOKEN": editor.token,
        "CP_EDITOR_CHROMIUM_PATH": os.environ.get("CP_EDITOR_CHROMIUM_PATH", ""),
        "CP_EDITOR_RENDERER": os.environ.get("CP_EDITOR_RENDERER", "webgl"),
        "CP_EDITOR_VERIFY_WEBGPU": os.environ.get("CP_EDITOR_VERIFY_WEBGPU", "0"),
    }
    frontend = ROOT / "frontend"
    with (editor.directory / "next-editor.log").open("w+") as log:
        process = subprocess.Popen(
            [
                "node",
                "node_modules/next/dist/bin/next",
                "dev",
                "--hostname",
                "127.0.0.1",
                "--port",
                str(port),
            ],
            cwd=frontend,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    pytest.fail(f"Next.js exited; see {log.name}")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.25)
            else:
                pytest.fail(f"Next.js startup timed out; see {log.name}")
            result = subprocess.run(
                ["node", "scripts/editor-window-browser.mjs"],
                cwd=frontend,
                env=env,
                check=False,
                timeout=540,
            )
            next_status = process.poll()
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
    assert project.get().json()["revision"] == before + 1
    [pin] = project.get("/comment-pins").json()
    assert pin["scene_object_id"] == landmark["id"]
    assert pin["position"] == [0, 0, 0.5]
    assert pin["text"] == "Disposable automation comment"
    assert other.get().json()["revision"] == other_before
    assert other.get("/comment-pins").json() == []
    print(
        "Backend readback: one bound comment at the exact coordinates, second project unchanged."
    )
    assert result.returncode == 0, (
        f"Browser check exited {result.returncode}; Next process status: "
        f"{next_status}; see {log.name}"
    )
