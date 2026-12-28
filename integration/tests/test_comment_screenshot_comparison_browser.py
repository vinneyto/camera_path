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
    _exercise_comparison(editor, layout, lane)


@pytest.mark.skipif(
    os.environ.get("CP_TEST_COMPARISON_SCREENSHOT") != "1", reason="requires Chromium"
)
def test_mobile_apply_after_screenshot(editor):
    _exercise_comparison(editor, "mobile", "apply")


@pytest.mark.skipif(
    os.environ.get("CP_TEST_COMPARISON_SCREENSHOT") != "1", reason="requires Chromium"
)
def test_desktop_apply_after_screenshot(editor):
    _exercise_comparison(editor, "desktop", "apply")


def _exercise_comparison(editor, layout, lane):
    project = editor.project(f"Synthetic screenshot comparison — {layout}")
    backgrounds = {"Before": "#132f53", "After": "#365521"}
    project.mutate(
        "PATCH",
        "",
        200,
        json={"viewport_appearance": {"background": {"dark": backgrounds["Before"]}}},
    )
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
    peer_path = None
    if lane == "apply":
        peer = project.mutate(
            "POST", CREATE, 201, json=note("Original peer", position=[0, -1.65, 0])
        ).json()["pin"]
        peer_path = pin_thread(peer["id"]) + "/scene-diff"
    asset = upload(editor, triangle(0.35, [0.1, 0.9, 0.2, 1]), "glb")
    added = str(uuid4())
    draft = editor.request(
        "POST" if peer_path else "PUT",
        project.path + ("/comment-scene-diffs" if peer_path else path),
        201 if peer_path else 200,
        json={
            **({"pin_ids": [peer["id"], pin["id"]]} if peer_path else {"revision": 0}),
            "operations": [
                {"op": "set_viewport_background", "changes": {"dark": backgrounds["After"]}},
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
    original_thread = project.get(thread).json() if lane in {"apply", "retired"} else None
    counts = comment_counts(editor)
    capture = os.environ.get("CP_COMPARISON_SCREENSHOT_DIR") if lane != "apply" else None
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
                    "etag": saved.headers["etag"],
                    "revision": draft["revision"],
                    "proposalId": draft["proposal_id"],
                    "backgrounds": backgrounds,
                }
            ),
        },
    )
    assert result.returncode == 0, result.stderr + result.stdout
    receipt = json.loads(result.stdout.splitlines()[-1])
    print(receipt)
    current = project.get("/scene-objects")
    metadata = project.get()
    assert metadata.headers["etag"] == current.headers["etag"]
    assert (
        metadata.json()["viewport_appearance"]["background"]["dark"]
        == backgrounds["After" if lane == "apply" else "Before"]
    )
    if lane == "apply":
        assert receipt["writes"] == 1 and not receipt["attachments"]
        initial_revision = int(saved.headers["etag"].strip('"'))
        expected = {
            "revision": draft["revision"],
            "reviewed_scene_revision": initial_revision,
            "applied_scene_revision": initial_revision + 1,
        }
        witness = receipt["handoffEvidence"]
        assert witness["blockedApplyPosts"] == 0
        assert witness["heldFrames"] > 0
        assert witness["successorRevision"] == expected["applied_scene_revision"]
        exact = project.get(path).json()
        assert exact["state"] == "applied" and exact["operations"] == []
        assert exact["proposal_id"] == draft["proposal_id"]
        assert project.get(peer_path).json() == exact
        assert {k: exact["receipt"][k] for k in expected} == expected
        assert current.headers["etag"] == f'"{initial_revision + 1}"'
        objects = {row["id"]: row for row in current.json()}
        assert set(objects) == {model["id"], added}
        assert objects[model["id"]]["position"] == [1.25, 0, 0]
        assert objects[added]["position"] == [0, -1.2, 0]
        assert objects[added]["library_asset_id"] == asset["id"]
        assert objects[added]["library_asset_file_id"] == asset["primary_file_id"]
        assert not project.get("/comment-pins").json()
        committed_thread = project.get(thread).json()
        assert committed_thread["pin"]["id"] == pin["id"]
        assert len(committed_thread["messages"]) == 1
        assert committed_thread["messages"] == original_thread["messages"]
        assert comment_counts(editor) == counts
        assert editor.llm.requests == []
        print(
            f"Independent HTTP readback: {expected}, exact moved and added placements, "
            "shared peer receipt and unchanged original thread message"
        )
        return
    assert current.json() == saved.json()
    assert project.get(path).json() == draft
    current_thread = project.get(thread).json()
    if lane == "retired":
        assert current_thread == original_thread
    replies = current_thread["messages"][1:]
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
