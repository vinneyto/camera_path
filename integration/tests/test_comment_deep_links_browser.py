"""Opt-in Chromium acceptance for the real production Next comment routes."""

import json
import os
import socket
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note
from test_library import upload
from test_public_comment_browser import preview_model


@pytest.mark.skipif(
    os.environ.get("CP_TEST_COMMENT_DEEP_LINKS") != "1",
    reason="requires a production Next build and Chromium",
)
def test_saved_comment_deep_links_in_next(editor):
    frontend = ROOT / "frontend"
    build_id = (frontend / ".next/BUILD_ID").read_text().strip()
    name = "Comment links — synthetic studio"
    p = editor.project(name)
    other = editor.project("Independent synthetic project")
    asset = upload(editor, preview_model((0.05, 0.94, 0.16, 1)), "glb")
    model = p.mutate("POST", "/scene-objects", 201, json={"library_asset_id": asset["id"]}).json()
    a_text, b_text = "A · Review the left edge", "B · Keep the green finish"
    foreign_text = "Foreign project's only saved note"

    def pin(project, text, position):
        return project.mutate("POST", CREATE, 201, json=note(text, position=position)).json()[
            "pin"
        ]["id"]

    a = pin(p, a_text, [-0.95, 0.65, 0.2])
    b = pin(p, b_text, [0.95, 0.55, 0.35])
    foreign = pin(other, foreign_text, [-0.5, 0.2, 0])
    deleted = pin(p, "Deleted note must not reappear", [0, 0, 0])
    p.mutate("DELETE", f"/comment-pins/{deleted}", 204)
    initial = p.get("/scene-objects")
    missing_project = str(uuid4())
    missing_pin = str(uuid4())
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    output = Path(os.environ.get("CP_COMMENT_DEEP_LINKS_EVIDENCE", editor.directory))
    env = {
        k: os.environ[k] for k in ("PATH", "HOME", "LANG", "TMPDIR", "CHROMIUM") if k in os.environ
    }
    env.update(
        NEXT_TELEMETRY_DISABLED="1",
        CAMERA_PATH_BACKEND_URL=editor.url,
        CP_COMMENT_DEEP_LINKS_TOKEN=editor.token,
        CP_COMMENT_DEEP_LINKS_CONFIG=json.dumps(
            {
                "origin": f"http://127.0.0.1:{port}",
                "output": str(output),
                "buildId": build_id,
                "project": p.id,
                "name": name,
                "otherProject": other.id,
                "assetPath": model["download_url"],
                "modelId": model["id"],
                "a": {"id": a, "text": a_text},
                "b": {"id": b, "text": b_text},
                "foreign": {"id": foreign, "text": foreign_text},
                "deleted": deleted,
                "missingPin": missing_pin,
                "missingProject": missing_project,
            }
        ),
    )
    with (editor.directory / "next.log").open("w") as log:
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
            deadline = time.monotonic() + 45
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                pytest.fail(f"Production Next did not start: {log.name}")
            subprocess.run(
                ["node", "scripts/comment-deep-links-browser.mjs"],
                cwd=frontend,
                check=True,
                timeout=300,
                env=env,
            )
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
    final = p.get("/scene-objects")
    assert final.content == initial.content
    assert final.headers["etag"] == initial.headers["etag"]
    assert {item["id"] for item in p.get("/comment-pins").json()} == {a, b}
