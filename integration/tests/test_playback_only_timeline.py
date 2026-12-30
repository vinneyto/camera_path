import json
import os
import subprocess
import sys

import pytest
from conftest import ROOT, Project
from test_api_keys import issue
from test_comment_threads import CREATE, note
from test_scene_groups import BOX, OBJECTS
from test_timeline_visibility import CAPABILITY
from test_timeline_visibility import key as visibility_key
from test_timeline_visibility import track as visibility_track


def test_timeline_authoring_through_scoped_agent_cli(editor, tmp_path):
    project = editor.project("Agent timeline write and readback")
    _, allowed = issue(editor, "agent", allow_destructive=True)
    _, limited = issue(editor, "agent")
    _, worker = issue(editor, "worker")

    def config(name, bearer):
        key = tmp_path / f"{name}.key"
        key.touch(mode=0o600)
        key.write_text(bearer["Authorization"].removeprefix("Bearer "))
        path = tmp_path / f"{name}.toml"
        path.write_text(f'api_url = "{editor.url}"\nkey_file = "{key}"\n')
        return path

    allowed_config = config("allowed", allowed)
    limited_config = config("limited", limited)
    worker_config = config("worker", worker)

    def cli(operation, *, tag=None, body=None, key_id=None, auth=allowed_config, denied=None):
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "import sys; from pathlib import Path; from camera_path_cli.agent import run; "
                "run(Path(sys.argv.pop(1)))",
                str(auth),
                operation,
                "--project-id",
                project.id,
                "--with-etag",
                *(["--if-match", tag] if tag else []),
                *(["--json", "-"] if body is not None else []),
                *(["--keyframe-id", key_id] if key_id else []),
            ],
            env={**os.environ, "PYTHONPATH": str(ROOT / "cli/src")},
            input=json.dumps(body) if body is not None else None,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if denied:
            assert result.returncode == 1 and f"HTTP {denied}" in result.stderr
            assert not result.stdout
            return None
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    compiled = "getCompiledTrajectory"
    patch = "patchProjectTimeline"
    initial = cli(compiled)
    assert "timeline" not in initial["data"]
    curve = {
        "id": "cli-curve",
        "name": "Independent route",
        "segments": [
            {"p0": [0, 0, 0], "p1": [0, 3, 0], "p2": [3, 3, 0], "p3": [3, 0, 0]}
        ],
    }
    geometry = cli(
        "replaceTrajectoryObjects",
        tag=initial["etag"],
        body={"trajectory_objects": [curve]},
        auth=limited_config,
    )
    assert cli(compiled) == geometry
    assert geometry["data"]["trajectory_objects"][0]["id"] == "cli-curve"
    assert "timeline" not in geometry["data"]
    initial = geometry
    key = {"id": "focus", "time_seconds": 2, "bokeh_scale": 7}
    track = {"kind": "depth_of_field", "keys": [key]}
    # Explicitly removing the implicit legacy source requires the grant even when
    # there is no route. Leave that source intact for a non-destructive author.
    cli(patch, tag=initial["etag"], body={"camera_progress": None}, auth=limited_config, denied=403)
    added = cli(
        patch,
        tag=initial["etag"],
        body={"duration_seconds": 8, "depth_of_field": track},
        auth=limited_config,
    )
    assert cli(compiled) == added
    assert not added["data"]["position_segments"]
    assert added["data"]["timeline"]["duration_seconds"] == 8
    track["keys"] = [{**key, "time_seconds": 4, "bokeh_scale": 9}]
    cli(patch, tag=initial["etag"], body={"depth_of_field": track}, denied=409)
    updated = cli(patch, tag=added["etag"], body={"depth_of_field": track}, auth=limited_config)
    saved_key = cli(compiled)["data"]["timeline"]["depth_of_field"]["keys"][0]
    assert {field: saved_key[field] for field in track["keys"][0]} == track["keys"][0]
    remove = {"depth_of_field": "legacy"}
    cli(patch, tag=updated["etag"], body=remove, auth=limited_config, denied=403)
    cli(patch, tag=updated["etag"], body=remove, auth=worker_config, denied=401)
    editor.request(
        "PATCH",
        project.path + "/timeline",
        401,
        auth=False,
        headers={"If-Match": updated["etag"]},
        json=remove,
    )
    assert cli(compiled) == updated
    removed = cli(patch, tag=updated["etag"], body=remove)
    assert removed["data"]["timeline"]["depth_of_field"] == "legacy"
    public = editor.request("GET", project.path + "/trajectory/compiled", auth=False)
    assert public.headers["etag"] == removed["etag"]
    assert public.json() == removed["data"]

    target = project.mutate("POST", OBJECTS, 201, json=BOX).json()["id"]
    capability = editor.request("GET", CAPABILITY, auth=False)
    assert capability.headers["cache-control"] == "no-store"
    assert capability.json()["visibility_tracks"] is True
    tracks = [visibility_track(target, visibility_key("hide", 2, False))]
    added_visibility = cli(
        patch, tag=cli(compiled)["etag"], body={"visibility_tracks": tracks}, auth=limited_config
    )
    assert cli(compiled) == added_visibility
    assert added_visibility["data"]["timeline"]["visibility_tracks"] == tracks
    tracks = [visibility_track(target, visibility_key("hide", 4, False))]
    updated_visibility = cli(
        patch, tag=added_visibility["etag"], body={"visibility_tracks": tracks}, auth=limited_config
    )
    assert cli(compiled) == updated_visibility
    assert updated_visibility["data"]["timeline"]["visibility_tracks"] == tracks

    for read_op, set_op, delete_op, field, settings in (
        (
            "getSpeedTimeline",
            "updateMotionProfile",
            "deleteSpeedTimeline",
            "default_speed",
            {"default_speed": 2},
        ),
        (
            "getAimTimeline",
            "updateCameraTrack",
            "deleteAimTimeline",
            "default_aim",
            {"default_aim": {"kind": "follow_path", "direction": "backward"}},
        ),
        (
            "getOrientationTimeline",
            "updateCameraOrientation",
            "deleteOrientationTimeline",
            "default_orientation",
            {"yaw_deg": 30},
        ),
        (
            "getLidarTimeline",
            "setLidarTimeline",
            "deleteLidarTimeline",
            "lidar_keyframe",
            {"vertical_fov_deg": 45},
        ),
    ):
        baseline = cli(read_op)
        cli(set_op, tag=baseline["etag"], body=settings)
        changed = cli(read_op)
        assert changed["data"][field] != baseline["data"][field]
        cli(delete_op, tag=changed["etag"])
        assert cli(read_op)["data"] == baseline["data"]

    legacy = cli("getDepthOfFieldTimeline")
    added = cli("createDepthOfFieldTimeline", tag=legacy["etag"])
    key_id = next(iter(added["data"]["keyframes"]))
    changed = cli(
        "updateDepthOfFieldKeyframe", tag=added["etag"], key_id=key_id, body={"bokeh_scale": 8}
    )
    readback = cli("getDepthOfFieldTimeline")
    assert readback["etag"] == changed["etag"]
    assert readback["data"]["keyframes"][key_id]["bokeh_scale"] == 8
    cli("deleteDepthOfFieldKeyframe", tag=readback["etag"], key_id=key_id)
    assert cli("getDepthOfFieldTimeline")["data"] == legacy["data"]

    retained = cli(compiled)
    assert retained["data"]["timeline"]["visibility_tracks"] == tracks
    remove_visibility = {"visibility_tracks": []}
    cli(patch, tag=updated_visibility["etag"], body=remove_visibility, denied=409)
    cli(patch, tag=retained["etag"], body=remove_visibility, auth=limited_config, denied=403)
    cleared = cli(patch, tag=retained["etag"], body=remove_visibility)
    assert cli(compiled) == cleared
    assert "visibility_tracks" not in cleared["data"]["timeline"]


@pytest.mark.skipif(os.environ.get("CP_TEST_TRAJECTORY_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_mounted_playback_only_timeline(editor, layout):
    created = editor.request(
        "POST",
        "/api/v1/projects",
        201,
        json={"name": "Playback only", "timeline_duration_seconds": 10},
    )
    project = Project(editor, created.json()["id"])
    ids = [project.anchor(str(z), (0, 0, z))["id"] for z in (5, -3)]
    focus = project.mutate(
        "POST", "/scene-points", 201, json={"label": "Focus point", "position": [2, 3, 4]}
    ).json()["id"]
    comment = "Comment available after playback"
    comment_id = project.mutate("POST", CREATE, 201, json=note(comment, position=[2, 2, 0])).json()[
        "pin"
    ]["id"]
    run_playback_browser(
        editor,
        project,
        layout=layout,
        anchorIds=ids,
        focusId=focus,
        comment=comment,
        commentId=comment_id,
    )


@pytest.mark.skipif(os.environ.get("CP_TEST_TRAJECTORY_PREVIEW") != "1", reason="requires Chromium")
def test_mounted_playback_only_lidar_catchup(editor):
    project, comment, comment_id = seed_lidar_playback_case(
        editor, "Held LiDAR body with one playback track"
    )
    run_playback_browser(
        editor, project, layout="desktop", comment=comment, commentId=comment_id, laggingLidar=True
    )


@pytest.mark.skipif(os.environ.get("CP_TEST_TRAJECTORY_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_mounted_workspace_recovers_from_lidar_503(editor, layout):
    name = "Workspace with an isolated LiDAR outage"
    project, comment, comment_id = seed_lidar_playback_case(editor, name)
    run_playback_browser(
        editor,
        project,
        layout=layout,
        comment=comment,
        commentId=comment_id,
        workspaceLidarFailure=name,
    )


def seed_lidar_playback_case(editor, name):
    project = editor.project(name)
    project.mutate(
        "PATCH",
        "/timeline",
        json={
            "duration_seconds": 120,
            "camera_progress": None,
            "depth_of_field": {
                "kind": "depth_of_field",
                "keys": [{"id": "focus", "time_seconds": 2, "bokeh_scale": 8}],
            },
        },
    )
    comment = "Comment after LiDAR catch-up"
    comment_id = project.mutate("POST", CREATE, 201, json=note(comment, position=[2, 2, 0])).json()[
        "pin"
    ]["id"]
    return project, comment, comment_id


def run_playback_browser(editor, project, **fixture):
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=155,
        env={
            **os.environ,
            "CP_REVIEW_HTTP_TOKEN": editor.token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(
                {
                    "project": project.id,
                    "backend": editor.url,
                    "trajectoryCase": "playback-only",
                    **fixture,
                }
            ),
        },
    )
