"""Mounted peers and anonymous comparison against one disposable HTTP/SQLite proposal."""

import json
import os
import sqlite3
import struct
import subprocess
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from conftest import ROOT
from test_comment_placement_preview_browser import triangle
from test_comment_threads import comment_counts, pin_thread
from test_library import upload
from test_shared_scene_proposals import PENDING, PUBLIC, diff, pin


@pytest.mark.skipif(os.environ.get("CP_TEST_SHARED_PROPOSAL") != "1", reason="requires Chromium")
@pytest.mark.parametrize("mode", ["apply", "guest", "capture", "retirement"])
def test_shared_scene_proposal_browser(editor, mode):
    capture = os.environ.get("CP_SHARED_CAPTURE_DIR")
    if mode == "capture" and not capture:
        pytest.skip("set CP_SHARED_CAPTURE_DIR for a separate zero-write PNG run")
    project = editor.project("Shared preview fixture")
    before_bytes = triangle(0.35, [0.2, 0.65, 0.86, 1])
    after_bytes = triangle(1.05, [0.87, 0.3, 0.1, 1])
    old = upload(editor, before_bytes, "glb")
    new = upload(editor, after_bytes, "glb")
    target = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={"library_asset_id": old["id"], "library_asset_file_id": old["primary_file_id"]},
    ).json()["id"]
    peers = [
        pin(project, "First thread on the saved model", [-0.75, -0.66, 0], target),
        pin(project, "Second thread on the saved model", [0.75, 0.48, 0], target),
    ]
    peer_ids = [p["id"] for p in peers]
    scene_path = project.path + "/scene-objects"
    before = editor.request("GET", scene_path, auth=False)
    reviewed = int(before.headers["etag"].strip('"'))
    (original_model,) = before.json()
    original_path = urlsplit(original_model["download_url"]).path
    assert editor.request("GET", original_path, auth=False).content == before_bytes
    draft = editor.request(
        "POST",
        project.path + PENDING,
        201,
        json={
            "pin_ids": peer_ids,
            "operations": [
                {
                    "op": "update_model",
                    "object_id": target,
                    "changes": {
                        "asset": {"asset_id": new["id"], "file_id": new["primary_file_id"]},
                    },
                }
            ],
        },
    )
    assert "etag" not in draft.headers
    draft = draft.json()
    proposal_id = draft["proposal_id"]
    public = editor.request("GET", project.path + PUBLIC, auth=False).json()
    (proposal,) = public["proposals"]
    assert proposal["pin_ids"] == sorted(peer_ids) and proposal["proposal_id"] == proposal_id
    (file,) = public["preview_assets"]
    scoped = urlsplit(file["download_url"]).path
    assert editor.request("GET", scoped, auth=False).content == after_bytes
    assert editor.request("GET", scene_path, auth=False).headers["etag"] == before.headers["etag"]
    counts = comment_counts(editor)

    def rows():
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
            return (
                db.execute(
                    """SELECT id, revision, operations, reviewed_scene_revision,
                        applied_scene_revision FROM scene_proposals WHERE project_id=?""",
                    (project.id,),
                ).fetchall(),
                db.execute(
                    "SELECT id, scene_object_id, proposal_id FROM comment_pins "
                    "WHERE project_id=? ORDER BY id",
                    (project.id,),
                ).fetchall(),
                db.execute(
                    "SELECT library_asset_id, library_asset_file_id FROM scene_objects WHERE id=?",
                    (target,),
                ).fetchall(),
            )

    db_before = rows()
    sessions = [] if mode == "guest" else [editor.token, editor.login()]
    subprocess.run(
        ["node", "scripts/shared-scene-proposal-browser.mjs"],
        cwd=ROOT / "frontend",
        check=True,
        timeout=145,
        env={
            **os.environ,
            "CP_SHARED_SESSIONS": json.dumps(sessions),
            "CP_SHARED_CONFIG": json.dumps(
                {
                    "mode": mode,
                    "evidence": capture,
                    "backend": editor.url,
                    "project": project.id,
                    "proposal": proposal_id,
                    "reviewed": reviewed,
                    "revision": draft["revision"],
                    "model": target,
                    "peers": peers,
                    "original": [old["id"], old["primary_file_id"]],
                    "originalPath": original_path,
                    "replacement": [new["id"], new["primary_file_id"]],
                    "scoped": scoped,
                }
            ),
        },
    )
    after = editor.request("GET", scene_path, auth=False)
    assert comment_counts(editor) == counts
    assert project.get(pin_thread(peer_ids[0])).json()["pin"] == peers[0]
    assert project.get(pin_thread(peer_ids[1])).json()["pin"] == peers[1]
    proposals, links, saved = rows()
    assert links == [(peer, target, proposal_id) for peer in sorted(peer_ids)] == db_before[1]
    if mode in {"apply", "retirement"}:
        applied = reviewed + 1
        revision = draft["revision"] + int(mode == "retirement")
        assert after.headers["etag"] == f'"{applied}"'
        (saved_model,) = after.json()
        assert saved_model["id"] == target and saved_model["library_asset_id"] == new["id"]
        if mode == "retirement":
            assert saved_model["name"] == "Revised shared model"
        receipt = {
            "revision": revision,
            "reviewed_scene_revision": reviewed,
            "applied_scene_revision": applied,
        }
        for route in map(diff, peer_ids):
            assert project.get(route).json() == {
                "proposal_id": proposal_id,
                "revision": revision,
                "state": "applied",
                "operations": [],
                "receipt": receipt,
            }
        assert proposals == [(proposal_id, revision, "[]", reviewed, applied)]
        assert saved == [(new["id"], new["primary_file_id"])]
        assert project.get(PENDING).json()["proposals"] == []
        editor.request("GET", scoped, 404, auth=False)
    else:
        assert after.headers["etag"] == before.headers["etag"]
        assert after.content == before.content and rows() == db_before
        assert all(project.get(diff(peer)).json() == draft for peer in peer_ids)
        assert editor.request("GET", scoped, auth=False).content == after_bytes
    if mode == "capture":
        directory = Path(capture)
        manifest = json.loads((directory / "frames.json").read_text())
        assert manifest["writes"] == []
        assert len(manifest["captures"]) == 6
        for entry in manifest["captures"]:
            image = (directory / entry["filename"]).read_bytes()
            assert image.startswith(b"\x89PNG\r\n\x1a\n")
            assert struct.unpack_from(">II", image, 16) == (1100, 680)
            assert (
                entry["scene_revision"] == reviewed
                and entry["proposal_revision"] == draft["revision"]
            )
