"""Capture a fresh preview-origin comment on the compiled Next project route."""

import json
import os
import socket
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_placement_preview_browser import triangle
from test_comment_threads import comment_counts, pin_thread
from test_library import upload
from test_shared_scene_proposals import PENDING, diff, pin


@pytest.mark.skipif(
    os.environ.get("CP_TEST_NEXT_COMMENT_CAPTURE") != "1",
    reason="requires the compiled Next frontend and Chromium",
)
@pytest.mark.parametrize("send_count", [0, 3], ids=["before-send", "after-text-sends"])
def test_preview_comment_capture_in_next(editor, send_count):
    frontend = ROOT / "frontend"
    assert (frontend / ".next/BUILD_ID").is_file(), "Requires the hosted production build"
    project = editor.project("Synthetic After screenshot")
    saved_model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "position": [-1.25, 0, 0],
            "primitive": json.dumps({"type": "cube", "color": "#166af2"}),
        },
    ).json()
    asset = upload(editor, triangle(1.0, [0.02, 0.94, 0.03, 1]), "glb")
    source = pin(project, "Proposal source", [-1.3, 0.3, 0.5], saved_model["id"])
    draft = project.mutate(
        "POST",
        PENDING,
        201,
        json={
            "pin_ids": [source["id"]],
            "operations": [
                {
                    "op": "create_model",
                    "object_id": str(uuid4()),
                    "data": {
                        "name": "Proposal-only triangle",
                        "position": [0.7, 0, 0.2],
                        "asset": {"asset_id": asset["id"], "file_id": asset["primary_file_id"]},
                    },
                },
            ],
        },
    ).json()
    scene = project.get("/scene-objects")
    metadata = project.get()
    route = project.get("/trajectory/compiled")
    revision = metadata.json()["revision"]
    assert scene.headers["etag"] == metadata.headers["etag"] == route.headers["etag"] == f'"{revision}"'
    assert not route.json()["position_segments"] and not route.json().get("timeline")
    counts = comment_counts(editor)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    output = Path(os.environ.get("CP_NEXT_COMMENT_CAPTURE_ARTIFACTS", editor.directory)) / f"preview-{send_count}"
    output.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "NEXT_TELEMETRY_DISABLED": "1", "CAMERA_PATH_BACKEND_URL": editor.url}
    with (output / "next.log").open("w") as log:
        server = subprocess.Popen(
            ["node", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", str(port)],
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
            result = subprocess.run(
                ["node", "scripts/preview-comment-capture-next-browser.mjs"],
                cwd=frontend,
                env={
                    **env,
                    "CP_NEXT_PREVIEW_CAPTURE_TOKEN": editor.token,
                    "CP_NEXT_PREVIEW_CAPTURE_CONFIG": json.dumps(
                        {
                            "origin": f"http://127.0.0.1:{port}",
                            "project": project.id,
                            "source": source["id"],
                            "proposal": draft["proposal_id"],
                            "proposalRevision": draft["revision"],
                            "sceneRevision": revision,
                            "sendCount": send_count,
                            "output": str(output),
                        }
                    ),
                },
                check=False,
                timeout=120,
            )
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait(timeout=5)

    report = json.loads((output / "browser.json").read_text())
    assert report["violations"] == []
    assert len(set(report["writes"])) == len(report["completed"]) == send_count
    for n, saved in enumerate(report["completed"], 1):
        assert saved["etag"] == f'"{revision + n}"'
        thread = project.get(pin_thread(saved["pin"])).json()
        assert thread["pin"]["preview_proposal_id"] == draft["proposal_id"]
        assert thread["pin"]["scene_object_id"] == saved_model["id"]
        (message,) = thread["messages"]
        assert message["id"] == saved["message"]
        assert message["text"] == f"Preview text-only Send {n}"
        assert message["annotation"] is None
        assert project.get(diff(saved["pin"])).json() == draft
    current = project.get("/scene-objects")
    assert current.json() == scene.json()
    assert current.headers["etag"] == f'"{revision + send_count}"'
    assert project.get(diff(source["id"])).json() == draft
    assert comment_counts(editor) == tuple(n + send_count for n in counts)
    result.check_returncode()
    (camera,) = report["cameras"]
    assert not camera["error"] and camera["raster"]["green"] >= 18
