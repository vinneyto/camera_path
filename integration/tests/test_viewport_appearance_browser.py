"""Opt-in native viewport pixels from the mounted editor and disposable HTTP/SQLite."""

import json
import os
import subprocess
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, note, pin_thread
from test_library import upload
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
        editor.request("PUT", project.path + suffix, json={"revision": 0, "operations": operations})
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
