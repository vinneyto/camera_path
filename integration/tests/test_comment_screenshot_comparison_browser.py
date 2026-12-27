"""Mounted comment screenshots use the selected comparison, not saved pixels."""

import hashlib
import json
import os
import subprocess
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_placement_preview_browser import triangle
from test_comment_threads import CREATE, comment_counts, note, pin_thread
from test_library import upload


@pytest.mark.skipif(
    os.environ.get("CP_TEST_COMPARISON_SCREENSHOT") != "1", reason="requires Chromium"
)
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
@pytest.mark.parametrize("lane", ["draw", "held", "retired"])
def test_comment_screenshot_comparison(editor, layout, lane):
    project = editor.project(f"Synthetic screenshot comparison — {layout}")
    model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "position": [-1.25, 0, 0],
            "primitive": json.dumps({"type": "cube", "color": "#f5223d"}),
        },
    ).json()
    name = "Move the red cube"
    pin = project.mutate("POST", CREATE, 201, json=note(name, position=[0, 1.45, 0])).json()["pin"]
    thread = pin_thread(pin["id"])
    path = thread + "/scene-diff"
    asset = upload(editor, triangle(0.35, [0.1, 0.9, 0.2, 1]), "glb")
    added = str(uuid4())
    draft = editor.request(
        "PUT",
        project.path + path,
        200,
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "update_model",
                    "object_id": model["id"],
                    "changes": {"position": [1.25, 0, 0]},
                },
                {
                    "op": "create_model",
                    "object_id": added,
                    "data": {
                        "name": "Proposal-only triangle",
                        "position": [0, -1.2, 0],
                        "asset": {"asset_id": asset["id"], "file_id": asset["primary_file_id"]},
                    },
                },
            ],
        },
    ).json()
    saved = project.get("/scene-objects")
    counts = comment_counts(editor)
    capture = os.environ.get("CP_COMPARISON_SCREENSHOT_DIR") if lane == "draw" else None
    result = subprocess.run(
        ["node", "scripts/comment-screenshot-comparison-browser.mjs"],
        cwd=ROOT / "frontend",
        capture_output=True,
        text=True,
        timeout=120,
        env={
            **os.environ,
            "CP_SCREENSHOT_TOKEN": editor.token,
            "CP_SCREENSHOT_CONFIG": json.dumps(
                {
                    "backend": editor.url,
                    "project": project.id,
                    "thread": project.path + thread,
                    "name": name,
                    "model": model["id"],
                    "added": added,
                    "glbPath": urlsplit(asset["files"][0]["download_url"]).path,
                    "layout": layout,
                    "lane": lane,
                    "capture": capture,
                }
            ),
        },
    )
    assert result.returncode == 0, result.stderr + result.stdout
    receipt = json.loads(result.stdout.splitlines()[-1])
    print(receipt)
    current = project.get("/scene-objects")
    assert current.json() == saved.json()
    assert project.get(path).json() == draft
    replies = project.get(thread).json()["messages"][1:]
    expected = 2 if lane == "draw" and not capture else 0
    assert len(replies) == len(receipt["attachments"]) == expected
    assert comment_counts(editor) == (counts[0], counts[1] + expected, counts[2] + expected)
    assert (
        int(current.headers["etag"].strip('"')) == int(saved.headers["etag"].strip('"')) + expected
    )
    for reply, sent in zip(replies, receipt["attachments"], strict=True):
        assert reply["text"] == sent["text"]
        attachment = reply["annotation"]
        assert {k: attachment[k] for k in sent["metadata"]} == sent["metadata"]
        assert len(attachment["strokes"]) == 1
        image = editor.request("GET", attachment["image_url"], 200)
        assert hashlib.sha256(image.content).hexdigest() == sent["sha256"]
    assert editor.llm.requests == []
