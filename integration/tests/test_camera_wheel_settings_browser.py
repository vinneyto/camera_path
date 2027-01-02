"""Real desktop wheel and per-user preference persistence in the mounted editor."""

import json
import os
import subprocess

import pytest
from conftest import ROOT


@pytest.mark.skipif(
    os.environ.get("CP_TEST_CAMERA_WHEEL_SETTINGS") != "1", reason="requires Chromium"
)
def test_camera_view_wheel_settings_browser(editor):
    project = editor.project("Wheel preference fixture")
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
    revision = project.get().headers["etag"]
    subprocess.run(
        ["node", "scripts/camera-view-wheel-settings-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=180,
        env={
            **os.environ,
            "CP_CAMERA_WHEEL_TOKEN": editor.token,
            "CP_CAMERA_WHEEL_CONFIG": json.dumps(
                {"backend": editor.url, "project": project.id, "id": object_id}
            ),
        },
    )
    assert project.get().headers["etag"] == revision
    session = editor.request("GET", "/api/v1/auth/session").json()
    assert editor.request(
        "GET",
        "/api/v1/profile/editor-settings",
        headers={"X-Camera-Path-Settings-Session": session["session_id"]},
    ).json() == {
        "invert_touch_camera_scroll": True,
        "invert_wheel_camera_scroll": True,
    }
