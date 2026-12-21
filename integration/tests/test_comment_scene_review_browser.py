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
from test_library import upload
from test_library_bounds import glb_triangle
from test_scene_skybox import _png

capture = test_comment_annotations.capture


@pytest.mark.skipif(os.environ.get("CP_TEST_REVIEW_HTTP") != "1", reason="requires Chromium")
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_scene_review_browser_http(editor, layout, capture):
    p = editor.project(f"Review {layout}")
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
    bad_skybox = upload(editor, _png(width=16, height=16), fmt="png")
    mesh = upload(editor, glb_triangle(), fmt="glb")
    skybox_id = str(uuid4())
    mesh_id = str(uuid4())
    plan = [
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
            "op": "create_model",
            "object_id": mesh_id,
            "data": {
                "name": "Review mesh",
                "asset": {"asset_id": mesh["id"], "file_id": mesh["primary_file_id"]},
                "position": [-2, 0, 0],
                "scale": [0.2, 0.2, 0.2],
            },
        },
    ]
    diff_path = path + "/scene-diff"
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
                    "op": "set_skybox",
                    "object_id": str(uuid4()),
                    "asset": {
                        "asset_id": bad_skybox["id"],
                        "file_id": bad_skybox["primary_file_id"],
                    },
                }
            ],
        },
    ).json()
    tag = p.get("/scene-objects").headers["etag"]
    exact_thread = p.get(path).json()
    initial_token = editor.token
    restored_token = editor.login() if layout == "mobile" else ""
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
                "pin": pin["id"],
                "otherPin": other["id"],
                "model": model["id"],
                "asset": skybox["id"],
                "meshPath": urlsplit(mesh["files"][0]["download_url"]).path,
                "etag": tag,
                "revision": draft["revision"],
                "layout": layout,
            }
        ),
    }
    subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        env=env,
        check=True,
        timeout=160,
    )
    final = p.get("/scene-objects")
    assert final.json()[0]["position"] == [1.4, 0, 0]
    assert final.json()[0]["quaternion"] == pytest.approx([0, 0, 1 / 5**0.5, 2 / 5**0.5])
    assert final.json()[1]["light"]["cast_shadow"]
    assert final.json()[2]["id"] == skybox_id
    assert final.json()[2]["library_asset_file_id"] == skybox["primary_file_id"]
    assert final.json()[3]["id"] == mesh_id
    assert final.json()[3]["library_asset_file_id"] == mesh["primary_file_id"]
    exact = p.get(diff_path).json()
    assert exact["state"] == "applied" and exact["operations"] == []
    receipt = exact["receipt"]
    assert receipt["revision"] == draft["revision"]
    assert final.headers["etag"] == f'"{receipt["applied_scene_revision"]}"'
    assert [item["id"] for item in p.get("/comment-pins").json()] == [other["id"]]
    assert p.get(path).json() == exact_thread
    assert p.get(other_path + "/scene-diff").json() == other_draft
    image = original["message"]["annotation"]["image_url"]
    assert editor.request("GET", image).content == raw_annotation
    editor.request("GET", image, 401, auth=False)
