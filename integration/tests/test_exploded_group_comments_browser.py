"""Opt-in desktop group comment acceptance with native viewport input and HTTP/SQLite."""

import json
import os
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path
from uuid import uuid4

import pytest
from conftest import ROOT
from test_comment_placement_preview_browser import triangle
from test_comment_threads import CREATE, comment_counts, note, pin_thread
from test_library import upload

OBJECTS = "/scene-objects"


def transform(matrix, point):
    return [sum(matrix[i + j * 4] * v for j, v in enumerate([*point, 1])) for i in range(3)]


def assembled_point(objects, uid, point):
    while uid:
        row = objects[uid]
        if row["local_matrix"]:
            point = transform(row["local_matrix"], point)
        else:
            # Fixture rows without an affine override use identity rotation.
            assert row["quaternion"] == [0, 0, 0, 1]
            point = [
                v * s + t for v, s, t in zip(point, row["scale"], row["position"], strict=True)
            ]
        uid = row["parent_id"]
    return point


@pytest.mark.skipif(os.environ.get("CP_TEST_GROUP_COMMENTS") != "1", reason="requires Chromium")
@pytest.mark.parametrize("renderer", ["webgl", "webgpu"])
def test_exploded_group_comments(editor, renderer):
    renderer_loss = os.environ.get("CP_GROUP_COMMENT_RENDERER_LOSS") == "1"
    legacy_api = os.environ.get("CP_GROUP_COMMENT_LEGACY_API") == "1"
    assert not legacy_api or renderer_loss, "Use the ordinary scene without preview proposals"
    if renderer_loss and renderer != "webgl":
        pytest.skip("native WebGL context-loss lane")
    project = editor.project(f"Synthetic group comments — {renderer}")
    shared = upload(editor, triangle(0.78, [0.09, 0.62, 0.76, 1]), "glb")
    alternate = upload(editor, triangle(0.8, [0.82, 0.22, 0.49, 1]), "glb")

    def place(name, **fields):
        row = project.mutate("POST", OBJECTS, 201, json=fields).json()
        return project.mutate("PATCH", f"{OBJECTS}/{row['id']}", json={"name": name}).json()

    def mesh(name, point, asset=shared):
        return place(
            name=name,
            position=point,
            library_asset_id=asset["id"],
            library_asset_file_id=asset["primary_file_id"],
        )

    def box(name, point, color="#627e9b", scale=(0.6, 0.6, 0.6)):
        return place(
            name=name,
            position=point,
            primitive=json.dumps({"type": "cube", "color": color}),
            scale=scale,
        )

    def group(name, *members):
        return project.mutate(
            "POST",
            f"{OBJECTS}/group",
            201,
            json={"name": name, "object_ids": [member["id"] for member in members]},
        ).json()

    a = mesh("Shared panel · A", [-1.6, 1.2, 0.1])
    b = mesh("Shared panel · B", [1.25, 0.8, 0.2])
    moved = box("Moved only in preview", [1.7, -1.65, 0.1], "#de8753")
    replaced = mesh("Replaced only in preview", [2.4, -0.75, 0.5], alternate)
    behind = box("Saved behind preview", [-0.75, -1, -0.1], scale=(1, 0.75, 0.8))
    inner = group("Nested bracket", b, moved, replaced)
    outer = group("Synthetic assembly", a, inner, behind)
    for row, basis in (
        (outer, [0.95, 0.08, 0.08, 0, 0.13, 1.02, 0, 0, -0.04, 0.13, 1.1, 0]),
        (inner, [0.87, 0.15, 0.09, 0, 0.26, 0.94, 0.04, 0, 0.05, 0.2, 0.91, 0]),
    ):
        project.mutate(
            "PATCH", f"{OBJECTS}/{row['id']}", json={"local_matrix": [*basis, *row["position"], 1]}
        )

    seed = project.mutate(
        "POST", CREATE, 201, json=note("Synthetic proposal source", position=[12, -8, 0])
    ).json()["pin"]
    added = str(uuid4())
    proposal_path = pin_thread(seed["id"]) + "/scene-diff"
    canonical = project.get(OBJECTS)
    objects = {row["id"]: row for row in canonical.json()}
    behind_position = objects[behind["id"]]["position"]
    operations = [
        {
            "op": "create_model",
            "object_id": added,
            "data": {
                "name": "Preview-only occluder",
                "parent_id": outer["id"],
                "position": [behind_position[0], behind_position[1], behind_position[2] + 0.8],
                "scale": [1.2, 0.95, 0.7],
                "primitive": {"type": "cube", "color": "#e29762"},
            },
        },
        {
            "op": "update_model",
            "object_id": moved["id"],
            "changes": {
                "position": [
                    objects[moved["id"]]["position"][0] - 0.6,
                    objects[moved["id"]]["position"][1],
                    0.5,
                ],
            },
        },
        {
            "op": "update_model",
            "object_id": replaced["id"],
            "changes": {
                "asset": {
                    "asset_id": shared["id"],
                    "file_id": shared["primary_file_id"],
                }
            },
        },
    ]
    draft = None
    if not renderer_loss:
        draft = editor.request(
            "PUT", project.path + proposal_path, json={"revision": 0, "operations": operations}
        ).json()
    counts = comment_counts(editor)

    def scene_rows():
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
            return db.execute(
                "SELECT * FROM scene_objects WHERE project_id=? ORDER BY id", (project.id,)
            ).fetchall()

    baseline = scene_rows()
    receipt_path = editor.directory / "browser-receipt.json"
    capture = os.environ.get("CP_GROUP_COMMENT_CAPTURE")
    if capture:
        Path(capture).mkdir(parents=True, exist_ok=True)
    config = {
        "backend": editor.url,
        "project": project.id,
        "renderer": renderer,
        "rendererLoss": renderer_loss,
        "legacyApi": legacy_api,
        "recovery": os.environ.get("CP_GROUP_COMMENT_RECOVERY") == "1",
        "capture": capture,
        "receiptPath": str(receipt_path),
        "revision": canonical.headers["etag"],
        "a": a["id"],
        "b": b["id"],
        "outer": outer["id"],
        "other": [behind["id"], moved["id"], replaced["id"], added],
        "controls": [
            {"id": added, "local": [0, 0, 0.35], "behind": behind["id"]},
            {"id": moved["id"], "local": [0, 0, 0.5]},
            {"id": replaced["id"], "local": [0.05, -0.05, 0]},
        ],
        "proposalPath": project.path + proposal_path,
        "previewSurface": None
        if draft is None
        else {"proposalId": draft["proposal_id"], "revision": draft["revision"]},
        "proposalRefresh": None
        if draft is None
        else {
            "revision": draft["revision"],
            "operations": operations
            + [
                {
                    "op": "update_model",
                    "object_id": behind["id"],
                    "changes": {"name": "Saved behind preview (draft name)"},
                }
            ],
        },
    }
    subprocess.run(
        ["node", "scripts/exploded-group-comments-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=360,
        env={
            **os.environ,
            "CP_GROUP_COMMENT_TOKEN": editor.token,
            "CP_GROUP_COMMENT_CONFIG": json.dumps(config),
        },
    )
    receipt = json.loads(receipt_path.read_text())
    assert receipt["renderer"] == renderer
    if renderer_loss:
        original, fresh = [write["body"] for write in receipt["writes"]]
        (created,) = receipt["creates"]
        assert original["scene_object_id"] == a["id"]
        assert fresh["scene_object_id"] == created["pin"]["scene_object_id"] == b["id"]
        old_path = f"/comment-pins/thread-receipts/{original['client_message_id']}"
        new_path = f"/comment-pins/thread-receipts/{fresh['client_message_id']}"
        missing = editor.request("GET", project.path + old_path, 404)
        if legacy_api:
            assert missing.json()["detail"] == "Not Found"
            editor.request("GET", project.path + new_path, 404)
        else:
            assert missing.json()["detail"] == "Comment receipt not found"
            assert project.get(new_path).json() == created["pin"]
        thread = project.get(pin_thread(created["pin"]["id"])).json()
        assert [message["text"] for message in thread["messages"]] == [fresh["text"]]
        expected = assembled_point(objects, b["id"], created["localHit"])
        assert thread["pin"]["position"] == pytest.approx(expected, abs=1e-6)
        revision_after = project.get(OBJECTS).headers["etag"]
        assert int(revision_after.strip('"')) == int(canonical.headers["etag"].strip('"')) + 1
        assert scene_rows() == baseline
        assert comment_counts(editor) == tuple(n + 1 for n in counts)
        if capture:
            (Path(capture) / "webgl-renderer-loss-receipt.json").write_text(
                json.dumps(receipt, indent=2) + "\n"
            )
        return
    assert receipt["roleChecks"] == ["editor", "guest"]
    assert receipt["negativeChecks"] == [control["id"] for control in config["controls"]]
    assert len(receipt["creates"]) == 2
    if config["recovery"]:
        lost, unsent, next_write = [
            write["body"]["client_message_id"] for write in receipt["writes"]
        ]
        assert len({lost, unsent, next_write}) == 3
        for key, index in [(lost, 0), (next_write, 1)]:
            assert (
                project.get(f"/comment-pins/thread-receipts/{key}").json()
                == receipt["creates"][index]["pin"]
            )
        editor.request("GET", project.path + f"/comment-pins/thread-receipts/{unsent}", 404)
    results = project.get("/comment-pins").json()
    assert {row["id"] for row in results} == {
        seed["id"],
        *[item["pin"]["id"] for item in receipt["creates"]],
    }
    for created, target in zip(receipt["creates"], [a, b], strict=True):
        saved = next(row for row in results if row["id"] == created["pin"]["id"])
        expected = assembled_point(objects, target["id"], created["localHit"])
        assert saved["position"] == pytest.approx(expected, abs=1e-6)
        assert saved["scene_object_id"] == target["id"]
        assert saved["id"] == created["messageId"]
        thread = project.get(pin_thread(saved["id"])).json()
        assert thread["pin"] == saved
        assert [(msg["id"], msg["text"]) for msg in thread["messages"]] == [
            (created["messageId"], created["text"])
        ]
        public = editor.request(
            "GET", project.path + f"/comment-pins/{saved['id']}/public-thread", auth=False
        ).json()
        assert [msg["text"] for msg in public["messages"]] == [created["text"]]
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
            raw = db.execute(
                "SELECT scene_object_id, position_x, position_y, position_z "
                "FROM comment_pins WHERE id=?",
                (saved["id"],),
            ).fetchone()
        assert raw[0] == target["id"] and raw[1:] == pytest.approx(expected, abs=1e-6)
    assert receipt["creates"][1]["displayPoint"] != pytest.approx(
        receipt["creates"][1]["pin"]["position"], abs=0.1
    )
    saved_read = project.get(OBJECTS)
    assert saved_read.json() == canonical.json()
    assert (
        int(saved_read.headers["etag"].strip('"')) == int(canonical.headers["etag"].strip('"')) + 2
    )
    assert scene_rows() == baseline
    assert comment_counts(editor) == tuple(n + 2 for n in counts)
    assert project.get(proposal_path).json() == receipt["refreshedProposal"]
    assert project.get("/anchors").json() == []
    denied = editor.request(
        "POST",
        project.path + CREATE,
        401,
        auth=False,
        headers={"If-Match": saved_read.headers["etag"]},
        json=note("Guest must not save", position=[1, 2, 3], scene_object_id=b["id"]),
    )
    assert denied.status_code == 401
    assert comment_counts(editor) == tuple(n + 2 for n in counts)
    if capture:
        (Path(capture) / f"{renderer}-receipt.json").write_text(
            json.dumps(receipt, indent=2) + "\n"
        )
