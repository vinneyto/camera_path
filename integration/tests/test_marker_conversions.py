"""Atomic marker conversion against the editor's real loopback API."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from uuid import uuid4

import pytest
from test_comment_threads import CREATE, PINS, note, pin_thread

CONVERT = PINS + "/convert"


def conversion(marker_id, **lift):
    return {
        "client_conversion_id": str(uuid4()),
        "marker_id": marker_id,
        "destination": "anchor" if lift else "comment",
        **lift,
    }


@pytest.mark.parametrize("remove_instance", [False, True])
def test_conversion_keeps_identity_base_and_complete_history_across_restart(
    editor, remove_instance
):
    project = editor.project()
    instance = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()["id"]
    base = [1.25, 2.5, -3.75]
    first = note("Public first note", position=base, scene_object_id=instance)
    marker = project.mutate("POST", CREATE, 201, json=first).json()["pin"]["id"]
    thread = pin_thread(marker)
    project.mutate("PATCH", f"{PINS}/{marker}", json={"text": "Edited first note"})
    reply = note("Keep the private reply")
    project.mutate("POST", thread, 201, json=reply)
    project.mutate(
        "PUT", thread + "/workflow", json={"status": "done", "solution": "Private solution"}
    )
    before = project.get(thread)
    lift = conversion(marker, lift=0.75)

    def submit():
        return editor.request(
            "POST",
            project.path + CONVERT,
            200,
            json=lift,
            headers={"If-Match": before.headers["etag"]},
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = [future.result() for future in (pool.submit(submit), pool.submit(submit))]
    assert a.json() == b.json()
    assert a.headers["etag"] == b.headers["etag"] != before.headers["etag"]
    assert a.json()["marker_id"] == marker
    assert a.json()["destination"] == "anchor"
    assert project.get(PINS).json() == []
    editor.request("GET", project.path + thread, 404)
    anchors = project.get("/anchors")
    assert anchors.headers["etag"] == a.headers["etag"]
    [anchor] = anchors.json()
    assert anchor["id"] == marker
    assert anchor["surface_position"] == base
    assert anchor["lift_axis"] == "world_up"
    assert anchor["lift"] == 0.75
    assert a.json()["marker"] == anchor
    assert "Private" not in anchors.text
    refused = project.mutate("DELETE", f"/anchors/{marker}", 409)
    assert "Restore the archived comment" in refused.json()["detail"]
    refused = project.mutate(
        "PATCH", f"/anchors/{marker}", 409, json={"surface_position": [9, 8, 7]}
    )
    assert "original comment base" in refused.json()["detail"]
    assert project.get("/anchors").json() == [anchor]
    assert project.get().headers["etag"] == a.headers["etag"]
    project.mutate("POST", CONVERT, 409, json={**lift, "lift": 1})

    editor.stop()
    editor.start()
    assert submit().json() == a.json()
    if remove_instance:
        project.mutate("DELETE", f"/scene-objects/{instance}", 204)
    collapse = conversion(marker)
    restored = project.mutate("POST", CONVERT, 200, json=collapse)
    assert restored.json()["destination"] == "comment"
    assert project.get("/anchors").json() == []
    history = before.json()
    if remove_instance:
        history["pin"]["scene_object_id"] = None
    assert restored.json()["marker"] == history["pin"]
    assert project.get(thread).json() == history
    assert (
        project.mutate("POST", thread, 201, json=reply).json()["message"] == history["messages"][1]
    )
    # The receipt is about a historical commit, not an instruction to recreate the anchor.
    replay = submit()
    assert replay.json() == {**a.json(), "marker": None}
    assert replay.headers["etag"] == restored.headers["etag"]
    assert project.get(PINS).json() == [history["pin"]]
    assert project.get("/anchors").json() == []


def test_legacy_anchor_uses_actual_stored_base_and_does_not_orphan_trajectory(editor):
    project = editor.project()
    base = [2, -3, 5]
    tilted = project.mutate(
        "POST",
        "/anchors",
        201,
        json={
            "label": "Tilted anchor",
            "surface_position": base,
            "surface_normal": [1, 0, 0],
            "lift_axis": "surface_normal",
            "lift": 2,
        },
    ).json()
    other = project.mutate(
        "POST",
        "/anchors",
        201,
        json={
            "label": "Other",
            "surface_position": [3, 4, 5],
        },
    ).json()
    segment = project.mutate(
        "POST",
        "/segments/spline",
        201,
        json={
            "anchor_ids": [tilted["id"], other["id"]],
        },
    ).json()
    before = project.get("/anchors")
    body = conversion(tilted["id"])
    rejected = project.mutate("POST", CONVERT, 409, json=body)
    assert rejected.json()["code"] == "reference_conflict"
    assert "trajectory" in rejected.json()["detail"]
    assert project.get(PINS).json() == []
    assert project.get("/anchors").json() == before.json()
    assert project.get().headers["etag"] == before.headers["etag"]
    project.mutate("DELETE", f"/segments/{segment['id']}", 204)
    project.mutate("POST", CONVERT, 200, json=body)
    [pin] = project.get(PINS).json()
    assert (pin["id"], pin["position"], pin["text"]) == (tilted["id"], base, tilted["label"])
    assert project.get(pin_thread(pin["id"])).json()["messages"][0]["text"] == tilted["label"]
    assert project.get("/anchors").json() == [other]


def test_conversion_permissions_project_scope_and_late_failure(editor):
    project, foreign = editor.project(), editor.project()
    pin = project.mutate("POST", CREATE, 201, json=note("Preserve me", position=[1, 2, 3])).json()[
        "pin"
    ]
    body = conversion(pin["id"], lift=1)
    before = project.get(pin_thread(pin["id"]))
    etag = before.headers["etag"]
    path = project.path + CONVERT
    editor.request("POST", path, 401, auth=False, headers={"If-Match": etag}, json=body)
    agent = editor.request(
        "POST", "/api/v1/auth/api-keys", 201, json={"name": "Agent", "role": "agent"}
    )
    editor.request(
        "POST",
        path,
        401,
        auth=False,
        headers={
            "If-Match": etag,
            "Authorization": "Bearer " + agent.json()["api_key"],
        },
        json=body,
    )
    editor.request("POST", path, 428, json=body)
    editor.request("POST", path, 409, headers={"If-Match": '"999"'}, json=body)
    foreign.mutate("POST", CONVERT, 404, json=body)
    project.mutate("POST", CONVERT, 422, json={**body, "lift": 0})
    assert project.get().headers["etag"] == etag

    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection, connection:
        connection.execute("""CREATE TRIGGER reject_conversion BEFORE INSERT ON marker_conversions
                              BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END""")
    project.mutate("POST", CONVERT, 500, json=body)
    assert project.get().headers["etag"] == etag
    assert project.get(PINS).json() == [pin]
    assert project.get("/anchors").json() == []
    assert project.get(pin_thread(pin["id"])).json() == before.json()
