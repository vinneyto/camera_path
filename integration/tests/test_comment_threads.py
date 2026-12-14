"""Per-pin storage and the restricted receiver protocol, over real loopback HTTP."""

import hashlib
import json
import secrets
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from multiprocessing import get_context
from uuid import uuid4

import httpx

PINS = "/comment-pins"


def note(text, **extra):
    return {"text": text, "client_message_id": str(uuid4()), **extra}


def pin_thread(pin):
    return f"{PINS}/{pin}/thread"


def receiver_keys(editor, project, other):
    tokens = {name: "cpfix_" + secrets.token_urlsafe(32) for name in ("one", "two", "other")}
    editor.stop()
    editor.env["CAMERA_PATH_COMMENT_RECEIVERS"] = json.dumps(
        {
            name: {
                "project_id": other.id if name == "other" else project.id,
                "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
            }
            for name, token in tokens.items()
        }
    )
    editor.start()
    return {name: {"Authorization": f"Bearer {token}"} for name, token in tokens.items()}


def dispatch(project):
    return f"/api/v1/internal/comment-fixes/projects/{project.id}"


def run_receiver(pipe, url, base, headers, claim):
    # This isolated receiver only speaks the backend HTTP protocol; it never edits a scene.
    with httpx.Client(base_url=url, headers=headers, trust_env=False, timeout=15) as client:
        queued = client.get(base + "/requests").raise_for_status().json()
        pipe.send(queued)
        request_id = pipe.recv()
        assert request_id in queued
        path = base + f"/requests/{request_id}"
        response = client.post(path + "/claim", json=claim)
        pipe.send((response.status_code, response.json()))
    if not (response.is_success and response.json()["execute"]):
        return
    events = pipe.recv()  # Pause after the execution grant until the test resumes this process.
    with httpx.Client(base_url=url, headers=headers, trust_env=False, timeout=15) as client:
        pipe.send(
            [
                client.post(path + "/events", json=event).raise_for_status().json()
                for event in events
            ]
        )


@contextmanager
def receiver_process(url, base, headers, claim):
    ctx = get_context("spawn")
    parent, child = ctx.Pipe()
    process = ctx.Process(target=run_receiver, args=(child, url, base, headers, claim))
    process.start()
    child.close()
    try:
        yield parent
    finally:
        parent.close()
        process.join(timeout=3)
        if process.is_alive():
            process.terminate()
            process.join(timeout=5)
        process.close()


def receive(pipe):
    assert pipe.poll(20), "Local receiver did not respond"
    return pipe.recv()


def test_first_and_followup_notes_remain_per_pin_and_legacy_mobile_stays_silent(editor):
    project, other = editor.project(), editor.project()
    keys = receiver_keys(editor, project, other)
    legacy = project.mutate("POST", PINS, 201, json={"text": "Mobile", "position": [2, 0, 0]})
    legacy_id = legacy.json()["id"]
    thread = pin_thread(legacy_id)
    first = project.get(thread)
    assert first.headers["etag"] == legacy.headers["etag"]
    root_id = first.json()["messages"][0]["id"]
    assert first.json()["messages"][0]["text"] == "Mobile"

    pin = project.mutate("POST", PINS + "/thread", 201, json=note("Desktop", position=[1, 0, 0]))
    desktop_id = pin.json()["pin"]["id"]
    assert pin.json()["request"] is None
    posted = project.mutate("POST", thread, 201, json=note("Later", mode="add_message"))
    assert posted.json()["request"] is None
    project.mutate("PATCH", f"{PINS}/{legacy_id}", json={"text": "Edited in mobile"})
    history = project.get(thread).json()
    assert [m["text"] for m in history["messages"]] == ["Edited in mobile", "Later"]
    assert history["messages"][0]["id"] == root_id
    assert history["messages"][0]["edited_at"] is not None
    assert history["requests"] == []
    assert [m["text"] for m in project.get(pin_thread(desktop_id)).json()["messages"]] == [
        "Desktop"
    ]
    listing = editor.request("GET", project.path + PINS, auth=False).json()
    assert sorted(p["text"] for p in listing) == ["Desktop", "Edited in mobile"]
    assert all(p.keys() == {"id", "position", "text"} for p in listing)
    editor.request("GET", project.path + thread, 401, auth=False)
    editor.request("GET", project.path + thread, 401, auth=False, headers=keys["one"])
    other_before = other.get().headers["etag"]
    editor.request("GET", other.path + thread, 404)
    other.mutate("POST", thread, 404, json=note("Wrong project", mode="start_fixing_now"))
    assert other.get().headers["etag"] == other_before
    queue = dispatch(project) + "/requests"
    assert editor.request("GET", queue, auth=False, headers=keys["one"]).json() == []
    assert editor.request("GET", dispatch(other) + "/requests", 403, headers=keys["one"])
    receiver_thread = dispatch(project) + f"/threads/{legacy_id}"
    assert editor.request("GET", receiver_thread, headers=keys["one"]).json() == history
    second_thread = dispatch(project) + f"/threads/{desktop_id}"
    assert (
        editor.request("GET", second_thread, headers=keys["one"]).json()["pin"]["id"] == desktop_id
    )
    editor.request("GET", receiver_thread, 403, headers=keys["other"])


def test_atomic_editor_submission_revision_idempotency_and_denied_agent_dispatch(editor):
    project, other = editor.project(), editor.project()
    keys = receiver_keys(editor, project, other)
    path = project.path + PINS + "/thread"
    data = note("Fix only this pin", position=[1, 2, 3], mode="start_fixing_now")
    old = project.get().headers["etag"]
    agent = editor.request(
        "POST", "/api/v1/auth/api-keys", 201, json={"name": "existing agent", "role": "agent"}
    )
    editor.request("POST", path, 401, auth=False, json=data, headers={"If-Match": old})
    editor.request("POST", path, 401, json=data, headers=keys["one"] | {"If-Match": old})
    editor.request(
        "POST",
        path,
        401,
        json=data,
        headers={
            "If-Match": old,
            "Authorization": "Bearer " + agent.json()["api_key"],
        },
    )
    editor.request("POST", path, 428, json=data)
    editor.request("POST", path, 409, json=data, headers={"If-Match": '"999"'})
    editor.request("POST", path, 422, json={**data, "mode": "unknown"}, headers={"If-Match": old})

    # Force the final enqueue to fail in the real SQLite database. No partially saved pin,
    # message, receipt, or project revision may survive the transaction.
    with sqlite3.connect(editor.directory / "db.sqlite3") as connection:
        connection.execute("""CREATE TRIGGER fail_comment_fix BEFORE INSERT ON comment_fix_requests
                              BEGIN SELECT RAISE(ABORT, 'test enqueue failure'); END""")
    editor.request("POST", path, 500, json=data, headers={"If-Match": old})
    assert data["text"] not in (editor.directory / "backend.log").read_text()
    assert project.get(PINS).json() == []
    assert project.get().headers["etag"] == old
    with sqlite3.connect(editor.directory / "db.sqlite3") as connection:
        connection.execute("DROP TRIGGER fail_comment_fix")
        assert connection.execute("SELECT count(*) FROM comment_messages").fetchone() == (0,)

    def submit():
        return editor.request("POST", path, 201, json=data, headers={"If-Match": old})

    with ThreadPoolExecutor(max_workers=2) as pool:
        one, two = pool.submit(submit), pool.submit(submit)
        submitted, repeated = one.result(), two.result()
    assert submitted.json() == repeated.json()
    assert submitted.headers["etag"] == repeated.headers["etag"] != old
    saved = submitted.json()
    pin = saved["pin"]["id"]
    request = saved["request"]
    assert request["status"] == "queued" and request["message_id"] == saved["message"]["id"]
    assert project.get(pin_thread(pin)).json()["requests"] == [request]
    assert len(project.get(PINS).json()) == 1
    editor.request(
        "POST", path, 409, json={**data, "mode": "add_message"}, headers={"If-Match": old}
    )
    project.mutate(
        "POST", pin_thread(pin), 409, json={k: v for k, v in data.items() if k != "position"}
    )
    project.mutate("DELETE", f"{PINS}/{pin}", 409)
    assert editor.request("GET", dispatch(other) + "/requests", headers=keys["other"]).json() == []

    followup = note("Another explicit fix", mode="start_fixing_now")
    appended = project.mutate("POST", pin_thread(pin), 201, json=followup).json()
    assert appended["request"]["message_id"] == appended["message"]["id"]
    assert [m["text"] for m in project.get(pin_thread(pin)).json()["messages"]] == [
        "Fix only this pin",
        "Another explicit fix",
    ]
    assert editor.request("GET", dispatch(project) + "/requests", headers=keys["one"]).json() == [
        request["id"],
        appended["request"]["id"],
    ]


def test_receiver_restart_exclusive_claim_and_idempotent_thread_outcome(editor):
    project, other = editor.project(), editor.project()
    base, cross = dispatch(project), dispatch(other)
    first = note("Original instruction", position=[1, 2, 3], mode="start_fixing_now")
    created = project.mutate(
        "POST",
        PINS + "/thread",
        201,
        json=first,
    ).json()
    request_id, pin = created["request"]["id"], created["pin"]["id"]
    project.mutate("PATCH", f"{PINS}/{pin}", json={"text": "Edited after submit"})
    editor.request("GET", base + "/requests", 401)
    keys = receiver_keys(editor, project, other)
    path = base + f"/requests/{request_id}"
    editor.request("GET", base + "/requests", 401, auth=False)
    editor.request("GET", base + "/requests", 403, headers=keys["other"])
    cross_request = cross + f"/requests/{request_id}"
    editor.request("GET", cross_request, 404, headers=keys["other"])
    editor.request(
        "POST",
        cross_request + "/claim",
        404,
        headers=keys["other"],
        json={"claim_id": str(uuid4())},
    )
    editor.request("POST", project.path + "/scene-objects", 401, headers=keys["one"])

    claims = {name: {"claim_id": str(uuid4())} for name in ("one", "two")}
    with (
        receiver_process(editor.url, base, keys["one"], claims["one"]) as a,
        receiver_process(editor.url, base, keys["two"], claims["two"]) as b,
    ):
        assert receive(a) == receive(b) == [request_id]
        a.send(request_id)
        b.send(request_id)
        responses = {"one": receive(a), "two": receive(b)}
        assert sorted(status for status, _ in responses.values()) == [200, 409]
        owner = next(name for name, (status, _) in responses.items() if status == 200)
        loser = next(name for name in responses if name != owner)
        granted = responses[owner][1]
        assert granted["execute"] is True
        assert granted["work"]["submitted_text"] == "Original instruction"
        assert granted["work"]["pin"]["position"] == [1, 2, 3]
        editor.request("GET", path, 404, headers=keys[loser])
        editor.request(
            "POST", path + "/claim", 409, headers=keys[owner], json={"claim_id": str(uuid4())}
        )

        # With the winning receiver paused, recovery after API restart may inspect and
        # acknowledge the claim but must never grant a second execution.
        editor.stop()
        editor.start()
        assert editor.request("GET", base + "/requests", headers=keys[loser]).json() == []
        work = editor.request("GET", path, headers=keys[owner]).json()
        assert work["request"]["status"] == "claimed"
        assert work["claim_id"] == claims[owner]["claim_id"]
        replay = editor.request("POST", path + "/claim", headers=keys[owner], json=claims[owner])
        assert replay.json()["execute"] is False
        progress = claims[owner] | {
            "event_id": str(uuid4()),
            "status": "progress",
            "text": "Inspecting",
        }
        editor.request("POST", path + "/events", 409, json=progress, headers=keys[loser])
        result = claims[owner] | {"event_id": str(uuid4()), "status": "succeeded", "text": "Done"}
        winner = {"one": a, "two": b}[owner]
        winner.send([progress, progress, result])
        initial, repeated, reported = receive(winner)
        assert initial == repeated and initial["status"] == "claimed"
    assert reported["status"] == "succeeded"
    editor.stop()
    editor.start()
    assert (
        editor.request("POST", path + "/events", json=result, headers=keys[owner]).json()
        == reported
    )
    editor.request(
        "POST", path + "/events", 409, json=result | {"text": "Different"}, headers=keys[owner]
    )
    editor.request(
        "POST",
        path + "/events",
        409,
        json=progress | {"event_id": str(uuid4())},
        headers=keys[owner],
    )
    thread = project.get(pin_thread(pin)).json()
    assert thread["requests"] == [reported]
    assert [(m["kind"], m["text"]) for m in thread["messages"]] == [
        ("comment", "Edited after submit"),
        ("progress", "Inspecting"),
        ("result", "Done"),
    ]
    assert project.get("/scene-objects").json() == []
    project.mutate("DELETE", f"{PINS}/{pin}", 204)
    editor.request("GET", path, 404, headers=keys[owner])
    editor.request("GET", project.path + pin_thread(pin), 404)
    project.mutate("POST", PINS + "/thread", 404, json=first)
