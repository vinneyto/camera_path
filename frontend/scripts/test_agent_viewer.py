"""Opt-in real Chromium/Next/backend test for the read-only agent viewer."""

import os
import socket
import subprocess
import time
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from test_library import gaussian_ply, upload


@pytest.mark.skipif(
    os.environ.get("CP_TEST_AGENT_VIEWER") != "1", reason="requires Chromium"
)
def test_agent_viewer_browser(editor):
    project = editor.project()
    project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"primitive": '{"type":"cube","color":"#ff0000"}'},
    )
    asset = upload(editor, gaussian_ply((-1.4, 0, 0)))
    project.mutate(
        "POST", "/scene-objects", 201, json={"library_asset_id": asset["id"]}
    )
    before = project.get().json()["revision"]
    failed_project = editor.project()
    failed_project.mutate(
        "POST", "/scene-objects", 201, json={"library_asset_id": asset["id"]}
    )
    asset_path = urlsplit(
        failed_project.get("/scene-objects").json()[0]["download_url"]
    ).path
    library = editor.request("GET", "/api/v1/library").json()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = {
        **editor.env,
        "CAMERA_PATH_BACKEND_URL": editor.url,
        "NEXT_TELEMETRY_DISABLED": "1",
        "CP_VIEWER_ORIGIN": origin,
        "CP_VIEWER_PROJECT": project.id,
        "CP_VIEWER_FAILED_PROJECT": failed_project.id,
        "CP_VIEWER_ASSET_PATH": asset_path,
        "CP_VIEWER_REVISION": str(before),
        "CP_VIEWER_TOKEN": editor.token,
        "CP_VIEWER_CHROMIUM_PATH": os.environ.get("CP_VIEWER_CHROMIUM_PATH", ""),
    }
    frontend = ROOT / "frontend"
    with (editor.directory / "next-viewer.log").open("w+") as log:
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
                    pytest.fail("Next.js terminated during startup")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.25)
            else:
                pytest.fail("Next.js startup timed out")
            subprocess.run(
                ["node", "scripts/agent-viewer-browser.mjs"],
                cwd=frontend,
                env=env,
                check=True,
                timeout=360,
            )
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
    assert project.get().json()["revision"] == before
    assert editor.request("GET", "/api/v1/library").json() == library
