"""Opt-in WebGL feature-owner check against disposable Camera Path HTTP/SQLite."""

import os
import subprocess

import pytest
from conftest import ROOT
from test_library import upload
from test_library_bounds import glb_triangle


@pytest.mark.skipif(
    os.environ.get("CP_TEST_EDITOR_SCENE_EDITS") != "1", reason="requires Chromium and esbuild"
)
def test_editor_scene_edits(editor):
    project = editor.project("Scene edit fixture")
    other = editor.project("Must stay unchanged")
    landmark = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube","color":"#ff0000"}'}
    ).json()
    asset = upload(editor, glb_triangle(), "glb")
    before = project.get().json()["revision"]
    other_before = other.get().json()["revision"]
    bundle = editor.directory / "scene-edits-viewport.js"
    env = {
        **editor.env,
        "NODE_OPTIONS": "--max-old-space-size=1500",
        "GOMAXPROCS": "2",
        "CP_EDITOR_BACKEND": editor.url,
        "CP_EDITOR_TOKEN": editor.token,
        "CP_EDITOR_PROJECT": project.id,
        "CP_EDITOR_OTHER": other.id,
        "CP_EDITOR_LANDMARK": landmark["id"],
        "CP_EDITOR_ASSET": asset["id"],
        "CP_EDITOR_BUNDLE": str(bundle),
        "CP_EDITOR_CHROMIUM_PATH": os.environ.get("CP_EDITOR_CHROMIUM_PATH", ""),
    }
    frontend = ROOT / "frontend"
    subprocess.run(
        [
            "node", "node_modules/esbuild/bin/esbuild", "scripts/editor-scene-edits-viewport.tsx",
            "--bundle", "--format=iife", "--jsx=automatic", '--define:process.env.NODE_ENV="production"',
            "--loader:.glsl=text", "--loader:.wgsl=text", f"--outfile={bundle}",
        ],
        cwd=frontend, env=env, check=True, timeout=60,
    )
    subprocess.run(
        ["node", "scripts/editor-scene-edits-browser.mjs"],
        cwd=frontend, env=env, check=True, timeout=110,
    )
    assert project.get().json()["revision"] == before + 3  # Two browser writes, one conflict setup write.
    objects = project.get("/scene-objects").json()
    assert len(objects) == 2
    changed, = [item for item in objects if item["id"] == landmark["id"]]
    placed, = [item for item in objects if item["library_asset_id"] == asset["id"]]
    assert changed["name"] == "External edit"
    assert changed["position"] == [-1, 0.25, 0]
    assert changed["scale"] == [1.5, 2, 0.5]
    assert changed["quaternion"] == pytest.approx([0, 0, 2 ** -0.5, 2 ** -0.5])
    assert placed["project_id"] == changed["project_id"] == project.id
    assert placed["library_asset_file_id"] == asset["primary_file_id"]
    assert placed["position"] == [2, 0, 0]
    assert other.get().json()["revision"] == other_before
    assert other.get("/scene-objects").json() == []
