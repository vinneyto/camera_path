"""Project comments persist independently from model instances and anchors."""

import json
import secrets
import sqlite3
from contextlib import closing
from uuid import uuid4

from test_api_keys import issue


def test_legacy_pin_origin_comes_from_authenticated_principal(editor):
    project = editor.project()
    _, agent_key = issue(editor, "agent")
    editor.stop()
    editor.env["CAMERA_PATH_COMMENT_EVENTS"] = json.dumps(
        {
            "editor_username": editor.email,
            "gateway_socket": str(editor.directory / "absent.sock"),
            "gateway_peer_key": secrets.token_hex(32),
        }
    )
    editor.start()

    path = project.path + "/comment-pins"
    original = '{"version":1,"text":"@ 雪","metadata":{"source":"camera_path"}}'
    body = {"position": [1, 2, 3], "text": original}
    owner_note = project.mutate("POST", "/comment-pins", 201, json=body).json()
    agent_note = editor.request(
        "POST",
        path,
        201,
        auth=False,
        json=body,
        headers={**agent_key, "If-Match": project.get().headers["etag"]},
    ).json()
    assert owner_note == {**agent_note, "id": owner_note["id"]}
    for pin in (owner_note, agent_note):
        assert set(pin) == {"id", "position", "text", "scene_object_id", "status"}
        thread = editor.request("GET", f"{path}/{pin['id']}/thread").json()
        assert thread["pin"] == pin
        (message,) = thread["messages"]
        assert message["id"] == pin["id"] and message["text"] == original
        assert not {"author_kind", "document", "metadata"}.intersection(message)

    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        rows = db.execute(
            "SELECT m.id,p.project_id,m.pin_id,m.document,m.author_kind "
            "FROM comment_messages m JOIN comment_pins p ON p.id=m.pin_id ORDER BY m.sequence"
        ).fetchall()
        scope = {"source": "camera_path", "project_id": project.id, "thread_id": owner_note["id"]}
        assert len(rows) == 2
        for row, pin, meta in zip(rows, (owner_note, agent_note), (scope, {}), strict=True):
            id_, parent, pin_id, raw_document, author = row
            assert (id_, parent, pin_id, author) == (pin["id"], project.id, pin["id"], None)
            assert json.loads(raw_document) == {"version": 1, "text": original, "metadata": meta}
        assert db.execute("SELECT event_id FROM comment_event_outbox").fetchall() == []

    thread_body = {**body, "client_message_id": str(uuid4())}
    editor.request(
        "POST",
        f"{path}/thread",
        401,
        auth=False,
        json=thread_body,
        headers={**agent_key, "If-Match": project.get().headers["etag"]},
    )
    first = project.mutate("POST", "/comment-pins/thread", 201, json=thread_body).json()
    pin_id = first["pin"]["id"]
    next_text = "Literal follow-up @ café"
    reply = project.mutate(
        "POST",
        f"/comment-pins/{pin_id}/thread",
        201,
        json={"text": next_text, "client_message_id": str(uuid4())},
    ).json()
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db:
        events = db.execute(
            "SELECT e.message_id,e.version,m.document,e.hermes_input "
            "FROM comment_event_outbox e JOIN comment_messages m ON e.message_id=m.id "
            "ORDER BY e.project_revision"
        ).fetchall()
        for row, item, text in zip(events, (first, reply), (original, next_text), strict=True):
            message_id, version, raw_document, frozen = row
            assert message_id == item["message"]["id"] and version == 5
            assert (
                json.loads(raw_document)
                == json.loads(frozen)
                == {
                    "version": 1,
                    "text": text,
                    "metadata": {**scope, "thread_id": pin_id},
                }
            )


def test_comment_pin_permissions_persistence_and_deletion(editor):
    project = editor.project()
    other = editor.project()
    box = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    path = project.path + "/comment-pins"
    data = {"position": [0.5, 0.25, -1], "text": "  <b>Plain text</b>  "}
    assert editor.request("GET", path, auth=False).json() == []
    editor.request("POST", path, 401, auth=False, json=data)
    editor.request("POST", path, 428, json=data)
    project.mutate("POST", "/comment-pins", 422, json={**data, "text": " "})
    old_etag = project.get().headers["etag"]
    pin = project.mutate("POST", "/comment-pins", 201, json=data).json()
    assert pin == {
        "id": pin["id"],
        "position": data["position"],
        "text": "<b>Plain text</b>",
        "scene_object_id": None,
        "status": "not_in_progress",
    }
    assert project.get("/anchors").json() == []

    suffix = f"/comment-pins/{pin['id']}"
    editor.request("PATCH", project.path + suffix, 401, auth=False, json={"text": "Changed"})
    editor.request("DELETE", project.path + suffix, 401, auth=False)
    editor.request(
        "PATCH", project.path + suffix, 409, headers={"If-Match": old_etag}, json={"text": "Stale"}
    )
    other.mutate("PATCH", suffix, 404, json={"text": "Other project"})
    other.mutate("DELETE", suffix, 404)
    assert other.get("/comment-pins").json() == []

    project.mutate("PUT", suffix + "/thread/workflow", json={"status": "in_progress"})
    note = project.mutate("PATCH", suffix, json={"text": "Edited"}).json()
    assert note["status"] == "in_progress"
    editor.stop()
    editor.start()
    listing = editor.request("GET", path, auth=False)
    assert listing.json() == [note]
    assert listing.headers["etag"] == project.get().headers["etag"]
    assert project.get(suffix + "/thread").json()["pin"] == note
    project.mutate("DELETE", suffix, 204)
    assert project.get("/comment-pins").json() == []
    assert project.get("/scene-objects").json() == [box]
    assert project.get("/anchors").json() == []
