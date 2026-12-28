"""Exercise the comment camera through the built Next project route and proxy."""

import json
import os
import socket
import subprocess
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from production_browser import production_browser_session as production_browser_session
from production_browser import wait_for_project
from test_comment_placement_preview_browser import triangle
from test_comment_threads import CREATE, comment_counts, note, pin_thread
from test_library import upload

FRONTEND = ROOT / "frontend"
SHARED_IMAGE = os.environ.get("CP491_RUN") == "1"


@contextmanager
def start_local_build(backend_url, output):
    """Keep the old local replay against an already-compiled non-standalone build."""
    assert (FRONTEND / ".next/BUILD_ID").is_file(), "Supply an existing production frontend build"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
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
            cwd=FRONTEND,
            env={
                **os.environ,
                "NEXT_TELEMETRY_DISABLED": "1",
                "CAMERA_PATH_BACKEND_URL": backend_url,
            },
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            yield f"http://127.0.0.1:{port}"
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)


@pytest.fixture
def capture_target(request, layout):
    if SHARED_IMAGE:
        editor, origin, artifacts = request.getfixturevalue("production_browser_session")
        output = artifacts / "comment-capture" / layout
        output.mkdir(parents=True, exist_ok=True)
        yield editor, origin, output
    else:
        editor = request.getfixturevalue("editor")
        output = (
            Path(os.environ.get("CP_NEXT_COMMENT_CAPTURE_ARTIFACTS", editor.directory)) / layout
        )
        output.mkdir(parents=True, exist_ok=True)
        with start_local_build(editor.url, output) as origin:
            yield editor, origin, output


@pytest.mark.skipif(
    not SHARED_IMAGE and os.environ.get("CP_TEST_NEXT_COMMENT_CAPTURE") != "1",
    reason="requires an existing production Next build and Chromium",
)
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_comment_capture_in_next(capture_target, layout):
    editor, origin, output = capture_target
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
    wait_for_project(origin, project)
    config = {
        "origin": origin,
        "project": project.id,
        "pin": pin["id"],
        "layout": layout,
        "modelName": model["name"],
        "assetPath": urlsplit(asset["files"][0]["download_url"]).path,
        "revision": revision,
        "output": str(output),
    }
    log_path = output / "browser.log"
    with log_path.open("w") as log:
        capture = subprocess.run(
            ["node", "scripts/comment-capture-next-browser.mjs"],
            cwd=FRONTEND,
            env={
                **os.environ,
                "CP_NEXT_COMMENT_CAPTURE_TOKEN": editor.token,
                "CP_NEXT_COMMENT_CAPTURE_CONFIG": json.dumps(config),
            },
            check=False,
            timeout=90,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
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
    result = log_path.read_text()
    assert capture.returncode == 0, result
    print(result.strip())
