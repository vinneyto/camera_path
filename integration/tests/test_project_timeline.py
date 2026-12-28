import json
import os
import subprocess
from copy import deepcopy

import pytest
from conftest import ROOT, Project
from test_api_keys import issue
from test_comment_scene_diff import new_diff, replace
from test_comment_trajectory_proposal import anchors, trajectory


def progress(enabled=True):
    return {
        "kind": "camera_progress",
        "enabled": enabled,
        "keys": [
            {"id": "start", "time_seconds": 0, "progress": 0, "interpolation_to_next": "hold"},
            {"id": "shared", "time_seconds": 3, "progress": 0.6, "interpolation_to_next": "linear"},
            {"id": "end", "time_seconds": 6, "progress": 1, "interpolation_to_next": "linear"},
        ],
    }


def test_new_seconds_project_does_not_infer_motion_from_added_geometry(editor):
    response = editor.request(
        "POST",
        "/api/v1/projects",
        201,
        json={"name": "New seconds project", "timeline_duration_seconds": 10},
    )
    project = Project(editor, response.json()["id"])
    compiled = project.get("/trajectory/compiled").json()
    assert compiled["timeline"]["camera_progress"] is None
    assert compiled["timeline"]["duration_seconds"] == 10
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors(project)})
    with_route = project.get("/trajectory/compiled").json()
    assert with_route["position_segments"]
    assert with_route["timeline"] == compiled["timeline"]


def test_seconds_tracks_are_independent_revisioned_and_leave_legacy_resources_intact(editor):
    project = editor.project("Seconds timeline")
    compiled_url = project.path + "/trajectory/compiled"
    legacy = editor.request("GET", compiled_url, auth=False)
    assert "timeline" not in legacy.json()
    patch = {
        "duration_seconds": 6,
        "camera_progress": None,
        "orientation": {
            "kind": "camera_orientation",
            "keys": [{"id": "shared", "time_seconds": 3, "orientation": {"yaw_deg": 24}}],
        },
        "depth_of_field": {
            "kind": "depth_of_field",
            "keys": [{"id": "shared", "time_seconds": 3, "bokeh_scale": 7}],
        },
    }
    saved = project.mutate("PATCH", "/timeline", json=patch)
    timeline = saved.json()["timeline"]
    assert timeline["duration_seconds"] == 6
    assert timeline["camera_progress"] is None
    assert timeline["orientation"]["keys"][0]["orientation"]["yaw_deg"] == 24
    assert timeline["depth_of_field"]["keys"][0]["bokeh_scale"] == 7
    assert timeline["orientation"]["keys"][0]["time_seconds"] == 3
    assert timeline["depth_of_field"]["keys"][0]["time_seconds"] == 3
    assert saved.json()["position_segments"] == []
    unsigned = editor.request("GET", compiled_url, auth=False)
    assert unsigned.json() == saved.json()
    assert unsigned.headers["etag"] == saved.headers["etag"]
    editor.request(
        "PATCH",
        project.path + "/timeline",
        401,
        auth=False,
        headers={"If-Match": saved.headers["etag"]},
        json={"duration_seconds": 9},
    )
    editor.request(
        "PATCH",
        project.path + "/timeline",
        409,
        headers={"If-Match": legacy.headers["etag"]},
        json={"duration_seconds": 8},
    )
    project.mutate("PATCH", "/timeline", 422, json={"duration_seconds": 2})
    assert editor.request("GET", compiled_url).headers["etag"] == saved.headers["etag"]
    duplicate = progress()
    duplicate["keys"][1]["time_seconds"] = 0
    project.mutate("PATCH", "/timeline", 422, json={"camera_progress": duplicate})

    a, b = project.anchor("A", (0, 0, 0)), project.anchor("B", (8, 0, 0))
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": [a["id"], b["id"]]})
    route = editor.request("GET", compiled_url).json()["position_segments"]
    assert route
    for motion in [progress(), progress(False), None, progress()]:
        result = project.mutate("PATCH", "/timeline", json={"camera_progress": motion}).json()
        assert result["position_segments"] == route
        assert result["timeline"]["orientation"] == timeline["orientation"]
        assert result["timeline"]["depth_of_field"] == timeline["depth_of_field"]
        assert result["timeline"]["duration_seconds"] == 6
        assert result["timeline"]["camera_progress"] == motion

    legacy_edit = project.mutate("PATCH", "/motion", json={"default_speed": 2.5}).json()
    assert legacy_edit["default_speed"] == 2.5
    assert "timeline" not in project.get().json()
    current = editor.request("GET", compiled_url).json()
    expected = deepcopy(timeline)
    expected["camera_progress"] = progress()
    assert current["timeline"] == expected
    assert current["position_segments"] == route
    assert current["duration_seconds"] != 6

    _, agent = issue(editor, "agent")
    canonical = editor.request("GET", compiled_url, auth=False)
    editor.request(
        "PATCH",
        project.path + "/timeline",
        403,
        auth=False,
        headers={**agent, "If-Match": canonical.headers["etag"]},
        json={"camera_progress": None},
    )
    by_agent = editor.request(
        "PATCH",
        project.path + "/timeline",
        auth=False,
        headers={**agent, "If-Match": canonical.headers["etag"]},
        json={"camera_progress": progress(False)},
    )
    assert by_agent.json()["timeline"]["camera_progress"]["enabled"] is False


def test_preexisting_route_proposal_pairs_with_the_current_independent_clock(editor):
    project = editor.project()
    saved_anchors = anchors(project, z=3)
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": saved_anchors})
    command = trajectory(anchors(project))
    diff = new_diff(project)
    original = replace(editor, project, diff, command).json()
    assert "timeline" not in original["camera_projection"]["trajectory"]["before"]

    existing = project.get("/trajectory/compiled")
    edited = project.mutate(
        "PATCH", "/timeline", json={"duration_seconds": 9, "camera_progress": None}
    )
    current = project.get(diff).json()
    assert current["revision"] == original["revision"]
    projection = current["camera_projection"]
    for side in ("before", "after"):
        assert projection["trajectory"][side]["timeline"] == edited.json()["timeline"]
        assert projection["trajectory"][side]["revision"] == edited.json()["revision"]
    assert projection["trajectory"]["before"] == edited.json()
    assert (
        projection["trajectory"]["before"]["position_segments"]
        != projection["trajectory"]["after"]["position_segments"]
    )
    editor.request(
        "POST",
        project.path + diff + "/apply",
        409,
        headers={"If-Match": existing.headers["etag"]},
        json={"revision": 1},
    )
    assert project.get("/trajectory/compiled").json() == edited.json()
    receipt = project.mutate("POST", diff + "/apply", json={"revision": 1}).json()
    assert project.get("/trajectory/compiled").json() == {
        **projection["trajectory"]["after"],
        "revision": receipt["applied_scene_revision"],
    }


@pytest.mark.skipif(os.environ.get("CP_TEST_TRAJECTORY_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_project_timeline_browser(editor, layout):
    project = editor.project("Mounted project seconds")
    positions = [(0, 0, 5), (0, 0, -3)]
    ids = [project.anchor(f"Route {position[2]}", position)["id"] for position in positions]
    project.mutate(
        "PATCH",
        "/timeline",
        json={
            "duration_seconds": 6,
            "camera_progress": None,
            "orientation": {
                "kind": "camera_orientation",
                "keys": [
                    {"id": "shared", "time_seconds": 3, "orientation": {"yaw_deg": 25}},
                ],
            },
            "depth_of_field": {
                "kind": "depth_of_field",
                "keys": [
                    {"id": "shared", "time_seconds": 3, "bokeh_scale": 7},
                ],
            },
        },
    )
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=160,
        env={
            **os.environ,
            "CP_REVIEW_HTTP_TOKEN": editor.token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(
                {
                    "project": project.id,
                    "backend": editor.url,
                    "layout": layout,
                    "trajectoryCase": "project-seconds",
                    "anchorIds": ids,
                }
            ),
        },
    )
    compiled = project.get("/trajectory/compiled").json()
    assert compiled["position_segments"][0]["p0"] == list(positions[0])
    assert compiled["timeline"]["camera_progress"] is None
    assert compiled["timeline"]["depth_of_field"]["keys"][0]["bokeh_scale"] == 7
