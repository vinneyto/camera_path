"""Mounted comment review against the disposable FastAPI/SQLite integration fixture."""

import json
import os
import subprocess
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
import test_comment_annotations
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread
from test_library import gaussian_ply, upload
from test_library_bounds import glb_triangle
from test_scene_skybox import _png

capture = test_comment_annotations.capture


@pytest.mark.skipif(os.environ.get("CP_TEST_REVIEW_HTTP") != "1", reason="requires Chromium")
@pytest.mark.parametrize(
    ("layout", "side"),
    [
        ("desktop", None),
        ("mobile", None),
        ("desktop", "before"),
        ("desktop", "after"),
        ("mobile", "before"),
        ("mobile", "after"),
        ("desktop", "handoff"),
        ("desktop", "handoff-lost"),
        ("desktop", "handoff-rejected"),
        ("desktop", "handoff-switch"),
        ("desktop", "handoff-project"),
        ("desktop", "handoff-asset-recovery"),
        ("desktop", "handoff-asset-exhaustion"),
        ("desktop", "handoff-panorama-recovery"),
        ("desktop", "handoff-panorama-exhaustion"),
        ("desktop", "handoff-panorama-prefailed"),
        ("desktop", "handoff-panorama-null-lease"),
        ("desktop", "handoff-crossed-panorama-lease"),
        ("desktop", "handoff-gaussian-lease"),
    ],
    ids=[
        "desktop",
        "mobile",
        "desktop-before",
        "desktop-after",
        "mobile-before",
        "mobile-after",
        "desktop-handoff",
        "desktop-handoff-lost",
        "desktop-handoff-rejected",
        "desktop-handoff-switch",
        "desktop-handoff-project",
        "desktop-handoff-asset-recovery",
        "desktop-handoff-asset-exhaustion",
        "desktop-handoff-panorama-recovery",
        "desktop-handoff-panorama-exhaustion",
        "desktop-handoff-panorama-prefailed",
        "desktop-handoff-panorama-null-lease",
        "desktop-handoff-crossed-panorama-lease",
        "desktop-handoff-gaussian-lease",
    ],
)
def test_scene_review_browser_http(editor, layout, side, capture):
    p = editor.project(f"Review {layout}")
    handoff = bool(side and side.startswith("handoff"))
    next_project = editor.project("Independent project") if side == "handoff-project" else None
    next_model = (
        next_project.mutate("POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'})
        if next_project
        else None
    )
    anchors = [p.anchor(str(i), position=[i * 2, 0, 0])["id"] for i in range(3)]
    p.mutate("POST", "/segments/spline", 201, json={"anchor_ids": anchors, "tension": 0})
    removed = p.mutate("POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}).json()
    p.mutate("PATCH", f"/scene-objects/{removed['id']}", 200, json={"visible": False})
    model = p.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube","color":"#ce4841"}'}
    ).json()
    raw_annotation, annotation = capture
    original = p.mutate(
        "POST",
        CREATE,
        201,
        json=note("Review this cube", position=[0, 0.6, 0], annotation=annotation),
    ).json()
    pin = original["pin"]
    other = p.mutate("POST", CREATE, 201, json=note("Unrelated pin", position=[-0.8, 0, 0])).json()[
        "pin"
    ]
    path = pin_thread(pin["id"])
    other_path = pin_thread(other["id"])
    skybox = upload(editor, _png(), fmt="png")
    mesh = upload(editor, glb_triangle(), fmt="glb")
    original_mesh = upload(editor, glb_triangle(), fmt="glb")
    assert mesh["id"] != original_mesh["id"]
    mesh_id = p.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "library_asset_id": original_mesh["id"],
            "library_asset_file_id": original_mesh["primary_file_id"],
            "position": [-2, 0, 0],
            "scale": [0.2, 0.2, 0.2],
        },
    ).json()["id"]
    untouched = p.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"primitive": '{"type":"cube","color":"#55aa66"}', "position": [3, 0, 0]},
    ).json()["id"]
    gaussian_fixture = {}
    if side == "handoff-gaussian-lease":
        gaussian = upload(editor, gaussian_ply((-0.15, 0, 0), (0.15, 0, 0), (0, 0.15, 0)))
        replacement = upload(editor, gaussian_ply((-0.2, 0, 0), (0.2, 0, 0), (0, 0.2, 0)))
        placement = p.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"library_asset_id": gaussian["id"], "position": [0, -0.3, 0]},
        ).json()
        gaussian_fixture = {
            "gaussianId": placement["id"],
            "gaussianPath": urlsplit(placement["download_url"]).path,
            "replacementId": replacement["id"],
            "replacementPath": urlsplit(replacement["download_url"]).path,
        }
    skybox_id = str(uuid4())
    unchanged_panorama = side in (
        "handoff-crossed-panorama-lease",
        "handoff-panorama-prefailed",
        "handoff-panorama-null-lease",
    )
    panorama_recovery = side in ("handoff-panorama-recovery", "handoff-panorama-exhaustion")
    if handoff:
        # Mesh-only handoffs share a saved panorama. The panorama fault lanes
        # replace a different saved file on the same placement.
        saved_skybox = (
            upload(editor, _png(rgb=b"\x5c\x34\x67"), fmt="png") if panorama_recovery else skybox
        )
        skybox_id = p.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"skybox": True, "library_asset_id": saved_skybox["id"]},
        ).json()["id"]
    other_model = str(uuid4())
    prefix_model = str(uuid4())
    plan = [
        {"op": "delete_model", "object_id": removed["id"]},
        {
            "op": "update_model",
            "object_id": model["id"],
            "changes": {"position": [1.4, 0, 0], "quaternion": [0, 0, 1, 2]},
        },
        {
            "op": "create_light",
            "object_id": str(uuid4()),
            "data": {
                "name": "Review sun",
                "light": {
                    "type": "directional",
                    "direction": [-1, -2, -1],
                    "color": "#ffffff",
                    "intensity": 3,
                    "cast_shadow": True,
                },
            },
        },
        {
            "op": "set_skybox",
            "object_id": skybox_id,
            "asset": {"asset_id": skybox["id"], "file_id": skybox["primary_file_id"]},
        },
        {
            "op": "update_model",
            "object_id": mesh_id,
            "changes": {
                "asset": {"asset_id": mesh["id"], "file_id": mesh["primary_file_id"]},
            },
        },
    ]
    diff_path = path + "/scene-diff"
    if handoff and not panorama_recovery:
        del plan[3]  # The Apply does not touch the saved panorama.
    draft = editor.request(
        "PUT", p.path + diff_path, json={"revision": 0, "operations": plan}
    ).json()
    other_draft = editor.request(
        "PUT",
        p.path + other_path + "/scene-diff",
        json={
            "revision": 0,
            "operations": [
                {
                    "op": "create_model",
                    "object_id": other_model,
                    "data": {
                        "name": "Other cube",
                        "primitive": {"type": "cube"},
                        "position": [-1, 0, 0],
                    },
                },
            ],
        },
    ).json()
    conflict_path = None
    conflict_fixture = {}
    prefix = {
        "op": "create_model",
        "object_id": prefix_model,
        "data": {
            "name": "Conflict prefix",
            "primitive": {"type": "cube"},
            "position": [0, -0.5, 0],
        },
    }
    if side is None:
        conflicted = p.mutate(
            "POST", CREATE, 201, json=note("Conflicted pin", position=[0.8, 0, 0])
        ).json()["pin"]
        conflict_path = pin_thread(conflicted["id"]) + "/scene-diff"
        bad_skybox = upload(editor, _png(width=16, height=16), fmt="png")
        conflict_draft = editor.request(
            "PUT",
            p.path + conflict_path,
            json={
                "revision": 0,
                "operations": [
                    prefix,
                    {
                        "op": "set_skybox",
                        "object_id": str(uuid4()),
                        "asset": {
                            "asset_id": bad_skybox["id"],
                            "file_id": bad_skybox["primary_file_id"],
                        },
                    },
                ],
            },
        ).json()
        conflict_fixture = {
            "conflictPin": conflicted["id"],
            "conflictModel": prefix_model,
            "conflictDraft": conflict_draft["revision"],
            "prefix": prefix,
        }
    initial = p.get("/scene-objects")
    tag = initial.headers["etag"]
    exact_thread = p.get(path).json()
    if side is not None:
        # A current pair is not authority: the server must deny the exact
        # POST without an editor session, before the mounted editor attempts it.
        editor.request(
            "POST",
            p.path + diff_path + "/apply",
            401,
            auth=False,
            headers={"If-Match": tag},
            json={"revision": draft["revision"]},
        )
        denied_scene = p.get("/scene-objects")
        assert denied_scene.headers["etag"] == tag
        assert denied_scene.json() == initial.json()
        assert p.get(diff_path).json() == draft
        assert p.get(other_path + "/scene-diff").json() == other_draft
    initial_token = editor.token
    restore_editor = (side is None and layout == "mobile") or side == "handoff-switch"
    restored_token = editor.login() if restore_editor else ""
    if restored_token and restored_token == initial_token:
        raise AssertionError("Expected a separate sign-in")
    env = {
        **os.environ,
        "CP_REVIEW_HTTP_TOKEN": initial_token,
        "CP_REVIEW_HTTP_RESTORED_TOKEN": restored_token,
        "CP_REVIEW_HTTP_CONFIG": json.dumps(
            {
                "backend": editor.url,
                "project": p.id,
                "nextProject": next_project.id if next_project else None,
                "nextModel": next_model.json()["id"] if next_model is not None else None,
                "pin": pin["id"],
                "otherPin": other["id"],
                "otherModel": other_model,
                **conflict_fixture,
                **gaussian_fixture,
                "model": model["id"],
                "asset": skybox["id"],
                "panoramaPath": urlsplit(skybox["files"][0]["download_url"]).path,
                "meshAsset": mesh["id"],
                "meshPath": urlsplit(mesh["files"][0]["download_url"]).path,
                "originalMeshPath": urlsplit(original_mesh["files"][0]["download_url"]).path,
                "meshId": mesh_id,
                "removed": removed["id"],
                "untouched": untouched,
                "etag": tag,
                "revision": draft["revision"],
                "proposalId": draft["proposal_id"],
                "layout": layout,
                "side": side,
            }
        ),
    }
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        env=env,
        check=True,
        timeout=300
        if gaussian_fixture and os.environ.get("CP_REVIEW_RENDERER") == "webgpu"
        else 160,
    )
    final = p.get("/scene-objects")
    if next_project and next_model is not None:
        alternate = next_project.get("/scene-objects")
        assert alternate.headers["etag"] == next_model.headers["etag"]
        assert alternate.json() == [next_model.json()]
    capture_pending = os.environ.get("CP_REVIEW_CAPTURE_PENDING") == "1"
    if side == "handoff-rejected" or (
        os.environ.get("CP_REVIEW_CAPTURE_DIR") and not capture_pending and not handoff
    ):
        assert final.headers["etag"] == tag
        assert final.json() == initial.json()
        assert p.get(diff_path).json() == draft
        assert p.get(other_path + "/scene-diff").json() == other_draft
        assert {item["id"] for item in p.get("/comment-pins").json()} == {pin["id"], other["id"]}
        assert p.get(path).json() == exact_thread
        return
    objects = {obj["id"]: obj for obj in final.json()}
    assert objects[model["id"]]["position"] == [1.4, 0, 0]
    assert objects[model["id"]]["quaternion"] == pytest.approx([0, 0, 1 / 5**0.5, 2 / 5**0.5])
    assert objects[plan[2]["object_id"]]["light"]["cast_shadow"]
    assert objects[skybox_id]["library_asset_file_id"] == skybox["primary_file_id"]
    if unchanged_panorama:
        saved = next(obj for obj in initial.json() if obj["id"] == skybox_id)
        assert objects[skybox_id] == {**saved, "sort_order": saved["sort_order"] - 1}
    assert objects[mesh_id]["library_asset_file_id"] == mesh["primary_file_id"]
    assert objects[untouched]["position"] == [3, 0, 0]
    assert removed["id"] not in objects
    exact = p.get(diff_path).json()
    assert exact["state"] == "applied" and exact["operations"] == []
    receipt = exact["receipt"]
    assert receipt["revision"] == draft["revision"]
    if side is not None:
        assert receipt["reviewed_scene_revision"] == int(tag.strip('"')) + int(
            not capture_pending and not handoff
        )
        assert receipt["applied_scene_revision"] == receipt["reviewed_scene_revision"] + 1
        expected = {model["id"], mesh_id, untouched, plan[2]["object_id"], skybox_id}
        if gaussian_fixture:
            assert gaussian_fixture["gaussianId"] not in objects
            replaced = [
                o
                for o in objects.values()
                if o["library_asset_id"] == gaussian_fixture["replacementId"]
            ]
            assert len(replaced) == 1
            expected.add(replaced[0]["id"])
        assert set(objects) == expected
    after_apply = 2 if gaussian_fixture else int(side is None)
    assert final.headers["etag"] == f'"{receipt["applied_scene_revision"] + after_apply}"'
    assert [item["id"] for item in p.get("/comment-pins").json()] == [other["id"]]
    assert p.get(path).json() == exact_thread
    assert p.get(other_path + "/scene-diff").json() == other_draft
    if conflict_path is not None:
        editor.request("GET", p.path + conflict_path, 404)
    assert {obj["id"] for obj in final.json()}.isdisjoint({other_model, prefix_model})
    image = original["message"]["annotation"]["image_url"]
    assert editor.request("GET", image).content == raw_annotation
    editor.request("GET", image, 401, auth=False)
