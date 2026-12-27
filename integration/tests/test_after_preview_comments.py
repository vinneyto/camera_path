"""Saved preview hits over the disposable real HTTP and SQLite boundary."""

import sqlite3
from contextlib import closing
from uuid import uuid4

from test_comment_threads import CREATE, PINS, note, pin_thread
from test_shared_scene_proposals import PENDING, diff, pin


def preview_note(text, position, proposal):
    return {
        **note(text, position=position),
        "preview_hit": {"proposal_id": proposal["proposal_id"], "revision": proposal["revision"]},
    }


def create_proposal(project, pins, target):
    return project.mutate(
        "POST",
        PENDING,
        201,
        json={
            "pin_ids": [p["id"] for p in pins],
            "operations": [
                {"op": "update_model", "object_id": target, "changes": {"position": [2, 0, 0]}}
            ],
        },
    ).json()


def add_cube(project):
    return project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()["id"]


def test_preview_hits_are_independent_peers_and_exact_receipt_replays(editor):
    project = editor.project()
    model = add_cube(project)
    original = pin(project, "Original", [0, 0, 0], model)
    proposal = create_proposal(project, [original], model)
    before = project.get("/scene-objects")
    first = preview_note("First preview hit", [2.28, 0.3, 0.5], proposal)
    second = preview_note("Second preview hit", [1.71, -0.3, 0.5], proposal)
    peers = []
    for payload in (first, second):
        tag = project.get(PINS).headers["etag"]
        saved = project.mutate("POST", CREATE, 201, json=payload)
        pin_row = saved.json()["pin"]
        peers.append(pin_row["id"])
        assert pin_row["scene_object_id"] == model
        assert pin_row["position"] == payload["position"]
        assert pin_row["preview_proposal_id"] == proposal["proposal_id"]
        assert (
            editor.request(
                "POST", project.path + CREATE, 201, headers={"If-Match": tag}, json=payload
            ).json()
            == saved.json()
        )
        assert project.get(diff(pin_row["id"])).json() == proposal

    assert len(set(peers + [original["id"]])) == 3
    assert project.get(pin_thread(original["id"])).json()["pin"] == original
    assert project.get("/scene-objects").content == before.content
    assert (
        int(project.get(PINS).headers["etag"].strip('"'))
        == int(before.headers["etag"].strip('"')) + 2
    )
    project.mutate("POST", pin_thread(peers[0]), 201, json=note("Independent reply"))
    assert len(project.get(pin_thread(peers[0])).json()["messages"]) == 2
    assert len(project.get(pin_thread(peers[1])).json()["messages"]) == 1
    assert project.get(diff(original["id"])).json() == proposal
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute(
            "SELECT id, scene_object_id, proposal_id, preview_origin FROM comment_pins "
            "WHERE project_id=? ORDER BY id",
            (project.id,),
        ).fetchall() == sorted(
            [(original["id"], model, proposal["proposal_id"], 0)]
            + [(peer, model, proposal["proposal_id"], 1) for peer in peers]
        )

    # An explicit Apply through a preview peer remains the same shared Apply.
    applied = project.mutate(
        "POST",
        diff(peers[0]) + "/apply",
        200,
        json={"proposal_id": proposal["proposal_id"], "revision": proposal["revision"]},
    )
    assert project.get(diff(original["id"])).json()["receipt"] == applied.json()
    assert project.get(diff(peers[1])).json()["receipt"] == applied.json()
    for peer, payload in zip(peers, (first, second), strict=True):
        saved = project.get(pin_thread(peer)).json()["pin"]
        assert saved["position"] == payload["position"]
        assert saved["scene_object_id"] == model
        assert saved["preview_proposal_id"] == proposal["proposal_id"]
    tag = applied.headers["etag"]
    editor.request(
        "POST",
        project.path + CREATE,
        409,
        headers={"If-Match": tag},
        json=preview_note("Already applied", [2, 0, 0.5], proposal),
    )
    assert project.get("/scene-objects").headers["etag"] == tag


def test_preview_peers_do_not_become_origins_when_authoring_source_is_deleted(editor):
    project = editor.project()
    model = add_cube(project)
    original = pin(project, "Origin", [0, 0, 0], model)
    proposal = create_proposal(project, [original], model)
    first = project.mutate(
        "POST", CREATE, 201, json=preview_note("First", [2, 0, 0.5], proposal)
    ).json()["pin"]
    assert first["scene_object_id"] == model
    project.mutate("DELETE", f"{PINS}/{original['id']}", 204)
    second = project.mutate(
        "POST", CREATE, 201, json=preview_note("Second", [2.4, 0.2, 0.5], proposal)
    ).json()["pin"]
    assert second["scene_object_id"] is None
    assert (
        project.get(diff(first["id"])).json() == project.get(diff(second["id"])).json() == proposal
    )


def test_preview_links_validate_scope_revision_and_ambiguous_origins(editor):
    project, foreign = editor.project(), editor.project("Foreign")
    a, b = add_cube(project), add_cube(project)
    original = [pin(project, "A", [0, 0, 0], a), pin(project, "B", [0, 0, 1], b)]
    draft = create_proposal(project, original, a)
    orphan_source = pin(foreign, "Foreign source without an object", [0, 0, 0])
    foreign_proposal = create_proposal(foreign, [orphan_source], add_cube(foreign))
    accepted = preview_note("Ambiguous sources", [2.2, 0, 1], draft)
    tag = project.get(PINS).headers["etag"]
    route = project.path + CREATE
    editor.request("POST", route, 401, auth=False, headers={"If-Match": tag}, json=accepted)
    for change in (
        {"proposal_id": foreign_proposal["proposal_id"]},
        {"proposal_id": str(uuid4())},
        {"revision": 2},
    ):
        editor.request(
            "POST",
            route,
            409,
            headers={"If-Match": tag},
            json={**accepted, "preview_hit": {**accepted["preview_hit"], **change}},
        )
    editor.request(
        "POST", route, 422, headers={"If-Match": tag}, json={**accepted, "scene_object_id": b}
    )
    assert project.get(PINS).headers["etag"] == tag
    saved = project.mutate("POST", CREATE, 201, json=accepted).json()["pin"]
    assert saved["scene_object_id"] is None
    assert saved["preview_proposal_id"] == draft["proposal_id"]
    assert project.get(diff(saved["id"])).json() == draft

    no_origin = foreign.mutate(
        "POST", CREATE, 201, json=preview_note("No source object", [-2, 0, 0], foreign_proposal)
    ).json()["pin"]
    assert no_origin["scene_object_id"] is None
    assert no_origin["preview_proposal_id"] == foreign_proposal["proposal_id"]
