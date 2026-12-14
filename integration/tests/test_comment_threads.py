"""Per-pin storage and the restricted receiver protocol, over real loopback HTTP."""

import hashlib
import json
import secrets
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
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
                client.post(
                    path + ("/disposition" if "disposition" in event else "/events"), json=event
                )
                .raise_for_status()
                .json()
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
        result = claims[owner] | {
            "event_id": str(uuid4()),
            "disposition": "stop",
            "observed_operation_id": None,
            "text": "Stopped",
        }
        winner = {"one": a, "two": b}[owner]
        winner.send([progress, progress, result])
        initial, repeated, reported = receive(winner)
        assert initial == repeated and initial["status"] == "claimed"
    assert reported["status"] == "failed"
    editor.stop()
    editor.start()
    assert (
        editor.request("POST", path + "/disposition", json=result, headers=keys[owner]).json()
        == reported
    )
    editor.request(
        "POST", path + "/disposition", 409, json=result | {"text": "Different"}, headers=keys[owner]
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
        ("result", "Stopped"),
    ]
    assert project.get("/scene-objects").json() == []
    project.mutate("DELETE", f"{PINS}/{pin}", 204)
    editor.request("GET", path, 404, headers=keys[owner])
    editor.request("GET", project.path + pin_thread(pin), 404)
    project.mutate("POST", PINS + "/thread", 404, json=first)


def queue_fix(project):
    result = project.mutate(
        "POST",
        PINS + "/thread",
        201,
        json=note("Rename this object", position=[1, 2, 3], mode="start_fixing_now"),
    ).json()
    path = dispatch(project) + f"/requests/{result['request']['id']}"
    return path, result


def test_dropped_claim_is_findable_and_can_be_stopped_without_a_new_grant(editor):
    project, other = editor.project(), editor.project()
    keys = receiver_keys(editor, project, other)
    path, saved = queue_fix(project)
    claim = {"claim_id": str(uuid4())}
    # Commit the claim, then lose the body (including the execution token).
    editor.request("POST", path + "/claim", headers=keys["one"], json=claim)
    editor.stop()
    editor.start()
    base = dispatch(project)
    assert editor.request("GET", base + "/requests", headers=keys["one"]).json() == []
    assert editor.request("GET", base + "/held", headers=keys["one"]).json() == [
        saved["request"]["id"]
    ]
    assert editor.request("GET", base + "/held", headers=keys["two"]).json() == []
    editor.request("GET", base + "/held", 403, headers=keys["other"])
    work = editor.request("GET", path, headers=keys["one"]).json()
    assert work["claim_id"] == claim["claim_id"] and work["operation"] is None
    assert "execution_token" not in work
    repeated = editor.request("POST", path + "/claim", headers=keys["one"], json=claim).json()
    assert repeated["execute"] is False and repeated.get("execution_token") is None
    stop = claim | {
        "event_id": str(uuid4()),
        "disposition": "stop",
        "observed_operation_id": None,
        "text": "Stopped after lost claim response; no scene edit recorded.",
    }
    editor.request("POST", path + "/disposition", 409, headers=keys["two"], json=stop)
    close = editor.request("POST", path + "/disposition", headers=keys["one"], json=stop).json()
    assert close["status"] == "failed"
    assert (
        editor.request("POST", path + "/disposition", headers=keys["one"], json=stop).json()
        == close
    )
    assert editor.request("GET", base + "/held", headers=keys["one"]).json() == []
    assert editor.request("GET", base + "/requests", headers=keys["one"]).json() == []
    thread = project.get(pin_thread(saved["pin"]["id"])).json()
    assert len(thread["messages"]) == 2
    assert thread["messages"][-1]["reply_to_message_id"] == saved["message"]["id"]
    assert thread["messages"][-1]["text"] == stop["text"]


def test_claim_bound_rename_receipt_recovers_after_restart_and_posts_to_origin(editor):
    project, other = editor.project(), editor.project()
    keys = receiver_keys(editor, project, other)
    cube = {"primitive": '{"type":"cube"}'}
    obj = project.mutate("POST", "/scene-objects", 201, json=cube).json()
    untouched = project.mutate("POST", "/scene-objects", 201, json=cube).json()
    foreign = other.mutate("POST", "/scene-objects", 201, json=cube).json()
    path, original = queue_fix(project)
    later_path, later = queue_fix(project)
    claim = {"claim_id": str(uuid4())}
    executed = editor.request("POST", path + "/claim", headers=keys["one"], json=claim).json()
    assert executed["execute"] is True
    revision = project.get("/scene-objects").headers["etag"]
    operation_id = str(uuid4())
    body = claim | {
        "operation_id": operation_id,
        "operation": "rename_scene_object",
        "object_id": obj["id"],
        "name": "Corrected",
    }
    headers = keys["one"] | {
        "If-Match": revision,
        "X-Comment-Fix-Grant": executed["execution_token"],
    }
    editor.request(
        "POST",
        path + "/operation",
        428,
        headers={k: v for k, v in headers.items() if k != "If-Match"},
        json=body,
    )
    editor.request("POST", path + "/operation", 401, headers={"If-Match": revision}, json=body)
    editor.request(
        "POST", path + "/operation", 409, headers=keys["one"] | {"If-Match": revision}, json=body
    )
    editor.request("POST", path + "/operation", 409, headers=headers | keys["two"], json=body)
    editor.request(
        "POST", path + "/operation", 409, headers=headers, json=body | {"claim_id": str(uuid4())}
    )
    editor.request("POST", later_path + "/operation", 409, headers=headers, json=body)
    editor.request(
        "POST", path + "/operation", 404, headers=headers, json=body | {"object_id": foreign["id"]}
    )
    editor.request(
        "POST", path + "/operation", 409, headers=headers | {"If-Match": '"0"'}, json=body
    )
    editor.request(
        "POST", path + "/operation", 422, headers=headers, json=body | {"operation": "delete"}
    )
    editor.request(
        "POST", path + "/operation", 422, headers=headers, json=body | {"visible": False}
    )
    assert project.get().headers["etag"] == revision

    # Force receipt insertion to fail: neither the scene mutation nor its revision can survive.
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection, connection:
        connection.execute("""CREATE TRIGGER fail_operation BEFORE INSERT ON comment_fix_operations
                              BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END""")
    editor.request(
        "POST",
        path + "/operation",
        500,
        headers=headers,
        json=body | {"name": "Private failed edit sentinel"},
    )
    assert "Private failed edit sentinel" not in (editor.directory / "backend.log").read_text()
    assert project.get("/scene-objects").json() == [obj, untouched]
    assert project.get().headers["etag"] == revision
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as connection, connection:
        connection.execute("DROP TRIGGER fail_operation")

    # Simulate lost success: do not use its response to determine whether the write happened.
    editor.request("POST", path + "/operation", headers=headers, json=body)
    editor.stop()
    editor.start()
    actual = project.get("/scene-objects")
    assert actual.json() == [obj | {"name": "Corrected"}, untouched]
    assert other.get("/scene-objects").json() == [foreign]
    receipt = editor.request("GET", path, headers=keys["one"]).json()["operation"]
    assert receipt == {
        "operation_id": operation_id,
        "operation": "rename_scene_object",
        "object_id": obj["id"],
        "before_name": obj["name"],
        "name": "Corrected",
        "revision": int(actual.headers["etag"].strip('"')),
    }
    assert editor.request("POST", path + "/operation", headers=headers, json=body).json() == receipt
    editor.request(
        "POST", path + "/operation", 409, headers=headers, json=body | {"name": "Conflicting"}
    )
    editor.request(
        "POST",
        path + "/operation",
        409,
        headers=headers,
        json=body | {"operation_id": str(uuid4())},
    )
    assert project.get().headers["etag"] == actual.headers["etag"]
    result = claim | {
        "event_id": str(uuid4()),
        "disposition": "confirm_applied",
        "observed_operation_id": operation_id,
        "text": "Verified scene rename.",
    }
    editor.request(
        "POST",
        path + "/disposition",
        409,
        headers=keys["one"],
        json=result | {"observed_operation_id": None},
    )
    report = editor.request("POST", path + "/disposition", headers=keys["one"], json=result).json()
    assert report["status"] == "succeeded"
    thread = project.get(pin_thread(original["pin"]["id"])).json()
    assert thread["requests"] == [report]
    assert len(thread["messages"]) == 2
    assert thread["messages"][-1]["reply_to_message_id"] == original["message"]["id"]
    assert thread["messages"][-1]["text"] == result["text"]
    assert len(project.get(pin_thread(later["pin"]["id"])).json()["messages"]) == 1


def test_pending_fixes_block_project_reset_and_delete_until_disposed(editor):
    project, other = editor.project(), editor.project()
    keys = receiver_keys(editor, project, other)
    path, saved = queue_fix(project)
    anchor = project.anchor()
    obj = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()

    def assert_blocked():
        snapshot = project.get()
        reset = project.mutate("POST", "/reset", 409)
        delete = project.mutate("DELETE", expected=409)
        assert all("fix request" in response.json()["detail"] for response in (reset, delete))
        assert project.get().headers["etag"] == snapshot.headers["etag"]
        assert project.get("/anchors").json() == [anchor]
        assert (
            project.get(pin_thread(saved["pin"]["id"])).json()["requests"][0]["id"]
            == saved["request"]["id"]
        )

    assert_blocked()
    claim = {"claim_id": str(uuid4())}
    grant = editor.request("POST", path + "/claim", headers=keys["one"], json=claim).json()
    assert_blocked()
    rename = claim | {
        "operation_id": str(uuid4()),
        "operation": "rename_scene_object",
        "object_id": obj["id"],
        "name": "An edit before stopping",
    }
    headers = keys["one"] | {
        "If-Match": project.get().headers["etag"],
        "X-Comment-Fix-Grant": grant["execution_token"],
    }
    editor.request("POST", path + "/operation", headers=headers, json=rename)
    stop = claim | {
        "event_id": str(uuid4()),
        "disposition": "stop",
        "observed_operation_id": rename["operation_id"],
        "text": "Stopped after recording the edit; the rename remains in the scene.",
    }
    editor.request(
        "POST",
        path + "/disposition",
        409,
        headers=keys["one"],
        json=stop | {"observed_operation_id": None},
    )
    assert (
        editor.request("POST", path + "/disposition", headers=keys["one"], json=stop).json()[
            "status"
        ]
        == "failed"
    )
    assert project.get("/scene-objects").json() == [obj | {"name": rename["name"]}]
    project.mutate("POST", "/reset")
    assert project.get("/anchors").json() == []
    assert project.get(PINS).json() == []
    project.mutate("DELETE", expected=204)
    editor.request("GET", project.path, 404)
