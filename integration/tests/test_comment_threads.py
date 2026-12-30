"""Per-pin plain messages over real loopback HTTP."""

import hashlib
import json
import sqlite3
import subprocess
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from uuid import uuid4

import pytest
from test_library import upload

PINS = "/comment-pins"
CREATE = PINS + "/thread"
MESSAGE_FIELDS = {
    "id",
    "text",
    "created_at",
    "edited_at",
    "is_solution",
    "annotation",
    "author_id",
    "attachments",
}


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


def test_read_original_comment_receipt_without_replaying(editor):
    project = editor.project()
    other = editor.project()
    placement = project.mutate(
        "POST",
        "/scene-objects",
        201,
        json={
            "primitive": '{"type":"cube"}',
        },
    ).json()
    body = note("Receipt control", position=[1, 2, 3], scene_object_id=placement["id"])
    path = f"{PINS}/thread-receipts/{body['client_message_id']}"
    absent = editor.request("GET", project.path + path, 404)
    assert absent.headers["cache-control"] == "private, no-store"
    pin = project.mutate("POST", CREATE, 201, json=body).json()["pin"]
    reply = note("Not a create receipt")
    project.mutate("POST", pin_thread(pin["id"]), 201, json=reply)
    revision = project.get().headers["etag"]
    counts = comment_counts(editor)

    confirmed = project.get(path)
    assert confirmed.json() == pin
    assert confirmed.headers["etag"] == revision
    assert confirmed.headers["cache-control"] == "private, no-store"
    guest = editor.request("GET", project.path + path, 401, auth=False)
    assert guest.headers["cache-control"] == "private, no-store"
    malformed = editor.request("GET", project.path + f"{PINS}/thread-receipts/not-a-uuid", 422)
    assert malformed.headers["cache-control"] == "private, no-store"
    unsupported_method = editor.request("POST", project.path + path, 405)
    assert unsupported_method.headers["cache-control"] == "private, no-store"
    assert unsupported_method.headers["allow"] == "GET"
    wrong_project = editor.request("GET", other.path + path, 404)
    assert wrong_project.headers["cache-control"] == "private, no-store"
    reply_receipt = editor.request(
        "GET", project.path + f"{PINS}/thread-receipts/{reply['client_message_id']}", 404
    )
    assert reply_receipt.headers["cache-control"] == "private, no-store"
    assert project.get().headers["etag"] == revision
    assert comment_counts(editor) == counts

    project.mutate("DELETE", f"{PINS}/{pin['id']}", 204)
    deleted = editor.request("GET", project.path + path, 404)
    assert deleted.headers["cache-control"] == "private, no-store"
    assert comment_counts(editor)[2] == counts[2]


def test_original_comment_receipt_rejects_replaced_editor(editor):
    project = editor.project()
    body = note("Saved by the previous editor", position=[1, 2, 3])
    pin = project.mutate("POST", CREATE, 201, json=body).json()["pin"]
    path = f"{PINS}/thread-receipts/{body['client_message_id']}"
    assert project.get(path).json() == pin
    original_user = editor.request("GET", "/api/v1/auth/session").json()["user_id"]
    revision = project.get().headers["etag"]
    counts = comment_counts(editor)
    subprocess.run(
        [
            str(editor.editor_command[0]).replace("editor-create", "editor-delete"),
            editor.email,
            "--yes",
        ],
        check=True,
        cwd=editor.directory,
        env=editor.env,
        stdout=editor.log,
        stderr=editor.log,
        timeout=30,
    )
    editor.email = f"receipt-reader-{uuid4()}@example.test"
    editor.editor_command[-1] = editor.email
    editor.issue_temporary_editor()
    editor.login()
    assert editor.request("GET", "/api/v1/auth/session").json()["user_id"] != original_user
    assert project.get(pin_thread(pin["id"])).json()["pin"] == pin
    editor.request("GET", project.path + path, 404)
    assert project.get().headers["etag"] == revision
    assert comment_counts(editor) == counts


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
    assert saved["message"]["annotation"] is None
    assert saved["message"]["attachments"] == []
    user_id = editor.request("GET", "/api/v1/auth/session").json()["user_id"]
    assert saved["message"]["author_id"] == user_id

    second = project.mutate("POST", CREATE, 201, json=note("Separate pin", position=[2, 0, 0]))
    second_pin = second.json()["pin"]["id"]
    reply = project.mutate("POST", thread, 201, json=note("Manual reply from the editor"))
    assert reply.headers["etag"] != second.headers["etag"]
    assert reply.headers["cache-control"] == "private, no-store"
    assert set(reply.json()) == {"pin", "message"}
    assert reply.json()["pin"] == saved["pin"]
    assert set(reply.json()["message"]) == MESSAGE_FIELDS
    assert reply.json()["message"]["id"] != pin
    assert reply.json()["message"]["author_id"] == user_id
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
    assert all(p.keys() == {"id", "position", "text", "status", "scene_object_id"} for p in listing)
    assert all(p["scene_object_id"] is None for p in listing)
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
    project.mutate("POST", CREATE, 422, json={**data, "author_id": "forged"})
    project.mutate("POST", thread, 422, json=note(data["text"], author_id="forged"))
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
            "PUT",
            project.path + thread + "/workflow",
            401,
            auth=False,
            headers=headers,
            json={"status": "in_progress"},
        )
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


def test_workflow_tracks_each_pin_and_only_explicit_completion_resolves_it(editor):
    project = editor.project()
    first = note("Public first note", position=[1, 0, 0])
    a = project.mutate("POST", CREATE, 201, json=first).json()["pin"]
    b = project.mutate("POST", CREATE, 201, json=note("Other pin", position=[2, 0, 0])).json()[
        "pin"
    ]
    a_thread, b_thread = pin_thread(a["id"]), pin_thread(b["id"])
    workflow = a_thread + "/workflow"
    status_path = project.path + workflow
    current = project.get(a_thread).headers["etag"]
    start = {"status": "in_progress"}
    editor.request("PUT", status_path, 428, json=start)
    editor.request("PUT", status_path, 409, json=start, headers={"If-Match": '"0"'})
    other_project = editor.project()
    other_revision = other_project.get().headers["etag"]
    other_project.mutate("PUT", workflow, 404, json=start)
    assert other_project.get().headers["etag"] == other_revision
    assert project.get(a_thread).headers["etag"] == current
    assert a["status"] == b["status"] == "not_in_progress"

    manual = project.mutate("POST", a_thread, 201, json=note("Ordinary manual reply")).json()
    assert manual["pin"]["status"] == "not_in_progress"
    assert manual["message"]["is_solution"] is False
    started = project.mutate("PUT", workflow, json=start)
    assert started.json()["status"] == "in_progress"
    assert project.get(a_thread).headers["etag"] == started.headers["etag"]
    assert project.get(a_thread).json()["pin"] == started.json()
    assert project.get(b_thread).json()["pin"] == b
    paused = project.mutate("PUT", workflow, json={"status": "not_in_progress"})
    assert paused.json()["status"] == "not_in_progress"
    assert project.get(a_thread).json()["messages"][-1] == manual["message"]
    project.mutate("PUT", workflow, json=start)
    during = project.mutate("POST", a_thread, 201, json=note("More context")).json()
    assert during["pin"]["status"] == "in_progress"

    revision = project.get(a_thread).headers["etag"]
    for bad in (
        {"status": "done"},
        {"status": "done", "solution": "  "},
        {"status": "in_progress", "solution": "Not a solution"},
    ):
        project.mutate("PUT", workflow, 422, json=bad)
    project.mutate("POST", a_thread, 422, json=note("Spoofed solution", is_solution=True))
    assert project.get(a_thread).headers["etag"] == revision

    solution = "Private actual solution"
    completion = {"status": "done", "solution": solution}
    completed = project.mutate("PUT", workflow, json=completion)
    assert completed.headers["cache-control"] == "private, no-store"
    assert completed.json()["status"] == "done"
    history = project.get(a_thread).json()
    assert history["pin"] == completed.json()
    assert [(m["text"], m["is_solution"]) for m in history["messages"]] == [
        (a["text"], False),
        ("Ordinary manual reply", False),
        ("More context", False),
        (solution, True),
    ]
    # Neither a workflow overwrite nor replay of an old message opens a new turn.
    project.mutate("PUT", workflow, 409, json=completion)
    project.mutate("PUT", workflow, 409, json=start)
    assert project.mutate("POST", CREATE, 201, json=first).json()["pin"]["status"] == "done"
    assert project.get(a_thread).json() == history
    assert project.get(a_thread).headers["etag"] == completed.headers["etag"]
    public = editor.request("GET", project.path + PINS, auth=False).json()
    assert {pin["id"]: pin for pin in public} == {a["id"]: completed.json(), b["id"]: b}
    assert solution not in json.dumps(public)
    assert completed.json()["text"] == a["text"]

    reopened = project.mutate("POST", a_thread, 201, json=note("New question")).json()
    assert reopened["pin"]["status"] == "not_in_progress"
    after = project.get(a_thread).json()
    assert after["messages"] == [*history["messages"], reopened["message"]]
    assert after["pin"] == reopened["pin"]
    assert project.get(b_thread).json()["pin"] == b
    assert comment_counts(editor) == (2, 6, 5)
    assert editor.llm.requests == []


def test_solution_append_failure_rolls_back_status_and_revision(editor):
    project = editor.project()
    saved = project.mutate("POST", CREATE, 201, json=note("First", position=[0, 0, 0])).json()
    thread = pin_thread(saved["pin"]["id"])
    before = project.get(thread)
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection, connection:
        connection.execute("""CREATE TRIGGER fail_solution BEFORE INSERT ON comment_messages
                              BEGIN SELECT RAISE(ABORT, 'test solution failure'); END""")
    solution = "Private solution rollback sentinel"
    failure = project.mutate(
        "PUT", thread + "/workflow", 500, json={"status": "done", "solution": solution}
    )
    assert failure.json()["detail"] == "Comment storage failed"
    assert solution not in (editor.directory / "backend.log").read_text()
    after = project.get(thread)
    assert after.headers["etag"] == before.headers["etag"]
    assert after.json() == before.json()
    assert comment_counts(editor) == (1, 1, 1)


def test_replay_preserves_old_receipts_with_omitted_or_null_scene_object(editor):
    project = editor.project()
    first = note("First", position=[1.0, 2.0, 3.0])
    original = project.get().headers["etag"]
    saved = project.mutate("POST", CREATE, 201, json=first).json()
    pin_id = saved["pin"]["id"]
    thread = pin_thread(pin_id)
    followup = note("Old reply")
    reply_revision = project.get(thread).headers["etag"]
    reply = project.mutate("POST", thread, 201, json=followup).json()
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection:
        hashes = dict(
            connection.execute(
                "SELECT client_message_id, payload_hash FROM comment_submissions "
                "WHERE project_id=?",
                (project.id,),
            )
        )
    for target, path, data, old, response in (
        (None, CREATE, first, original, saved),
        (pin_id, thread, followup, reply_revision, reply),
    ):
        before_workflow = json.dumps([target, data], sort_keys=True).encode()
        assert hashes[data["client_message_id"]] == hashlib.sha256(before_workflow).hexdigest()
        assert (
            editor.request(
                "POST", project.path + path, 201, json=data, headers={"If-Match": old}
            ).json()
            == response
        )
    assert (
        editor.request(
            "POST",
            project.path + CREATE,
            201,
            json={**first, "scene_object_id": None, "scene_view": None},
            headers={"If-Match": original},
        ).json()
        == saved
    )
    instance = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    project.mutate("POST", CREATE, 409, json={**first, "scene_object_id": instance["id"]})
    assert comment_counts(editor) == (1, 2, 2)


def test_associations_distinguish_instances_and_survive_object_deletion(editor):
    project, other = editor.project(), editor.project()
    asset = upload(editor)

    def place(target, x):
        return target.mutate(
            "POST",
            "/scene-objects",
            201,
            json={"library_asset_id": asset["id"], "position": [x, 0, 0]},
        ).json()["id"]

    first, second, foreign = place(project, 1), place(project, 2), place(other, 3)
    original = project.get().headers["etag"]
    draft = note("First instance", position=[1.25, 2, 3], scene_object_id=first)
    pin_body = {k: v for k, v in draft.items() if k != "client_message_id"}
    for path, body in ((CREATE, draft), (PINS, pin_body)):
        for invalid in (foreign, asset["id"], "missing"):
            rejected = project.mutate("POST", path, 409, json={**body, "scene_object_id": invalid})
            assert rejected.json()["code"] == "reference_conflict"
    assert comment_counts(editor) == (0, 0, 0)
    assert project.get().headers["etag"] == original

    saved = project.mutate("POST", CREATE, 201, json=draft).json()
    one = saved["pin"]
    assert one["scene_object_id"] == first
    two = project.mutate(
        "POST",
        PINS,
        201,
        json={
            "text": "Second instance",
            "position": [2.25, 2, 3],
            "scene_object_id": second,
        },
    ).json()
    assert two["scene_object_id"] == second
    thread = pin_thread(one["id"])
    reply = project.mutate("POST", thread, 201, json=note("Keep this reply")).json()
    assert reply["pin"] == one
    for different in (second, None):
        project.mutate("POST", CREATE, 409, json={**draft, "scene_object_id": different})

    editor.stop()
    editor.start()
    assert {p["id"]: p for p in project.get(PINS).json()} == {one["id"]: one, two["id"]: two}
    assert project.get(pin_thread(two["id"])).json()["pin"] == two
    project.mutate("PATCH", f"/scene-objects/{first}", json={"position": [8, 0, 0]})
    assert project.get(thread).json()["pin"] == one
    removed = project.mutate("DELETE", f"/scene-objects/{first}", 204)
    remaining = {**one, "scene_object_id": None}
    history = project.get(thread)
    assert history.headers["etag"] == removed.headers["etag"]
    assert history.json() == {"pin": remaining, "messages": [saved["message"], reply["message"]]}
    replay = editor.request(
        "POST", project.path + CREATE, 201, json=draft, headers={"If-Match": original}
    )
    assert replay.json() == {**saved, "pin": remaining}
    assert replay.headers["etag"] == removed.headers["etag"]
    project.mutate("POST", CREATE, 409, json={**draft, "scene_object_id": None})

    editor.request("DELETE", f"/api/v1/library/{asset['id']}", 204)
    public = editor.request("GET", project.path + PINS, auth=False).json()
    assert {p["id"]: p for p in public} == {
        one["id"]: remaining,
        two["id"]: {**two, "scene_object_id": None},
    }
    assert project.get(thread).json() == history.json()
    assert comment_counts(editor) == (2, 3, 2)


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


def test_spatial_comments_keep_fractional_placement_seconds_on_public_reads(editor):
    project = editor.project("Timed comments")
    expected = {}
    for text, time in (
        ("At zero", 0),
        ("At twelve", 12.3),
        ("Maximum", 9_007_199_254_740.99),
        ("Legacy", None),
    ):
        body = note(text, position=[1, 2, 3])
        if time is not None:
            body["elapsed_seconds"] = time
        result = project.mutate("POST", CREATE, 201, json=body).json()
        pin = result["pin"]
        thread = project.get(pin_thread(pin["id"])).json()
        assert thread["pin"].get("elapsed_seconds") == time
        assert ("elapsed_seconds" in thread["pin"]) == (time is not None)
        assert thread["messages"][0]["text"] == text
        expected[pin["id"]] = time
    public = editor.request("GET", project.path + PINS, auth=False).json()
    assert {pin["id"]: pin.get("elapsed_seconds") for pin in public} == expected
    for invalid in (-1, 9_007_199_254_741, 1e308):
        project.mutate(
            "POST",
            CREATE,
            422,
            json=note("Invalid time", position=[1, 2, 3], elapsed_seconds=invalid),
        )
