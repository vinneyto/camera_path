"""Trusted desktop modifier contacts in the mounted editor, backed by disposable SQLite."""

import json
import os
import subprocess

import pytest
from conftest import ROOT


@pytest.mark.skipif(
    os.environ.get("CP_TEST_DESKTOP_CAMERA_COMMENT") != "1", reason="requires Chromium"
)
@pytest.mark.parametrize("platform", ["linux", "mac"])
def test_camera_view_desktop_comment(editor, platform):
    project = editor.project(f"Paused desktop camera comments — {platform}")
    object_id = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "position": [0, 1, 0],
            "scale": [2, 2, 2],
            "primitive": json.dumps({"type": "cube", "color": "#4ecd85"}),
        },
    ).json()["id"]
    project.mutate(
        "PATCH",
        "/timeline",
        json={
            "duration_seconds": 4,
            "camera_position": {
                "kind": "camera_position",
                "keys": [
                    {
                        "id": "start",
                        "time_seconds": 0,
                        "value": {"kind": "world", "position": [0, 1, 6]},
                    },
                    {
                        "id": "end",
                        "time_seconds": 4,
                        "value": {"kind": "world", "position": [0, 1, 4]},
                    },
                ],
            },
            "camera_orientation": {
                "kind": "camera_orientation",
                "keys": [
                    {
                        "id": "front",
                        "time_seconds": 0,
                        "value": {"kind": "quaternion", "quaternion": [0, 0, 0, 1]},
                    },
                ],
            },
        },
    )
    compiled = project.get("/trajectory/compiled").json()
    assert not compiled["position_segments"]
    assert project.get("/comment-pins").json() == []
    subprocess.run(
        ["node", "scripts/camera-view-desktop-comment-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=150,
        env={
            **os.environ,
            "CP_CAMERA_COMMENT_TOKEN": editor.token,
            "CP_CAMERA_COMMENT_CONFIG": json.dumps(
                {
                    "backend": editor.url,
                    "project": project.id,
                    "id": object_id,
                    "platform": platform,
                }
            ),
        },
    )
    pins = project.get("/comment-pins").json()
    assert len(pins) == 1
    assert pins[0]["text"] == "Paused Camera View comment"
    assert pins[0]["scene_object_id"] == object_id
    assert pins[0]["position"] == pytest.approx([0, 1, 1], abs=0.08)
