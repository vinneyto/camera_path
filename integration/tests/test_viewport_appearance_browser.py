"""Opt-in native viewport pixels from the mounted editor and disposable HTTP/SQLite."""

import json
import os
import subprocess
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread
from test_library import upload
from test_library_bounds import glb_triangle
from test_scene_skybox import _png
from test_viewport_appearance import (
    BACKGROUND,
    DEFAULT,
    KEY,
    SET_BACKGROUND,
    SET_VIGNETTE,
    VIGNETTE,
)


@pytest.mark.skipif(
    os.environ.get("CP_TEST_VIEWPORT_APPEARANCE") != "1", reason="requires Chromium"
)
def test_viewport_appearance_mounted_renderers(editor):
    cases = []
    for name in ("background", "vignette", "both", "skybox"):
        project = editor.project(f"Synthetic appearance {name}")
        model = project.mutate(
            "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube","color":"#ce4841"}'}
        ).json()
        skybox = name == "skybox"
        panorama_path = None
        if skybox:
            asset = upload(editor, _png(rgb=b"\x3c\x66\x78"), fmt="png")
            panorama = project.mutate(
                "POST",
                "/scene-objects",
                201,
                json={"skybox": True, "library_asset_id": asset["id"]},
            ).json()
            panorama_path = urlsplit(panorama["download_url"]).path
        title = f"Appearance {name}"
        pin = project.mutate("POST", CREATE, 201, json=note(title, position=[0, 0.6, 0])).json()[
            "pin"
        ]
        suffix = pin_thread(pin["id"]) + "/scene-diff"
        background = name != "vignette"
        vignette = name in {"vignette", "both"}
        operations = ([SET_BACKGROUND] if background else []) + ([SET_VIGNETTE] if vignette else [])
        draft = editor.request(
            "PUT", project.path + suffix, json={"revision": 0, "operations": operations}
        ).json()
        cases.append(
            (
                project,
                suffix,
                project.get("/scene-objects").json(),
                {
                    "name": name,
                    "project": project.id,
                    "model": model["id"],
                    "pin": pin["id"],
                    "proposalId": draft["proposal_id"],
                    "proposalRevision": draft["revision"],
                    "title": title,
                    "background": background,
                    "vignette": vignette,
                    "skybox": skybox,
                    "panoramaPath": panorama_path,
                    "saved": DEFAULT,
                    "etag": project.get().headers["etag"],
                },
            )
        )
    config = {
        "backend": editor.url,
        "appearanceCases": [item for _, _, _, item in cases],
        "capture": os.environ.get("CP461_CAPTURE_DIR"),
    }
    result = subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        env={
            **os.environ,
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
            "CP_REVIEW_HTTP_TOKEN": editor.token,
        },
        check=False,
        capture_output=True,
        text=True,
        timeout=330,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    print(result.stdout.strip())
    for project, suffix, scene, item in cases:
        response = editor.request("GET", project.path, auth=False)
        assert response.json()[KEY] == {
            "background": BACKGROUND if item["background"] else DEFAULT["background"],
            "vignette": VIGNETTE if item["vignette"] else DEFAULT["vignette"],
        }
        assert [{**obj, "download_url": None} for obj in project.get("/scene-objects").json()] == [
            {**obj, "download_url": None} for obj in scene
        ]
        exact = project.get(suffix).json()
        assert exact["state"] == "applied" and not exact["operations"]
        assert exact["receipt"]["applied_scene_revision"] == response.json()["revision"]


@pytest.mark.skipif(
    os.environ.get("CP_TEST_VIEWPORT_APPEARANCE") != "1", reason="requires Chromium"
)
def test_viewport_appearance_conflict_and_lease_mounted_webgl(editor):
    project = editor.project("Synthetic appearance conflict and renewal")
    saved = {**DEFAULT, "background": BACKGROUND}
    project.mutate("PATCH", "", 200, json={KEY: {"background": BACKGROUND}})
    asset = upload(editor, glb_triangle(), fmt="glb")
    model = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"library_asset_id": asset["id"], "library_asset_file_id": asset["primary_file_id"]},
    ).json()
    pins = []
    for i, x in enumerate((-0.65, 0.65), start=1):
        title = f"Appearance conflict thread {i}"
        pin = project.mutate("POST", CREATE, 201, json=note(title, position=[x, 0.6, 0])).json()
        pin_id = pin["pin"]["id"]
        seeded = editor.request(
            "PUT",
            project.path + pin_thread(pin_id) + "/scene-diff",
            json={"revision": 0, "operations": [SET_BACKGROUND]},
        ).json()
        pins.append((seeded["proposal_id"], pin_id, title, seeded["revision"]))
    # Composed precedence belongs to the standalone proposal, not to whichever
    # peer happens to be the discovery representative.
    (first_id, first, title, first_rev), (second_id, second, blocked_title, second_rev) = sorted(
        pins
    )
    allowed_path = pin_thread(first) + "/scene-diff"
    blocked_path = pin_thread(second) + "/scene-diff"
    blocked_ops = [
        {"op": "update_model", "object_id": model["id"], "changes": {"name": "Do not save"}},
        {"op": "set_viewport_background", "changes": {"light": "#0000ff"}},
    ]
    drafts = {}
    for suffix, identity, revision, operations in (
        (
            allowed_path,
            first_id,
            first_rev,
            [{"op": "set_viewport_background", "changes": {"light": "#ff0000"}}],
        ),
        (blocked_path, second_id, second_rev, blocked_ops),
    ):
        response = editor.request(
            "PUT", project.path + suffix, json={"revision": revision, "operations": operations}
        )
        assert response.status_code == 200, response.text
        drafts[suffix] = response.json()
        assert drafts[suffix]["proposal_id"] == identity

    etag = project.get().headers["etag"]
    config = {
        "backend": editor.url,
        "appearanceConflict": {
            "name": "appearance-conflict-lease",
            "project": project.id,
            "model": model["id"],
            "meshPath": urlsplit(model["download_url"]).path,
            # Centroid of glb_triangle() after its baked node transforms.
            "meshPoint": [13 / 3, 5, 5],
            "file": asset["primary_file_id"],
            "pin": first,
            "proposalId": drafts[allowed_path]["proposal_id"],
            "proposalRevision": drafts[allowed_path]["revision"],
            "title": title,
            "blockedTitle": blocked_title,
            "background": True,
            "vignette": False,
            "saved": saved,
            "etag": etag,
        },
        "capture": os.environ.get("CP461_CONFLICT_CAPTURE_DIR"),
    }
    result = subprocess.run(
        ["node", "scripts/scene-review-http-browser.mjs"],
        cwd=ROOT / "frontend",
        env={
            **os.environ,
            "CP_REVIEW_RENDERER": "webgl",
            "CP_REVIEW_HTTP_CONFIG": json.dumps(config),
            "CP_REVIEW_HTTP_TOKEN": editor.token,
        },
        check=False,
        capture_output=True,
        text=True,
        timeout=230,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    print(result.stdout.strip())
    metadata = editor.request("GET", project.path, auth=False).json()
    assert metadata[KEY] == {**saved, "background": {**BACKGROUND, "light": "#ff0000"}}
    assert metadata["revision"] == int(etag.strip('"')) + 1
    exact = project.get(allowed_path).json()
    assert exact["state"] == "applied" and not exact["operations"]
    assert exact["receipt"]["applied_scene_revision"] == metadata["revision"]
    blocked = project.get(blocked_path).json()
    assert blocked == drafts[blocked_path]
    assert [{**obj, "download_url": None} for obj in project.get("/scene-objects").json()] == [
        {**model, "download_url": None}
    ]
