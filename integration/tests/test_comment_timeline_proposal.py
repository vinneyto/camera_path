"""Ordered camera track edits through the existing proposal HTTP contract."""

import json
import os
import subprocess
from uuid import uuid4

import pytest
from conftest import ROOT
from test_approved_local_agent import as_key, provision  # noqa: F401
from test_comment_scene_anchors import create_anchor
from test_comment_scene_diff import add_model, new_diff, replace
from test_comment_threads import CREATE, note, pin_thread
from test_comment_trajectory_proposal import anchors, trajectory


def uid():
    return str(uuid4())


def add_timeline(kind, **values):
    return {"op": "add_timeline", "timeline": {"kind": kind, "id": uid(), **values}}


def add_keyframe(kind, **values):
    return {"op": "add_keyframe", "keyframe": {"kind": kind, "id": uid(), **values}}


def remove_keyframe(kind, key):
    return {"op": "remove_keyframe", "timeline": kind, "keyframe_id": key}


def remove_timeline(kind, **values):
    return {"op": "remove_timeline", "timeline": {"kind": kind, **values}}


def seed_tracks(project):
    project.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors(project)})
    keep = project.mutate(
        "POST",
        "/camera/keyframes",
        201,
        json={
            "path_position": 0.1,
            "aim": {"kind": "follow_path"},
            "interpolation_to_next": "hold",
        },
    ).json()["id"]
    remove = project.mutate(
        "POST",
        "/camera/keyframes",
        201,
        json={"path_position": 0.5, "aim": {"kind": "follow_path", "direction": "backward"}},
    ).json()["id"]
    project.mutate("POST", "/camera/depth-of-field")
    project.mutate("POST", "/motion/keyframes", 201, json={"path_position": 0.25, "speed": 1.5})
    return keep, remove


def timeline_edits(remove_aim):
    return [
        add_timeline("orientation", path_position=0.25, orientation={"yaw_deg": 0}),
        add_keyframe("orientation", path_position=0.75, orientation={"yaw_deg": 90}),
        remove_keyframe("aim", remove_aim),
        remove_timeline("depth_of_field"),
    ]


def test_ordered_timelines_are_inert_until_editor_apply(editor, provision):  # noqa: F811
    project = editor.project()
    keep, remove = seed_tracks(project)
    project.mutate("PATCH", "/camera/lidar", json={"horizontal_resolution": 32})
    diff = new_diff(project)
    before = project.get("/trajectory/compiled")
    route = project.get("/trajectory").content
    lidar = project.get("/camera/lidar").json()
    scene = project.get("/scene-objects").content
    ops = timeline_edits(remove)
    key = provision(approved=False)
    draft = as_key(
        editor, key, "PUT", project.path + diff, json={"revision": 0, "operations": ops}
    ).json()
    assert project.get(diff).json() == draft
    compiled = draft["camera_projection"]["trajectory"]
    assert compiled["before"] == {**before.json(), "lidar_timeline": lidar}
    after = compiled["after"]
    assert after["position_segments"] == before.json()["position_segments"]
    assert after["motion_profile"] == before.json()["motion_profile"]
    assert after["lidar_timeline"] == lidar
    tracks = after["camera_track"]
    key_ids = [ops[0]["timeline"]["id"], ops[1]["keyframe"]["id"]]
    assert [item["id"] for item in tracks["orientation_keyframes"]] == key_ids
    assert [item["id"] for item in tracks["keyframes"]] == [keep]
    assert tracks["depth_of_field_keyframes"] == []
    public = editor.request("GET", project.path + "/public-comment-scene-diffs", auth=False).json()
    assert [item["camera_projection"] for item in public["proposals"]] == [
        draft["camera_projection"]
    ]
    apply = project.path + diff + "/apply"
    editor.request(
        "POST",
        apply,
        401,
        auth=False,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": 1},
    )
    as_key(editor, key, "POST", apply, 401, etag=before.headers["etag"], json={"revision": 1})
    assert project.get("/trajectory/compiled").content == before.content
    assert project.get("/trajectory").content == route
    assert project.get(diff).json() == draft

    receipt = project.mutate("POST", diff + "/apply", json={"revision": 1}).json()
    assert receipt["applied_scene_revision"] == before.json()["revision"] + 1
    assert project.get(diff).json()["receipt"] == receipt
    assert project.get("/trajectory").content == route
    assert project.get("/scene-objects").content == scene
    assert project.get("/camera/lidar").json() == lidar
    assert list(project.get("/camera/orientation").json()["keyframes"]) == key_ids
    after = {k: v for k, v in after.items() if k != "lidar_timeline"}
    assert project.get("/trajectory/compiled").json() == {
        **after,
        "revision": receipt["applied_scene_revision"],
    }


def test_invalid_or_stale_edits_do_not_commit_any_operation(editor):
    project = editor.project()
    _, remove = seed_tracks(project)
    diff = new_diff(project)
    before = project.get("/trajectory/compiled")
    op = timeline_edits(remove)
    box = add_model(uid())
    for invalid in (
        [op[1], op[0]],  # The key appears before its timeline.
        [*op, remove_keyframe("orientation", remove)],
        [*op, add_keyframe("orientation", path_position=0.75, orientation={})],
        [
            *op,
            add_keyframe(
                "aim", path_position=0.9, aim={"kind": "look_at_point", "scene_point_id": uid()}
            ),
        ],
        [*op, remove_timeline("lidar", id=uid())],
        [op[0], op[0]],
        [op[0], remove_timeline("orientation"), op[0]],  # Removed identity cannot be reused.
    ):
        editor.request(
            "PUT", project.path + diff, 409, json={"revision": 0, "operations": [box, *invalid]}
        )
        assert project.get(diff).json()["state"] == "none"
        assert project.get("/trajectory/compiled").content == before.content
    editor.request(
        "PUT",
        project.path + diff,
        422,
        json={
            "revision": 0,
            "operations": [
                add_keyframe("lidar", path_position=0),
            ],
        },
    )
    # The reference check in a later ordinary scene operation runs after
    # camera persistence. Both the track writes and earlier model insertion
    # must roll back, along with the project revision and proposal receipt.
    missing = {"op": "delete_model", "object_id": uid()}
    rejected = replace(editor, project, diff, *op, box, missing).json()
    project.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert project.get("/scene-objects").json() == []
    assert project.get("/trajectory/compiled").content == before.content
    assert project.get("/trajectory/compiled").headers["etag"] == before.headers["etag"]
    assert project.get(diff).json() == rejected
    draft = replace(editor, project, diff, box, *op, revision=1).json()
    project.mutate("PATCH", f"/camera/keyframes/{remove}", json={"path_position": 0.65})
    changed = project.get("/trajectory/compiled")
    assert project.get(diff).json()["camera_projection"] is None
    editor.request(
        "POST",
        project.path + diff + "/apply",
        409,
        headers={"If-Match": before.headers["etag"]},
        json={"revision": 2},
    )
    project.mutate("POST", diff + "/apply", 409, json={"revision": 2})
    assert project.get("/scene-objects").json() == []
    assert project.get("/trajectory/compiled").content == changed.content
    rejected = project.get(diff).json()
    assert rejected == {**draft, "camera_projection": None}


def test_route_and_tracks_share_one_projection_and_lidar_keeps_exact_id(editor):
    project = editor.project()
    diff = new_diff(project)
    route = trajectory(anchors(project))
    lidar = add_timeline("lidar", vertical_fov_deg=50, horizontal_resolution=16)
    speed = add_timeline("speed", path_position=0.3, speed=2)
    point = project.mutate(
        "POST", "/scene-points", 201, json={"label": "Focus point", "position": [0, 1, -3]}
    ).json()
    dof = add_timeline(
        "depth_of_field",
        path_position=0.5,
        focus={"kind": "scene_point", "scene_point_id": point["id"]},
        bokeh_scale=2,
    )
    editor.request(
        "PUT", project.path + diff, 409, json={"revision": 0, "operations": [speed, route]}
    )
    draft = replace(editor, project, diff, route, lidar, speed, dof).json()
    compiled = draft["camera_projection"]["trajectory"]
    assert compiled["before"]["position_segments"] == []
    assert compiled["before"]["lidar_timeline"]["lidar_keyframe"] is None
    projected_dof = compiled["after"]["camera_track"]["depth_of_field_keyframes"]
    assert projected_dof[0]["focus"]["position"] == point["position"]
    project.mutate("POST", diff + "/apply", json={"revision": 1})
    saved = project.get("/camera/lidar").json()
    assert compiled["after"]["lidar_timeline"] == saved
    assert saved["lidar_keyframe"]["id"] == lidar["timeline"]["id"]
    assert list(project.get("/motion").json()["keyframes"]) == [speed["timeline"]["id"]]

    diff = new_diff(project)
    draft = replace(
        editor, project, diff, remove_timeline("lidar", id=saved["lidar_keyframe"]["id"])
    ).json()
    project.mutate("DELETE", "/camera/lidar", 204)
    project.mutate(
        "PATCH", "/camera/lidar", json={"vertical_fov_deg": 50, "horizontal_resolution": 16}
    )
    current = project.get("/camera/lidar").json()["lidar_keyframe"]
    assert current["id"] != saved["lidar_keyframe"]["id"]
    project.mutate("POST", diff + "/apply", 409, json={"revision": 1})
    assert project.get(diff).json() == {**draft, "camera_projection": None}
    revised = replace(editor, project, diff, remove_timeline("lidar", id=current["id"]), revision=1)
    assert revised.json()["camera_projection"]["trajectory"]["after"]["lidar_timeline"] == {
        "lidar_keyframe": None,
    }
    project.mutate("POST", diff + "/apply", json={"revision": 2})
    assert project.get("/camera/lidar").json() == {"lidar_keyframe": None}
    persisted = project.get("/trajectory/compiled").json()
    assert persisted["camera_track"]["depth_of_field_keyframes"] == projected_dof
    assert persisted["motion_profile"] == compiled["after"]["motion_profile"]
    assert persisted["position_segments"] == compiled["after"]["position_segments"]


@pytest.mark.skipif(os.environ.get("CP_TEST_TRAJECTORY_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("mode", ["editor", "guest", "lidar-successor"])
def test_timeline_proposal_browser(editor, mode):
    guest = mode == "guest"
    lidar_successor = mode == "lidar-successor"
    project = editor.project("Synthetic camera timeline comparison")
    keep, remove = seed_tracks(project)
    lidar = project.mutate("PATCH", "/camera/lidar", json={"horizontal_resolution": 12}).json()

    def cube(position, color):
        return project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"primitive": json.dumps({"type": "cube", "color": color}), "position": position},
        ).json()["id"]

    independent = cube([-2.5, 1, 0], "#299c7c")
    cube([1.5, 1, -3], "#b16de0")
    cube([4, 1, 0], "#2777ab")
    title = "Review timeline edits"
    pin = project.mutate("POST", CREATE, 201, json=note(title, position=[0.2, 3.8, -1.9])).json()[
        "pin"
    ]["id"]
    diff = pin_thread(pin) + "/scene-diff"
    other = new_diff(project)
    other_draft = replace(
        editor,
        project,
        other,
        {
            "op": "update_model",
            "object_id": independent,
            "changes": {"position": [-2, 1, 0]},
        },
    ).json()
    before = project.get("/trajectory/compiled")
    route = project.get("/trajectory").content
    scene = project.get("/scene-objects").content
    lidar_id = lidar["lidar_keyframe"]["id"]
    saved_anchors = project.get("/anchors").json()
    anchor = {"label": "Timeline anchor", "surface_position": [-1, 1, 1], "lift": 1.5}
    ops = [*timeline_edits(remove), remove_timeline("lidar", id=lidar_id), create_anchor(anchor)]
    background = "#45267d" if lidar_successor else None
    if background:
        ops.append({"op": "set_viewport_background", "changes": {"dark": background}})
    draft = replace(editor, project, diff, *ops).json()
    capture = os.environ.get("CP_TIMELINE_CAPTURE_DIR") if mode == "editor" else None
    browser_token = editor.token
    concurrent_token = editor.login() if lidar_successor else ""
    shared_lanes = {
        "legacy-camera-progress": [],
        "speed": [key["id"] for key in before.json()["motion_profile"]["keyframes"]],
    }
    config = {
        "project": project.id,
        "backend": editor.url,
        "title": title,
        "pin": pin,
        "proposalId": draft["proposal_id"],
        "trajectoryCase": "timelines",
        "layout": "desktop",
        "guest": guest,
        "lidarSuccessor": lidar_successor,
        "background": background,
        "otherPin": other.split("/")[2],
        "applyPath": project.path + diff + "/apply",
        "etag": before.headers["etag"],
        "before": before.json(),
        "independent": independent,
        "independentX": -2,
        "capture": capture,
        "anchorLabel": anchor["label"],
        "lanes": {
            "before": {
                **shared_lanes,
                "camera-aim": [keep, remove],
                "depth-of-field": [
                    key["id"] for key in before.json()["camera_track"]["depth_of_field_keyframes"]
                ],
                "lidar": [lidar_id],
            },
            "after": {
                **shared_lanes,
                "camera-aim": [keep],
                "camera-orientation": [ops[0]["timeline"]["id"], ops[1]["keyframe"]["id"]],
            },
        },
    }
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=200,
        env={
            **os.environ,
            "CP_REVIEW_HTTP_TOKEN": browser_token,
            "CP_REVIEW_CONCURRENT_EDITOR_TOKEN": concurrent_token,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
        },
    )
    assert project.get(other).json() == other_draft
    assert project.get("/trajectory").content == route
    assert project.get("/scene-objects").content == scene
    saved_lidar = project.get("/camera/lidar")
    anchor_reply = project.get("/anchors")
    if guest or capture:
        assert saved_lidar.headers["ETag"] == before.headers["ETag"]
        assert saved_lidar.json() == lidar
        assert anchor_reply.headers["ETag"] == before.headers["ETag"]
        assert anchor_reply.json() == saved_anchors
        assert project.get(diff).json() == draft
        assert project.get("/trajectory/compiled").content == before.content
    else:
        receipt = project.get(diff).json()["receipt"]
        assert receipt["applied_scene_revision"] == before.json()["revision"] + 1
        reviewed = draft["camera_projection"]["trajectory"]["after"]
        saved = project.get("/trajectory/compiled")
        assert saved_lidar.headers["ETag"] == saved.headers["ETag"]
        assert anchor_reply.headers["ETag"] == saved.headers["ETag"]
        new_anchors = [item for item in anchor_reply.json() if item not in saved_anchors]
        assert len(new_anchors) == 1
        assert len(anchor_reply.json()) == len(saved_anchors) + 1
        assert {key: new_anchors[0][key] for key in anchor} == anchor
        assert reviewed["lidar_timeline"] == {"lidar_keyframe": None}
        revision = receipt["applied_scene_revision"]
        if lidar_successor:
            revision += 1
            assert saved_lidar.json()["lidar_keyframe"] == {
                **lidar["lidar_keyframe"],
                "id": saved_lidar.json()["lidar_keyframe"]["id"],
                "vertical_fov_deg": 42,
                "horizontal_resolution": 24,
                "vertical_resolution": 8,
            }
            assert saved_lidar.json()["lidar_keyframe"]["id"] != lidar_id
            assert project.get("/scene-objects").headers["ETag"] == f'"{revision}"'
            metadata = project.get()
            assert metadata.headers["ETag"] == saved_lidar.headers["ETag"]
            assert metadata.json()["viewport_appearance"]["background"] == {
                "light": None,
                "dark": background,
            }
        else:
            assert saved_lidar.json() == {"lidar_keyframe": None}
        assert saved.json() == {
            **{key: value for key, value in reviewed.items() if key != "lidar_timeline"},
            "revision": revision,
        }
