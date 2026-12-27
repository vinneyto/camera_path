"""Trusted mouse/touch placement on the composed preview against disposable HTTP/SQLite."""

import json
import os
import sqlite3
import struct
import subprocess
from contextlib import closing
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_threads import CREATE, comment_counts, note, pin_thread
from test_library import upload


def triangle(width, color):
    vertices = struct.pack("<9f", -width, -0.6, 0, width, -0.6, 0, 0, 0.8, 0)
    document = {
        "asset": {"version": "2.0"},
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "extras": {"sceneObjectID": "asset-supplied"}}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": color, "metallicFactor": 0}}],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 3,
                "type": "VEC3",
                "min": [-width, -0.6, 0],
                "max": [width, 0.8, 0],
            }
        ],
        "buffers": [{"byteLength": len(vertices)}],
        "bufferViews": [{"buffer": 0, "byteLength": len(vertices)}],
    }
    metadata = json.dumps(document).encode()
    metadata += b" " * (-len(metadata) % 4)
    return (
        struct.pack(
            "<4sIII4s", b"glTF", 2, 28 + len(metadata) + len(vertices), len(metadata), b"JSON"
        )
        + metadata
        + struct.pack("<I4s", len(vertices), b"BIN\0")
        + vertices
    )


@pytest.mark.skipif(os.environ.get("CP_TEST_PLACEMENT_PREVIEW") != "1", reason="requires Chromium")
@pytest.mark.parametrize("layout", ["desktop", "mobile"])
def test_comment_placement_keeps_pending_preview(editor, layout):
    project = editor.project(f"Pending preview — {layout}")

    def model(position, color="#7b8799", **fields):
        return project.mutate(
            "POST",
            "/scene-objects",
            201,
            json={
                "position": position,
                "primitive": json.dumps({"type": "cube", "color": color}),
                **fields,
            },
        ).json()

    removed = model([0, -15, 0])
    project.mutate("PATCH", f"/scene-objects/{removed['id']}", 200, json={"visible": False})
    behind = model([-2.7, 0, 0], scale=[1.55, 1.55, 1.0])
    saved = model([0, 1.8, 0], "#4ecd85", scale=[1.5, 1.4, 1.0])
    parent = model([0.1, -3.4, 2], scale=[0.6, 0.6, 0.6])
    child = model([0, 0, 0], "#4aa3ff", parent_id=parent["id"], scale=[2, 2, 2])
    original = upload(editor, triangle(0.35, [0.5, 0.5, 0.5, 1]), "glb")
    replacement = upload(editor, triangle(0.9, [0.56, 0.17, 0.73, 1]), "glb")
    swapped = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "position": [2.4, 0, 2],
            "library_asset_id": original["id"],
            "library_asset_file_id": original["primary_file_id"],
        },
    ).json()
    pin = project.mutate(
        "POST", CREATE, 201, json=note("Synthetic preview source", position=[4.2, -2, 0])
    ).json()["pin"]
    added = str(uuid4())
    diff_path = pin_thread(pin["id"]) + "/scene-diff"
    draft = editor.request(
        "PUT",
        project.path + diff_path,
        json={
            "revision": 0,
            "operations": [
                {"op": "delete_model", "object_id": removed["id"]},
                {
                    "op": "create_model",
                    "object_id": added,
                    "data": {
                        "name": "Unapplied addition",
                        "position": [-2.4, 0.25, 2],
                        "primitive": {"type": "cube", "color": "#f59e37"},
                    },
                },
                {
                    "op": "update_model",
                    "object_id": parent["id"],
                    "changes": {"position": [0.1, 0, 2]},
                },
                {
                    "op": "update_model",
                    "object_id": swapped["id"],
                    "changes": {
                        "asset": {
                            "asset_id": replacement["id"],
                            "file_id": replacement["primary_file_id"],
                        }
                    },
                },
            ],
        },
    ).json()
    canonical = project.get("/scene-objects")
    counts = comment_counts(editor)

    def unchanged_rows():
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection:
            return (
                connection.execute(
                    "SELECT * FROM scene_objects WHERE project_id=? ORDER BY id", (project.id,)
                ).fetchall(),
                connection.execute(
                    "SELECT * FROM scene_proposals WHERE project_id=? AND id=?",
                    (project.id, draft["proposal_id"]),
                ).fetchall(),
            )

    rows = unchanged_rows()
    assert rows[0] and len(rows[1]) == 1
    capture = os.environ.get("CP_PLACEMENT_CAPTURE")
    text = f"Synthetic note on the saved target ({layout})"
    config = {
        "backend": editor.url,
        "project": project.id,
        "layout": layout,
        "capture": capture,
        "id": saved["id"],
        "sort": saved["sort_order"],
        "text": text,
        "targets": [
            {"point": [-2.4, 0.25, 2], "id": added, "behind": behind["id"]},
            {"point": [0.1, 0, 2], "id": child["id"]},
            {"point": [2.82, -0.26, 2], "id": swapped["id"]},
        ],
    }
    subprocess.run(
        ["node", "scripts/comment-placement-preview-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=100,
        env={
            **os.environ,
            "CP_PLACEMENT_TOKEN": editor.token,
            "CP_PLACEMENT_CONFIG": json.dumps(config),
        },
    )
    after = project.get("/scene-objects")
    assert after.json() == canonical.json()
    assert project.get(diff_path).json() == draft
    assert unchanged_rows() == rows
    assert comment_counts(editor) == tuple(n + (not capture) for n in counts)
    expected_revision = int(canonical.headers["etag"].strip('"')) + (not capture)
    assert after.headers["etag"] == f'"{expected_revision}"'
    pins = project.get("/comment-pins").json()
    assert {item["id"] for item in pins if item["text"] != text} == {pin["id"]}
    matches = [item for item in pins if item["text"] == text]
    if capture:
        assert matches == []
    else:
        assert [item["scene_object_id"] for item in matches] == [saved["id"]]
        thread = project.get(pin_thread(matches[0]["id"])).json()
        assert thread["pin"]["scene_object_id"] == saved["id"]
        assert [message["text"] for message in thread["messages"]] == [text]
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection:
            assert connection.execute(
                "SELECT scene_object_id FROM comment_pins WHERE id=?", (matches[0]["id"],)
            ).fetchall() == [(saved["id"],)]
