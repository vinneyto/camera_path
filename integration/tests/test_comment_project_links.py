"""Project references stay on the source message and reuse public project reads."""

import sqlite3
from contextlib import closing
from uuid import uuid4

from test_comment_threads import CREATE, PINS, comment_counts, note, pin_thread


def test_links_are_message_scoped_and_follow_target_lifetime(editor):
    source, first, second = (editor.project() for _ in range(3))
    for project, name in [(first, "Reference one"), (second, "Reference two")]:
        project.mutate("PATCH", "", json={"name": name})
    target_snapshots = [target.get() for target in (first, second)]
    catalog = editor.request("GET", "/api/v1/projects", auth=False).json()
    assert {source.id, first.id, second.id} <= {p["id"] for p in catalog}

    payload = note("See the first project", position=[1, 0, 0], linked_project_id=first.id)
    created = source.mutate("POST", CREATE, 201, json=payload).json()
    pin = created["pin"]["id"]
    thread = pin_thread(pin)
    assert created["message"]["linked_project"] == {"project_id": first.id, "name": "Reference one"}
    reply_payload = note("And the second", linked_project_id=second.id)
    receipt = source.mutate("POST", thread, 201, json=reply_payload)
    reply = receipt.json()["message"]
    assert reply["linked_project"] == {"project_id": second.id, "name": "Reference two"}
    assert source.get(thread).json()["messages"] == [created["message"], reply]
    assert source.mutate("POST", thread, 201, json=reply_payload).json() == receipt.json()
    source.mutate("POST", thread, 409, json={**reply_payload, "linked_project_id": first.id})
    assert source.get().headers["etag"] == receipt.headers["etag"]
    assert "linked_project" not in editor.request("GET", source.path + PINS, auth=False).json()[0]
    editor.request("GET", source.path + thread, 401, auth=False)

    for target, original in zip((first, second), target_snapshots, strict=True):
        current = editor.request("GET", target.path, auth=False)
        assert current.json() == original.json()
        assert current.headers["etag"] == original.headers["etag"]
        assert target.get(PINS).json() == []
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert dict(db.execute("SELECT message_id, project_id FROM comment_project_links")) == {
            pin: first.id,
            reply["id"]: second.id,
        }
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []

    editor.stop()
    editor.start()
    assert source.get(thread).json()["messages"] == [created["message"], reply]

    first.mutate("PATCH", "", json={"name": "Renamed reference"})
    assert source.get(thread).json()["messages"][0]["linked_project"]["name"] == "Renamed reference"
    edit_path = f"{thread}/messages/{reply['id']}"
    assert (
        source.mutate("PATCH", edit_path, json={"text": "Edited"}).json()["message"][
            "linked_project"
        ]
        == reply["linked_project"]
    )
    assert (
        source.mutate("POST", thread, 201, json=reply_payload).json()["message"]["text"] == "Edited"
    )
    second.mutate("DELETE", "", 204)
    editor.request("GET", second.path, 404, auth=False)
    assert "linked_project" not in source.get(thread).json()["messages"][-1]
    assert (
        "linked_project"
        not in source.mutate("POST", thread, 201, json=reply_payload).json()["message"]
    )
    source.mutate("DELETE", f"{PINS}/{pin}", 204)
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        assert db.execute("SELECT * FROM comment_project_links").fetchall() == []
    assert first.get().json()["name"] == "Renamed reference"


def test_invalid_or_unauthorized_link_rolls_back_the_source(editor):
    source, target = editor.project(), editor.project()
    legacy = source.mutate("POST", CREATE, 201, json=note("Legacy", position=[0, 0, 0]))
    thread = pin_thread(legacy.json()["pin"]["id"])
    before = source.get(thread).json()
    counts = comment_counts(editor)
    etag = legacy.headers["etag"]
    for link in (source.id, str(uuid4())):
        for path, body in [(CREATE, {"position": [0, 0, 0]}), (thread, {})]:
            response = source.mutate(
                "POST", path, 409, json=note("Denied", **body, linked_project_id=link)
            )
            assert response.json()["code"] == "reference_conflict"
    for extra in (
        {"linked_project": {"name": "Spoof", "href": "https://example.test"}},
        {"linked_project_id": "../other"},
    ):
        source.mutate("POST", thread, 422, json=note("Denied", **extra))
    editor.request(
        "POST",
        source.path + thread,
        401,
        auth=False,
        headers={"If-Match": etag},
        json=note("Denied", linked_project_id=target.id),
    )
    assert source.get().headers["etag"] == etag
    assert source.get(thread).json() == before
    assert comment_counts(editor) == counts
    # An explicit null stays wire-compatible with a prior receipt without this field.
    legacy_payload = note("Before links existed")
    saved = source.mutate("POST", thread, 201, json=legacy_payload).json()
    assert (
        source.mutate(
            "POST", thread, 201, json={**legacy_payload, "linked_project_id": None}
        ).json()
        == saved
    )
    assert "linked_project" not in saved["message"]
