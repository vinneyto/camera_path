"""Per-pin plain messages over real loopback HTTP."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from uuid import uuid4

import pytest

PINS = "/comment-pins"
CREATE = PINS + "/thread"
MESSAGE_FIELDS = {"id", "text", "created_at", "edited_at"}


def note(text, **extra):
    return {"text": text, "client_message_id": str(uuid4()), **extra}


def pin_thread(pin):
    return f"{PINS}/{pin}/thread"


def comment_counts(editor):
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection:
        return tuple(
            connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            for table in ("comment_pins", "comment_messages", "comment_submissions")
        )


def test_plain_note_and_manual_reply_stay_on_their_pin(editor):
    project, other = editor.project(), editor.project()
    root = project.mutate("POST", CREATE, 201, json=note("  Desktop note  ", position=[1, 0, 0]))
    saved = root.json()
    pin = saved["pin"]["id"]
    thread = pin_thread(pin)
    assert root.headers["cache-control"] == "private, no-store"
    assert set(saved) == {"pin", "message"}
    assert set(saved["message"]) == MESSAGE_FIELDS
    assert saved["message"]["id"] == pin
    assert saved["message"]["text"] == "Desktop note"
    assert isinstance(saved["message"]["created_at"], int)
    assert saved["message"]["edited_at"] is None

    second = project.mutate("POST", CREATE, 201, json=note("Separate pin", position=[2, 0, 0]))
    second_pin = second.json()["pin"]["id"]
    reply = project.mutate("POST", thread, 201, json=note("Manual reply from the editor"))
    assert reply.headers["etag"] != second.headers["etag"]
    assert reply.headers["cache-control"] == "private, no-store"
    assert set(reply.json()) == {"pin", "message"}
    assert reply.json()["pin"] == saved["pin"]
    assert set(reply.json()["message"]) == MESSAGE_FIELDS
    assert reply.json()["message"]["id"] != pin
    history = project.get(thread)
    assert history.headers["etag"] == reply.headers["etag"]
    assert history.headers["cache-control"] == "private, no-store"
    assert history.json() == {
        "pin": saved["pin"],
        "messages": [saved["message"], reply.json()["message"]],
    }
    assert project.get(pin_thread(second_pin)).json()["messages"] == [second.json()["message"]]

    listing = editor.request("GET", project.path + PINS, auth=False).json()
    assert sorted(p["text"] for p in listing) == ["Desktop note", "Separate pin"]
    assert all(p.keys() == {"id", "position", "text"} for p in listing)
    editor.request("GET", other.path + thread, 404)
    other_before = other.get().headers["etag"]
    other.mutate("POST", thread, 404, json=note("Wrong project"))
    assert other.get().headers["etag"] == other_before
    assert editor.llm.requests == []


def test_legacy_mobile_edits_only_the_first_message(editor):
    project = editor.project()
    legacy = project.mutate("POST", PINS, 201, json={"text": "Mobile", "position": [2, 0, 0]})
    pin = legacy.json()["id"]
    thread = pin_thread(pin)
    first = project.get(thread)
    assert first.headers["etag"] == legacy.headers["etag"]
    original = first.json()["messages"][0]
    assert original["id"] == pin
    assert original["text"] == "Mobile"
    assert original["edited_at"] is None

    reply = project.mutate("POST", thread, 201, json=note("Keep this reply")).json()["message"]
    edited = project.mutate("PATCH", f"{PINS}/{pin}", json={"text": "Edited in mobile"})
    history = project.get(thread).json()
    assert history["pin"] == edited.json()
    first_message, second_message = history["messages"]
    assert first_message["id"] == pin
    assert first_message["text"] == "Edited in mobile"
    assert first_message["created_at"] == original["created_at"]
    assert isinstance(first_message["edited_at"], int)
    assert second_message == reply
    assert editor.request("GET", project.path + PINS, auth=False).json() == [edited.json()]


def test_legacy_mode_is_rejected_without_writing(editor):
    project = editor.project()
    data = note("Must not be stored", position=[1, 2, 3])
    root = project.mutate("POST", CREATE, 201, json=note("Existing", position=[0, 0, 0]))
    thread = pin_thread(root.json()["pin"]["id"])
    history = project.get(thread)
    before = comment_counts(editor)
    for mode in ("add_message", "start_fixing_now"):
        project.mutate("POST", CREATE, 422, json={**data, "mode": mode})
        project.mutate("POST", thread, 422, json=note(data["text"], mode=mode))
    assert project.get(PINS).json() == [history.json()["pin"]]
    assert project.get(thread).json() == history.json()
    assert project.get().headers["etag"] == history.headers["etag"]
    assert comment_counts(editor) == before
    assert editor.llm.requests == []


def test_old_internal_namespace_is_not_routed(editor):
    project = editor.project()
    private = f"/api/v1/internal/comment-fixes/projects/{project.id}"
    editor.request("GET", private + "/requests", 404, auth=False)
    editor.request("GET", private + "/held", 404)
    editor.request("POST", private + "/requests/unused/claim", 404, json={"claim_id": str(uuid4())})


def test_editor_session_required_for_thread_reads_and_writes(editor):
    project = editor.project()
    saved = project.mutate("POST", CREATE, 201, json=note("First", position=[1, 2, 3])).json()
    thread = pin_thread(saved["pin"]["id"])
    etag = project.get().headers["etag"]
    credentials = [{"If-Match": etag}]
    for role in ("agent", "worker"):
        key = editor.request(
            "POST", "/api/v1/auth/api-keys", 201, json={"name": role, "role": role}
        ).json()["api_key"]
        credentials.append({"If-Match": etag, "Authorization": "Bearer " + key})
    for headers in credentials:
        editor.request("GET", project.path + thread, 401, auth=False, headers=headers)
        editor.request(
            "POST", project.path + thread, 401, auth=False, headers=headers, json=note("Denied")
        )
        editor.request(
            "POST",
            project.path + CREATE,
            401,
            auth=False,
            headers=headers,
            json=note("Denied", position=[1, 0, 0]),
        )
    assert project.get().headers["etag"] == etag
    assert comment_counts(editor) == (1, 1, 1)


def test_atomic_editor_submission_and_idempotent_replays(editor):
    project = editor.project()
    path = project.path + CREATE
    data = note("Private message after retry", position=[1, 2, 3])
    old = project.get().headers["etag"]
    editor.request("POST", path, 428, json=data)
    editor.request("POST", path, 409, json=data, headers={"If-Match": '"999"'})

    # Force the final receipt write to fail. No partial pin, message or revision may survive.
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection, connection:
        connection.execute("""CREATE TRIGGER fail_comment_submission
                              BEFORE INSERT ON comment_submissions
                              BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END""")
    response = editor.request("POST", path, 500, json=data, headers={"If-Match": old})
    assert response.json()["detail"] == "Comment storage failed"
    assert data["text"] not in (editor.directory / "backend.log").read_text()
    assert project.get().headers["etag"] == old
    assert comment_counts(editor) == (0, 0, 0)
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection, connection:
        connection.execute("DROP TRIGGER fail_comment_submission")

    def submit():
        return editor.request("POST", path, 201, json=data, headers={"If-Match": old})

    with ThreadPoolExecutor(max_workers=2) as pool:
        one, two = pool.submit(submit), pool.submit(submit)
        submitted, repeated = one.result(), two.result()
    assert submitted.json() == repeated.json()
    assert submitted.headers["etag"] == repeated.headers["etag"] != old
    saved = submitted.json()
    thread = pin_thread(saved["pin"]["id"])
    assert comment_counts(editor) == (1, 1, 1)
    project.mutate("POST", CREATE, 409, json={**data, "text": "Changed"})
    project.mutate("POST", thread, 409, json={k: v for k, v in data.items() if k != "position"})

    followup = note("Append without duplicates")
    reply = project.mutate("POST", thread, 201, json=followup)
    editor.request("POST", project.path + thread, 428, json=followup)
    for etag in (submitted.headers["etag"], reply.headers["etag"]):
        replayed = editor.request(
            "POST", project.path + thread, 201, json=followup, headers={"If-Match": etag}
        )
        assert replayed.json() == reply.json()
        assert replayed.headers["etag"] == reply.headers["etag"]
    assert project.mutate("POST", CREATE, 201, json=data).json() == saved
    assert project.get(thread).json()["messages"] == [saved["message"], reply.json()["message"]]
    assert comment_counts(editor) == (1, 2, 2)


@pytest.mark.parametrize("remove", ["pin", "reset", "project"])
def test_removing_threads_does_not_allow_receipts_to_recreate_them(editor, remove):
    project = editor.project()
    data = note("First note", position=[1, 2, 3])
    original = project.get().headers["etag"]
    created = project.mutate("POST", CREATE, 201, json=data)
    pin = created.json()["pin"]["id"]
    thread = pin_thread(pin)
    followup = note("Manual reply")
    project.mutate("POST", thread, 201, json=followup)
    if remove == "pin":
        project.mutate("DELETE", f"{PINS}/{pin}", 204)
    elif remove == "reset":
        project.mutate("POST", "/reset", 200)
    else:
        project.mutate("DELETE", "", 204)

    editor.request("GET", project.path + thread, 404)
    if remove == "project":
        editor.request("GET", project.path + PINS, 404, auth=False)
        editor.request(
            "POST", project.path + CREATE, 404, json=data, headers={"If-Match": original}
        )
        assert comment_counts(editor) == (0, 0, 0)
    else:
        current = project.get().headers["etag"]
        for suffix, payload, old in (
            (CREATE, data, original),
            (thread, followup, created.headers["etag"]),
        ):
            for etag in (old, current):
                editor.request(
                    "POST", project.path + suffix, 404, json=payload, headers={"If-Match": etag}
                )
        assert project.get(PINS).json() == []
        assert project.get().headers["etag"] == current
        assert comment_counts(editor) == (0, 0, 2)
