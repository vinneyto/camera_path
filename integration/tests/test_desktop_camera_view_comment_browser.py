"""Trusted desktop camera input in the mounted editor, backed by disposable SQLite."""

import json
import os
import subprocess

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread

pytestmark = pytest.mark.skipif(
    os.environ.get("CP_TEST_DESKTOP_CAMERA_COMMENT") != "1", reason="requires Chromium"
)


def camera_project(editor, name):
    project = editor.project(name)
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
    return project, object_id


def run_browser(editor, project, object_id, **options):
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
                    **options,
                }
            ),
        },
    )


@pytest.mark.parametrize("platform", ["linux", "mac"])
def test_camera_view_desktop_comment(editor, platform):
    project, object_id = camera_project(editor, f"Paused desktop camera comments — {platform}")
    assert project.get("/comment-pins").json() == []
    run_browser(editor, project, object_id, platform=platform)
    pins = project.get("/comment-pins").json()
    assert len(pins) == 1
    assert pins[0]["text"] == "Paused Camera View comment"
    assert pins[0]["scene_object_id"] == object_id
    assert pins[0]["position"] == pytest.approx([0, 1, 1], abs=0.08)


@pytest.mark.parametrize("renderer", ["webgl", "webgpu"])
def test_camera_view_projected_wheel(editor, renderer):
    project, object_id = camera_project(editor, f"Projected wheel — {renderer}")
    labels = "/scene-text-labels"
    plain = project.mutate(
        "POST", labels, 201, json={"text": "Plain fixture label", "position": [-1.6, 1.4, 0]}
    ).json()["id"]
    fitted = project.mutate(
        "POST",
        labels,
        201,
        json={
            "text": "**Fitted fixture label**",
            "position": [1.4, 1.9, 0],
            "line_mode": "multiline",
            "format": "markdown",
            "width_px": 165,
            "max_height_px": 85,
        },
    ).json()["id"]
    long = project.mutate(
        "POST",
        labels,
        201,
        json={
            "text": "\n\n".join(f"**Fixture note {i}**: scroll to read more." for i in range(20)),
            "position": [1.4, 1.1, 0],
            "line_mode": "multiline",
            "format": "markdown",
            "width_px": 165,
            "max_height_px": 85,
        },
    ).json()["id"]
    project.mutate(
        "POST",
        "/distance-measurements",
        201,
        json={"start": [-1.8, 0.3, 0], "end": [-0.8, 0.3, 0]},
    )
    pin = project.mutate(
        "POST", CREATE, 201, json=note("Fixture conversation", position=[-1.6, 2.2, 0])
    ).json()["pin"]["id"]
    project.mutate(
        "POST",
        pin_thread(pin),
        201,
        json=note("\n".join(f"Fixture reply line {i}." for i in range(75))),
    )
    short_pin = project.mutate(
        "POST", CREATE, 201, json=note("Short fixture comment", position=[0.6, 2.0, 0])
    ).json()["pin"]["id"]
    revision = project.get().headers["etag"]
    run_browser(
        editor,
        project,
        object_id,
        renderer=renderer,
        wheel={"plain": plain, "fitted": fitted, "long": long, "pin": pin, "shortPin": short_pin},
    )
    assert project.get().headers["etag"] == revision
