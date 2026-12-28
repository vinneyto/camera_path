"""Trusted mouse/touch placement on the composed preview against disposable HTTP/SQLite."""

import json
import os
import sqlite3
import struct
import subprocess
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import pytest
from conftest import ROOT
from test_after_preview_comments import preview_note
from test_comment_threads import CREATE, comment_counts, pin_thread
from test_library import upload
from test_shared_scene_proposals import PENDING, diff, pin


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

    behind = model([-2.7, 0, 0], scale=[1.55, 1.55, 1.0])
    parent = model([0.1, -3.4, 2], scale=[0.6, 0.6, 0.6])
    child = model([0, 0, 0], "#4aa3ff", parent_id=parent["id"], scale=[2, 2, 2])
    independent = model([0, -6, 1], "#ff697d")
    # A's deletion reindexes the ordinary green control, but must not claim
    # B or C's saved sort slots. The proposal IDs (and fold order) are random.
    removed = model([0, -15, 0])
    project.mutate("PATCH", f"/scene-objects/{removed['id']}", 200, json={"visible": False})
    saved = model([0, 1.8, 0], "#4ecd85", scale=[1.5, 1.4, 1.0])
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
    source = pin(project, "Original comment on the saved model", [2.4, 0.42, 2], swapped["id"])
    other_sources = [
        pin(project, "Other proposal source A", [-3.1, 0.95, 2], behind["id"]),
        pin(project, "Other proposal source B", [-3.1, -0.75, 2], child["id"]),
    ]
    independent_source = pin(
        project, "Independent proposal source", [0, -1.6, 1], independent["id"]
    )
    added = str(uuid4())

    def proposal(pins, operations):
        return project.mutate(
            "POST",
            PENDING,
            201,
            json={"pin_ids": [p["id"] for p in pins], "operations": operations},
        ).json()

    draft = proposal(
        [source],
        [
            {"op": "delete_model", "object_id": removed["id"]},
            {
                "op": "update_model",
                "object_id": swapped["id"],
                "changes": {
                    "asset": {
                        "asset_id": replacement["id"],
                        "file_id": replacement["primary_file_id"],
                    },
                },
            },
        ],
    )
    neighbor = proposal(
        other_sources,
        [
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
        ],
    )
    independent_draft = proposal(
        [independent_source],
        [
            {
                "op": "update_model",
                "object_id": independent["id"],
                "changes": {"position": [-0.9, -1.35, 1]},
            }
        ],
    )
    capture = os.environ.get("CP_PLACEMENT_CAPTURE")
    targets = [
        {
            "point": [-2.4, 0.25, 2.5],
            "id": added,
            "behind": behind["id"],
            "proposal": neighbor["proposal_id"],
            "original": None,
            "text": "On the added orange cube",
        },
        {
            "point": [0.1, 0, 2.6],
            "id": child["id"],
            "proposal": neighbor["proposal_id"],
            "original": None,
            "text": "On the moved blue cube",
        },
        {
            "point": [2.83, -0.26, 2],
            "id": swapped["id"],
            "proposal": draft["proposal_id"],
            "original": swapped["id"],
            "text": "Right tip of the replacement",
        },
        {
            "point": [1.97, -0.26, 2],
            "id": swapped["id"],
            "proposal": draft["proposal_id"],
            "original": swapped["id"],
            "text": "Left tip of the replacement",
        },
    ]
    # A separate read-only capture has persisted peers before opening Chromium.
    if capture:
        for target in targets:
            project.mutate(
                "POST",
                CREATE,
                201,
                json=preview_note(
                    target["text"],
                    target["point"],
                    draft if target["proposal"] == draft["proposal_id"] else neighbor,
                ),
            )
    canonical = project.get("/scene-objects")
    counts = comment_counts(editor)

    def unchanged_rows():
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection:
            return (
                connection.execute(
                    "SELECT * FROM scene_objects WHERE project_id=? ORDER BY id", (project.id,)
                ).fetchall(),
                connection.execute(
                    "SELECT * FROM scene_proposals WHERE project_id=? ORDER BY id",
                    (project.id,),
                ).fetchall(),
            )

    rows = unchanged_rows()
    assert rows[0] and len(rows[1]) == 3
    text = f"Synthetic note on the saved target ({layout})"
    config = {
        "backend": editor.url,
        "project": project.id,
        "layout": layout,
        "capture": capture,
        "receipt": str(editor.directory / "placement-receipt.json"),
        "id": saved["id"],
        "sort": saved["sort_order"],
        "text": text,
        "source": source,
        "targets": targets,
        "independent": {"id": independent["id"], "point": [-0.9, -1.35, 1.5]},
    }
    subprocess.run(
        ["node", "scripts/comment-placement-preview-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=180,
        env={
            **os.environ,
            "CP_PLACEMENT_TOKEN": editor.token,
            "CP_PLACEMENT_CONFIG": json.dumps(config),
        },
    )
    after = project.get("/scene-objects")
    assert after.json() == canonical.json()
    assert project.get(diff(source["id"])).json() == draft
    assert all(project.get(diff(p["id"])).json() == neighbor for p in other_sources)
    assert project.get(diff(independent_source["id"])).json() == independent_draft
    assert unchanged_rows() == rows
    added_count = 0 if capture else len(targets) + 1
    assert comment_counts(editor) == tuple(n + added_count for n in counts)
    expected_revision = int(canonical.headers["etag"].strip('"')) + added_count
    assert after.headers["etag"] == f'"{expected_revision}"'
    pins = project.get("/comment-pins").json()
    by_text = {item["text"]: item for item in pins}
    assert len(by_text) == len(pins)
    assert by_text[source["text"]] == source
    receipt = json.loads(Path(config["receipt"]).read_text())
    assert receipt["layout"] == layout
    if not capture and layout == "desktop":
        assert receipt["checks"] == [
            "context-restored-without-rebinding",
            "context-lost-during-screenshot",
            "foreign-before-screenshot-cancel",
            "screenshot-attached",
        ]
    assert len(receipt["writes"]) == added_count
    for offset, entry in enumerate(receipt["writes"]):
        assert entry["method"] == "POST" and entry["status"] == 201
        assert entry["pathname"] == f"/api/v1/projects/{project.id}{CREATE}"
        assert entry["ifMatch"] == f'"{expected_revision - added_count + offset}"'
        assert entry["pinId"] == by_text[entry["text"]]["id"]
    writes = {entry["text"]: entry for entry in receipt["writes"]}
    assert len(writes) == added_count
    assert len(pins) == 4 + len(targets) + int(not capture)
    for index, target in enumerate(targets):
        saved_pin = by_text[target["text"]]
        assert saved_pin["scene_object_id"] == target["original"]
        assert saved_pin["preview_proposal_id"] == target["proposal"]
        exact = project.get(diff(saved_pin["id"])).json()
        assert exact == (draft if target["proposal"] == draft["proposal_id"] else neighbor)
        thread = project.get(pin_thread(saved_pin["id"])).json()
        assert thread["pin"] == saved_pin
        annotation = thread["messages"][0]["annotation"]
        if not capture and layout == "desktop" and index == 1:
            sent = writes[target["text"]]["annotation"]
            assert annotation["css_width"] == sent["css_width"]
            assert annotation["css_height"] == sent["css_height"]
            assert annotation["strokes"] == []
            png = editor.request("GET", annotation["image_url"])
            assert png.status_code == 200 and png.content.startswith(b"\x89PNG\r\n\x1a\n")
        else:
            assert annotation is None
        assert saved_pin["position"] == (
            target["point"] if capture else writes[target["text"]]["position"]
        )
    assert by_text[targets[2]["text"]]["position"] != by_text[targets[3]["text"]]["position"]
    if capture:
        assert text not in by_text
    else:
        ordinary = by_text[text]
        assert ordinary["scene_object_id"] == saved["id"]
        assert "preview_proposal_id" not in ordinary
        assert ordinary["position"] == writes[text]["position"]
