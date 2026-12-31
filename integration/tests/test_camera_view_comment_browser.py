"""Trusted touch contacts in the mounted editor, backed by disposable SQLite."""

import json
import os
import subprocess

import pytest
from conftest import ROOT
from test_library import upload
from test_shared_model_source_browser import green_splat


@pytest.mark.skipif(
    os.environ.get("CP_TEST_CAMERA_VIEW_COMMENT") != "1", reason="requires Chromium"
)
@pytest.mark.parametrize("route", ["native", "legacy", "grid", "splat"])
def test_camera_view_mobile_comment(editor, route):
    project = editor.project(f"Paused mobile camera comments — {route}")
    if route == "splat":
        asset = upload(editor, green_splat(), "ply")
        model = {
            "position": [0, 1, 1],
            "library_asset_id": asset["id"],
            "library_asset_file_id": asset["primary_file_id"],
        }
    else:
        model = {
            "position": [3, 1, 0] if route == "grid" else [0, 1, 0],
            "scale": [2, 2, 2],
            "primitive": json.dumps({"type": "cube", "color": "#4ecd85"}),
        }
    object_id = project.mutate("POST", "/scene-objects", 201, json=model).json()["id"]
    if route != "legacy":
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
    else:
        anchors = [
            project.mutate(
                "POST",
                "/anchors",
                201,
                json={"label": str(z), "surface_position": [0, 1, z], "lift": 0},
            ).json()["id"]
            for z in (6, 4)
        ]
        project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors})
    compiled = project.get("/trajectory/compiled").json()
    assert bool(compiled["position_segments"]) == (route == "legacy")
    assert project.get("/comment-pins").json() == []
    subprocess.run(
        ["node", "scripts/camera-view-mobile-comment-browser.mjs"],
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
                    "route": route,
                }
            ),
        },
    )
    pins = project.get("/comment-pins").json()
    assert len(pins) == 1
    assert pins[0]["text"] == "Paused Camera View comment"
    assert pins[0]["scene_object_id"] == (None if route == "grid" else object_id)
    assert pins[0]["position"] == pytest.approx(
        [0, 0, 2] if route == "grid" else [0, 1.14, 1] if route == "splat" else [0, 1, 1],
        abs=0.15 if route == "splat" else 0.08,
    )
