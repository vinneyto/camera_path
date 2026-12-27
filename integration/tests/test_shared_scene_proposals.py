"""Peer proposal contracts through a real disposable Uvicorn/SQLite application."""

import json
import sqlite3
import subprocess
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier, Event
from uuid import uuid4

import test_approved_local_agent
from test_agent_cli import cli
from test_api_keys import issue
from test_approved_local_agent import as_key
from test_comment_scene_diff import add_model
from test_comment_threads import CREATE, PINS, note, pin_thread
from test_library import upload
from test_marker_conversions import CONVERT, conversion

provision = test_approved_local_agent.provision
PENDING = "/comment-scene-diffs"
PUBLIC = "/public-comment-scene-diffs"


def pin(project, label, position, scene_object_id=None):
    return project.mutate(
        "POST", CREATE, 201, json=note(label, position=position, scene_object_id=scene_object_id)
    ).json()["pin"]


def diff(pin_id):
    return pin_thread(pin_id) + "/scene-diff"


def test_shared_authoring_discovery_and_exact_apply_through_peer_threads(editor, provision):
    project, foreign = editor.project(), editor.project("Foreign")
    asset = upload(editor)
    saved = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    a = pin(project, "First peer", [1, 2, 3], saved["id"])
    b = pin(project, "Second peer", [4, 5, 6], saved["id"])
    c = pin(project, "Unrelated pin", [7, 8, 9])
    x = pin(foreign, "Foreign pin", [-1, -2, -3])
    paths = [project.path + diff(item["id"]) for item in (a, b, c)]
    author_path = project.path + PENDING
    before = project.get("/scene-objects")
    box = str(uuid4())
    add = {
        "op": "create_model",
        "object_id": box,
        "data": {"name": "Pending model", "asset": {"asset_id": asset["id"], "file_id": "main"}},
    }
    body = {"pin_ids": [b["id"], a["id"]], "operations": [add]}
    db_path = editor.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db:
        editor.request("POST", author_path, 401, auth=False, json=body)
        as_key(editor, issue(editor, "agent")[1], "POST", author_path, 401, json=body)
        editor.request("POST", author_path, 422, json={**body, "pin_ids": []})
        editor.request("POST", author_path, 422, json={**body, "pin_ids": [a["id"]] * 2})
        editor.request("POST", author_path, 404, json={**body, "pin_ids": [a["id"], x["id"]]})
        editor.request(
            "POST",
            author_path,
            409,
            json={
                **body,
                "operations": [
                    {
                        "op": "group_objects",
                        "object_id": str(uuid4()),
                        "object_ids": [saved["id"], str(uuid4())],
                    }
                ],
            },
        )
        assert db.execute("SELECT id FROM scene_proposals").fetchall() == []
        assert db.execute("SELECT proposal_id FROM comment_pins").fetchall() == [(None,)] * 4

        # Author from the existing local client CLI, not an unrestricted agent operation.
        key = provision(approved=False)
        key_path = editor.directory / "author.key"
        key_path.touch(mode=0o600)
        key_path.write_text(key["Authorization"].removeprefix("Bearer "))
        config = editor.directory / "shared-agent.toml"
        config.write_text(f'api_url = "{editor.url}"\nkey_file = "{key_path}"\n')
        payload = editor.directory / "proposal.json"
        payload.write_text(json.dumps(body))
        result = cli(
            editor,
            config,
            "createCommentSceneProposal",
            "--project-id",
            project.id,
            "--json",
            str(payload),
        )
        assert result.returncode == 0, result.stderr
        created = json.loads(result.stdout)
        proposal_id = created["proposal_id"]
        assert proposal_id not in {a["id"], b["id"]}
        assert created["operations"] == [add]
        assert db.execute("SELECT id,project_id,revision FROM scene_proposals").fetchall() == [
            (proposal_id, project.id, 1)
        ]
        editor.request("POST", author_path, 409, json={**body, "pin_ids": [c["id"], b["id"]]})
        assert db.execute("SELECT count(*) FROM scene_proposals").fetchone() == (1,)
        assert db.execute(
            "SELECT proposal_id FROM comment_pins WHERE id=?", (c["id"],)
        ).fetchone() == (None,)

    for at, original in zip(paths[:2], (a, b), strict=True):
        assert editor.request("GET", at).json() == created
        assert editor.request("GET", at.removesuffix("/scene-diff")).json()["pin"] == original
        editor.request("GET", foreign.path + at.removeprefix(project.path), 404)
        editor.request("GET", at, 401, auth=False)
    assert editor.request("GET", paths[2]).json()["state"] == "none"
    assert project.get("/scene-objects").headers["etag"] == before.headers["etag"]
    assert project.get("/scene-objects").content == before.content

    def discover(expected_pins):
        for suffix, auth in [(PENDING, True), (PUBLIC, False)]:
            response = editor.request("GET", project.path + suffix, auth=auth)
            assert response.headers["cache-control"] == "private, no-store"
            (proposal,) = response.json()["proposals"]
            assert proposal["proposal_id"] == proposal_id
            assert proposal["pin_ids"] == expected_pins
            assert proposal["pin_id"] == expected_pins[0]
        (dependency,) = response.json()["preview_assets"]
        return dependency["download_url"]

    peers = sorted([a["id"], b["id"]])
    url = discover(peers)
    expected_bytes = editor.request("GET", asset["download_url"]).content
    for peer in peers:
        assert (
            editor.request("GET", url.replace(f"/{peers[0]}/", f"/{peer}/"), auth=False).content
            == expected_bytes
        )
    editor.request("GET", url.replace(project.id, foreign.id), 404, auth=False)
    editor.request("GET", url.replace(f"/{peers[0]}/", f"/{c['id']}/"), 404, auth=False)
    assert editor.request("GET", foreign.path + PUBLIC, auth=False).json()["proposals"] == []

    # The compatibility authoring route updates the same draft irrespective of the selected pin.
    updated = editor.request("PUT", paths[1], json={"revision": 1, "operations": [add]}).json()
    assert updated["proposal_id"] == proposal_id and updated["revision"] == 2
    assert editor.request("GET", paths[0]).json() == updated
    editor.request("GET", url, 404, auth=False)
    # Converting (then restoring) one pin neither grants the anchor access nor removes the peer.
    project.mutate("POST", CONVERT, json=conversion(a["id"], lift=0.75))
    editor.request("GET", paths[0], 404)
    editor.request("POST", author_path, 404, json={**body, "pin_ids": [a["id"], c["id"]]})
    assert editor.request("GET", discover([b["id"]]), auth=False).content == expected_bytes
    project.mutate("POST", CONVERT, json=conversion(a["id"]))
    url = discover(peers)
    tag = project.get("/scene-objects").headers["etag"]
    exact = {"proposal_id": proposal_id, "revision": 2}
    for payload, match in [
        ({**exact, "revision": 1}, tag),
        ({**exact, "proposal_id": str(uuid4())}, tag),
        (exact, before.headers["etag"]),
    ]:
        editor.request("POST", paths[1] + "/apply", 409, headers={"If-Match": match}, json=payload)
    editor.request(
        "POST", paths[1] + "/apply", 401, auth=False, headers={"If-Match": tag}, json=exact
    )
    as_key(editor, key, "POST", paths[1] + "/apply", 401, etag=tag, json=exact)
    editor.request(
        "POST",
        foreign.path + diff(b["id"]) + "/apply",
        404,
        headers={"If-Match": tag},
        json=exact,
    )
    assert project.get("/scene-objects").content == before.content
    assert editor.request("GET", paths[0]).json() == updated

    session_a, session_b = editor.token, editor.login()
    assert session_a != session_b
    send = Barrier(3, timeout=5)
    writing = [Event(), Event()]

    def apply(i, token):
        def trace(event, _info):
            if event == "http11.send_request_body.complete":
                writing[i].set()

        send.wait()
        return editor.request(
            "POST",
            paths[i] + "/apply",
            auth=False,
            headers={"Authorization": f"Bearer {token}", "If-Match": tag},
            json=exact,
            extensions={"trace": trace},
        )

    # Hold the writer until both authenticated requests have sent their bodies over loopback.
    with ThreadPoolExecutor(max_workers=2) as pool, closing(sqlite3.connect(db_path)) as db:
        db.execute("BEGIN IMMEDIATE")
        pending = [pool.submit(apply, i, token) for i, token in enumerate((session_a, session_b))]
        try:
            send.wait()
            assert all(event.wait(5) for event in writing)
            assert not any(future.done() for future in pending)
        finally:
            db.rollback()
        first, second = [future.result() for future in pending]
    assert first.json() == second.json()
    applied_revision = int(tag.strip('"')) + 1
    assert first.headers["etag"] == second.headers["etag"] == f'"{applied_revision}"'
    assert project.get("/scene-objects").headers["etag"] == f'"{applied_revision}"'
    assert {row["id"] for row in project.get("/scene-objects").json()} == {saved["id"], box}
    for path in paths[:2]:
        applied = editor.request("GET", path).json()
        assert applied["state"] == "applied" and applied["proposal_id"] == proposal_id
        assert applied["receipt"] == first.json()
    assert editor.request("GET", project.path + PINS, auth=False).json() == [c]
    assert editor.request("GET", project.path + PUBLIC, auth=False).json()["proposals"] == []
    editor.request("GET", url, 404, auth=False)

    project.mutate("DELETE", f"{PINS}/{a['id']}", 204)
    editor.stop()
    editor.start()
    editor.request("GET", paths[0], 404)
    assert editor.request("GET", paths[1]).json() == applied
    assert (
        editor.request("POST", paths[1] + "/apply", headers={"If-Match": tag}, json=exact).json()
        == first.json()
    )
    with closing(sqlite3.connect(db_path)) as db:
        assert db.execute(
            "SELECT id,revision,operations,reviewed_scene_revision,applied_scene_revision "
            "FROM scene_proposals"
        ).fetchall() == [(proposal_id, 2, "[]", applied_revision - 1, applied_revision)]
        assert db.execute(
            "SELECT id,position_x,position_y,position_z,scene_object_id "
            "FROM comment_pins WHERE proposal_id=?",
            (proposal_id,),
        ).fetchall() == [(b["id"], 4, 5, 6, saved["id"])]

    # Also exercise a successful editor author request recorded by the API coverage harness.
    tag_after_delete = project.get().headers["etag"]
    standalone = editor.request("POST", author_path, 201, json={**body, "pin_ids": [c["id"]]})
    assert standalone.headers["cache-control"] == "private, no-store"
    assert standalone.json()["proposal_id"] != proposal_id
    assert project.get().headers["etag"] == tag_after_delete
    project.mutate("POST", "/reset")
    with closing(sqlite3.connect(db_path)) as db:
        assert db.execute("SELECT id FROM scene_proposals").fetchall() == []


def test_populated_legacy_proposal_and_receipt_read_through_http_after_upgrade(editor):
    project = editor.project()
    pending = pin(project, "Legacy pending", [1, 2, 3])["id"]
    applied = pin(project, "Legacy applied", [4, 5, 6])["id"]
    project_tag = project.get().headers["etag"]
    applied_revision = int(project_tag.strip('"'))
    reviewed_revision = applied_revision - 1
    operations = [add_model(str(uuid4()))]
    editor.stop()
    # Downgrade empty proposal storage to the immediate predecessor, then seed its original shape.
    subprocess.run(
        [*editor.bootstrap[:-2], "downgrade", "20261227_0073-1"],
        cwd=editor.directory,
        env=editor.env,
        check=True,
        stdout=editor.log,
        stderr=editor.log,
        timeout=30,
    )
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.executemany(
            "INSERT INTO comment_scene_diffs VALUES (?,?,?,?,?)",
            [
                (pending, 4, json.dumps(operations), None, None),
                (applied, 7, "[]", reviewed_revision, applied_revision),
            ],
        )
    subprocess.run(
        editor.bootstrap,
        cwd=editor.directory,
        env=editor.env,
        check=True,
        stdout=editor.log,
        stderr=editor.log,
        timeout=30,
    )
    editor.start()
    draft, terminal = [project.get(diff(id_)).json() for id_ in (pending, applied)]
    assert draft["proposal_id"] == pending and draft["revision"] == 4
    assert draft["operations"] == operations
    assert terminal["proposal_id"] == applied and terminal["state"] == "applied"
    assert terminal["receipt"] == {
        "revision": 7,
        "reviewed_scene_revision": reviewed_revision,
        "applied_scene_revision": applied_revision,
    }
    replay = editor.request(
        "POST",
        project.path + diff(applied) + "/apply",
        headers={"If-Match": f'"{reviewed_revision}"'},
        json={"revision": 7},
    )
    assert replay.json() == terminal["receipt"] and replay.headers["etag"] == project_tag
    assert project.get().headers["etag"] == project_tag
    assert project.get("/scene-objects").json() == []
