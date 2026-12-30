import json
import os
import sqlite3
import subprocess
from contextlib import closing
from copy import deepcopy
from dataclasses import dataclass, field

import pytest
from conftest import ROOT, Backend, Project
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
    capability = editor.request("GET", "/api/v1/capabilities/project-timeline", auth=False)
    assert capability.json()["version"] == 1
    assert capability.json()["visibility_tracks"] is True
    assert capability.headers["cache-control"] == "no-store"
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


def scene_point(project, name):
    return project.mutate(
        "POST", "/scene-points", 201, json={"label": name, "position": [2, 3, 4]}
    ).json()["id"]


def test_seconds_focus_allows_only_the_same_retained_deleted_reference(editor):
    project = editor.project("Focus target repair")
    dead = scene_point(project, "Deleted")
    valid = scene_point(project, "Replacement")
    foreign = scene_point(editor.project("Other project"), "Foreign")

    def target(point):
        return {"kind": "scene_point", "scene_point_id": point}

    center = {"kind": "center_weighted_9"}
    stale = {"id": "stale", "time_seconds": 1, "focus": target(dead)}
    independent = {"id": "other", "time_seconds": 2, "focus": center}

    def patch(*keys, status=200):
        return project.mutate(
            "PATCH",
            "/timeline",
            status,
            json={"depth_of_field": {"kind": "depth_of_field", "keys": keys}},
        )

    unconfigured = project.get("/trajectory/compiled")
    patch({**stale, "focus": target(foreign)}, status=422)
    assert project.get("/trajectory/compiled").content == unconfigured.content
    patch(stale, independent)
    project.mutate("DELETE", f"/scene-points/{dead}", 204)
    before = project.get("/trajectory/compiled")
    retained = before.json()["timeline"]["depth_of_field"]["keys"][0]
    assert retained["focus"] == target(dead)
    assert retained.get("focus_position") is None
    updated = patch(stale, {**independent, "bokeh_scale": 9})
    assert updated.headers["etag"] != before.headers["etag"]
    assert updated.json()["timeline"]["depth_of_field"]["keys"][0] == retained
    updated = patch({**stale, "bokeh_scale": 8}, independent)
    assert updated.json()["timeline"]["depth_of_field"]["keys"][0]["bokeh_scale"] == 8
    for rejected in [
        ({**stale, "focus": target(foreign)}, independent),
        ({**stale, "focus": target("missing")}, independent),
        (stale, {**independent, "focus": target(dead)}),
        ({**stale, "id": "new-id"}, independent),
    ]:
        patch(*rejected, status=422)
        reread = project.get("/trajectory/compiled")
        assert reread.headers["etag"] == updated.headers["etag"]
        assert reread.json() == updated.json()
    repaired = patch({**stale, "focus": target(valid)}, independent)
    replacement = repaired.json()["timeline"]["depth_of_field"]["keys"][0]
    assert replacement["focus"] == target(valid)
    assert replacement["focus_position"] == [2, 3, 4]
    cleared = patch({**stale, "focus": center}, independent)
    assert cleared.json()["timeline"]["depth_of_field"]["keys"][0]["focus"] == center
    patch(stale, independent, status=422)


@pytest.fixture(scope="module")
def mounted_timeline_editor(tmp_path_factory):
    backend = Backend(tmp_path_factory.mktemp("mounted-project-timeline"))
    try:
        backend.setup()
        backend.login()
        yield backend
    finally:
        backend.close()


@dataclass(frozen=True)
class TimelineSessions:
    original: str = field(repr=False)
    other: str = field(repr=False)


@pytest.fixture(scope="module")
def timeline_sessions(mounted_timeline_editor):
    editor = mounted_timeline_editor
    original_token = editor.token
    assert original_token is not None
    try:
        # The app allows one editor account; a second sign-in gets a distinct
        # credential/session, not an alias for the original session.
        other_token = editor.login()
    finally:
        editor.token = original_token
    original_session = editor.request("GET", "/api/v1/auth/session").json()
    other_session = editor.request(
        "GET",
        "/api/v1/auth/session",
        auth=False,
        headers={"Authorization": f"Bearer {other_token}"},
    ).json()
    assert original_session["session_id"] != other_session["session_id"]
    return TimelineSessions(original_token, other_token)


@pytest.mark.skipif(
    os.environ.get("CP_TEST_TIMELINE_SAVE") != "1", reason="requires frontend Vitest dependencies"
)
@pytest.mark.parametrize("scenario", ["same", "replaced", "logout", "at dispatch"])
def test_timeline_save_crosses_real_http_and_sqlite(
    mounted_timeline_editor, timeline_sessions, scenario
):
    editor = mounted_timeline_editor

    project = editor.project("Timeline save fence")
    seed = {
        "duration_seconds": 10,
        "depth_of_field": {
            "kind": "depth_of_field",
            "keys": [
                {"id": "focus", "time_seconds": 3, "bokeh_scale": 6, "focus_range_scale": 0.25},
                {"id": "other", "time_seconds": 8, "bokeh_scale": 20},
            ],
        },
    }
    initial = project.mutate("PATCH", "/timeline", json=seed)
    selector = f"binds the mounted save to the original session: {scenario}$"
    result = subprocess.run(
        [
            "node",
            "node_modules/vitest/vitest.mjs",
            "run",
            "--maxWorkers=1",
            "--disableConsoleIntercept",
            "apps/host/src/server/project-timeline-save.integration.test.tsx",
            "-t",
            selector,
        ],
        cwd=ROOT / "frontend",
        check=False,
        timeout=40,
        env={
            **os.environ,
            "CP_TIMELINE_SAVE_BACKEND": editor.url,
            "CP_TIMELINE_SAVE_PROJECT": project.id,
            "CP_TIMELINE_SAVE_A": timeline_sessions.original,
            "CP_TIMELINE_SAVE_B": timeline_sessions.other,
        },
    )
    current = project.get("/trajectory/compiled")
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        stored = json.loads(
            db.execute(
                "SELECT data FROM project_timelines WHERE project_id=?", (project.id,)
            ).fetchone()[0]
        )
    keys = stored["depth_of_field"]["keys"]
    print(
        json.dumps(
            {
                "scenario": scenario,
                "vitest_exit": result.returncode,
                "initial_etag": initial.headers["etag"],
                "final_etag": current.headers["etag"],
                "sqlite_duration": stored["duration_seconds"],
                "sqlite_focus": [
                    {k: key[k] for k in ("id", "bokeh_scale", "focus_range_scale")} for key in keys
                ],
            }
        )
    )
    assert result.returncode == 0
    revision = initial.json()["revision"]
    advances = int(scenario == "same")
    assert current.headers["etag"] == f'"{revision + advances}"'
    assert stored["duration_seconds"] == (12 if scenario == "same" else 10)
    assert keys[0]["bokeh_scale"] == 6
    assert keys[0]["focus_range_scale"] == 0.25
    assert keys[1]["id"] == "other" and keys[1]["bokeh_scale"] == 20


def test_seconds_camera_aim_is_opt_in_and_preserves_route_and_legacy_track(editor):
    capabilities = editor.request("GET", "/api/v1/capabilities/project-timeline", auth=False).json()
    assert capabilities["seconds_camera_aim"] is True
    assert capabilities["native_visibility_tracks"] is True
    project = editor.project("Opt-in seconds Camera Aim")
    a, b = project.anchor("A", (0, 0, 0)), project.anchor("B", (4, 0, 0))
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": [a["id"], b["id"]]})
    target = project.mutate(
        "POST", "/scene-points", 201, json={"label": "Target", "position": [3, 2, 4]}
    ).json()
    legacy = project.get("/camera").json()
    route = project.get("/trajectory/compiled").json()
    assert "aim" not in route.get("timeline", {})
    aim = {
        "kind": "camera_aim",
        "keys": [
            {
                "id": "look",
                "time_seconds": 1.25,
                "aim": {"kind": "look_at_point", "scene_point_id": target["id"]},
            },
            {
                "id": "turn",
                "time_seconds": 3,
                "aim": {"kind": "follow_path", "direction": "backward"},
            },
        ],
    }
    foreign = {
        **aim,
        "keys": [
            {
                **aim["keys"][0],
                "aim": {
                    "kind": "look_at_point",
                    "scene_point_id": "missing",
                },
            }
        ],
    }
    project.mutate("PATCH", "/timeline", 422, json={"aim": foreign})
    label = project.mutate(
        "POST", "/scene-text-labels", 201, json={"text": "Label", "position": [1, 2, 3]}
    ).json()
    visibility = {
        "property": "visible",
        "enabled": True,
        "target": {"kind": "text_label", "id": label["id"]},
        "keys": [{"id": "hide", "time_seconds": 2, "value": False}],
    }
    saved = project.mutate(
        "PATCH", "/timeline", json={"aim": aim, "visibility_tracks": [visibility]}
    ).json()
    assert saved["timeline"]["aim"]["keys"][0]["target_position"] == [3, 2, 4]
    assert saved["position_segments"] == route["position_segments"]
    project.mutate("PATCH", "/motion", json={"default_speed": 2})
    assert project.get("/camera").json() == legacy
    assert project.get("/trajectory/compiled").json()["timeline"]["aim"] == saved["timeline"]["aim"]
    restored = project.mutate("PATCH", "/timeline", json={"aim": "legacy"}).json()["timeline"]
    assert "aim" not in restored
    assert restored["visibility_tracks"] == [visibility]
    assert project.get("/trajectory/compiled").json()["timeline"] == restored
