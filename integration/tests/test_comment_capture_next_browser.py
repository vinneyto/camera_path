"""Exercise the comment camera through the built Next project route and proxy."""

import json
import os
import socket
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from test_comment_placement_preview_browser import triangle
from test_comment_threads import CREATE, comment_counts, note, pin_thread
from test_library import upload


@pytest.mark.skipif(
    os.environ.get("CP_TEST_NEXT_COMMENT_CAPTURE") != "1",
    reason="requires a production Next build and Chromium",
)
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_comment_capture_in_next(editor, layout):
    frontend = ROOT / "frontend"
    assert (frontend / ".next/BUILD_ID").is_file(), "Run the production frontend build first"
    project = editor.project("Synthetic screenshot studio")
    project.mutate(
        "PATCH",
        "",
        json={"viewport_appearance": {"background": {"dark": "#132f53", "light": "#132f53"}}},
    )
    model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"position": [0, 0, 0], "primitive": json.dumps({"type": "cube", "color": "#f5223d"})},
    ).json()
    asset = upload(editor, triangle(0.52, [0.02, 0.94, 0.03, 1]), "glb")
    project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "library_asset_id": asset["id"],
            "library_asset_file_id": asset["primary_file_id"],
            "position": [0.7, 0.05, 0.8],
        },
    )
    anchors = [project.anchor(position=[x, -1, 0])["id"] for x in (-1, 1)]
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors, "tension": 0})
    name = "Synthetic camera note"
    pin = project.mutate("POST", CREATE, 201, json=note(name, position=[0, 1, 0])).json()["pin"]
    scene = project.get("/scene-objects")
    metadata = project.get()
    trajectory = project.get("/trajectory/compiled")
    revision = metadata.json()["revision"]
    etag = f'"{revision}"'
    assert scene.headers["etag"] == metadata.headers["etag"] == trajectory.headers["etag"] == etag
    assert trajectory.json()["revision"] == revision and trajectory.json()["position_segments"]
    thread = project.get(pin_thread(pin["id"]))
    counts = comment_counts(editor)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    output = Path(os.environ.get("CP_NEXT_COMMENT_CAPTURE_ARTIFACTS", editor.directory)) / layout
    output.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "NEXT_TELEMETRY_DISABLED": "1", "CAMERA_PATH_BACKEND_URL": editor.url}
    with (output / "next-comment-capture.log").open("w") as log:
        server = subprocess.Popen(
            [
                "node",
                "node_modules/next/dist/bin/next",
                "start",
                "-H",
                "127.0.0.1",
                "-p",
                str(port),
            ],
            cwd=frontend,
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 30
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail(f"Production Next did not start: {log.name}")
            capture = subprocess.run(
                ["node", "scripts/comment-capture-next-browser.mjs"],
                cwd=frontend,
                env={
                    **env,
                    "CP_NEXT_COMMENT_CAPTURE_TOKEN": editor.token,
                    "CP_NEXT_COMMENT_CAPTURE_CONFIG": json.dumps(
                        {
                            "origin": f"http://127.0.0.1:{port}",
                            "project": project.id,
                            "pin": pin["id"],
                            "layout": layout,
                            "modelName": model["name"],
                            "assetPath": urlsplit(asset["files"][0]["download_url"]).path,
                            "revision": revision,
                            "output": str(output),
                        }
                    ),
                },
                check=False,
                timeout=90,
            )
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)
    for path, before in (
        ("", metadata),
        ("/scene-objects", scene),
        ("/trajectory/compiled", trajectory),
        (pin_thread(pin["id"]), thread),
    ):
        after = project.get(path)
        assert after.headers.get("etag") == before.headers.get("etag")
        assert after.json() == before.json()
    assert comment_counts(editor) == counts
    capture.check_returncode()
