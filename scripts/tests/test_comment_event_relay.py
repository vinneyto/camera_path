import hashlib
import hmac
import json
import os
import socket
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from sys import path
from uuid import uuid4

import httpx
import pytest

path.insert(0, str(Path(__file__).resolve().parents[1]))
from comment_event_relay import Control, Event, Inbox, current_ms, receive
from run_comment_event_relay import (
    Context,
    SocketServer,
    control_handler,
    fetch,
    handler_type,
    listener,
    process_one,
)

SECRET = bytes(range(32))
NOW = 1_800_000_000_000


def control(inbox, op, **fields):
    return inbox.control(Control(op=op, project_id=inbox.project_id, **fields))


@pytest.fixture
def bind(monkeypatch):
    def run(inbox, session_id, *, now_ms):
        generation = uuid4().hex
        with monkeypatch.context() as patch:
            patch.setattr("comment_event_relay.current_ms", lambda: now_ms)
            result = control(
                inbox,
                "enable",
                session_id=session_id,
                generation=generation,
                expected=inbox.status()["control_revision"],
            )
        assert result["status"]["enabled_since_ms"] == now_ms
        return generation

    return run


def disable(inbox):
    state = inbox.status()
    return control(
        inbox,
        "disable",
        generation=state["generation"],
        expected=state["control_revision"],
    )


def event(project):
    return Event(
        type="comment.message.created",
        version=1,
        event_id=str(uuid4()),
        project_id=project,
        pin_id=str(uuid4()),
        message_id=str(uuid4()),
        project_revision=3,
        has_annotation=False,
    )


def delivery(item, created=NOW, attempt=NOW, key=SECRET):
    body = json.dumps(item.model_dump()).encode()
    stamp = str(attempt // 1000)
    prefix = f"{stamp}.{created}.".encode()
    digest = hmac.new(key, prefix + body, hashlib.sha256).hexdigest()
    return body, {
        "X-Camera-Path-Timestamp": stamp,
        "X-Camera-Path-Event-Created-Ms": str(created),
        "X-Camera-Path-Signature": "v1=" + digest,
    }


def test_scope_freshness_and_deduplication(tmp_path, bind):
    project = str(uuid4())
    db = Inbox(tmp_path / "inbox.sqlite3", project)
    pending = event(project)
    assert receive(db, SECRET, *delivery(pending), now_ms=NOW) == 204  # Off; no work.
    bind(db, "owner-session", now_ms=NOW + 99)
    assert (
        receive(db, SECRET, *delivery(pending, attempt=NOW + 100), now_ms=NOW + 100)
        == 204
    )
    assert db.next_pending(NOW + 100) is None
    assert (
        receive(db, SECRET, *delivery(event(str(uuid4())), NOW + 100), now_ms=NOW + 100)
        == 204
    )
    assert (
        receive(
            db,
            SECRET,
            *delivery(event(project), NOW + 100, key=b"x" * 32),
            now_ms=NOW + 100,
        )
        == 401
    )
    assert (
        receive(db, SECRET, *delivery(event(project), NOW + 100), now_ms=NOW + 301_000)
        == 401
    )
    assert db.next_pending(NOW + 100) is None
    # An event in the same millisecond as the switch cannot be proven newer.
    assert (
        receive(db, SECRET, *delivery(event(project), NOW + 99), now_ms=NOW + 100)
        == 204
    )
    assert db.next_pending(NOW + 100) is None
    good = event(project)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert (
            list(
                pool.map(
                    lambda _: receive(
                        db, SECRET, *delivery(good, NOW + 100), now_ms=NOW + 100
                    ),
                    range(6),
                )
            )
            == [204] * 6
        )
    row = db.next_pending(NOW + 100)
    assert row is not None
    assert row.event == good
    assert db.claim(row) == "owner-session"
    assert db.claim(row) is None
    restarted = Inbox(tmp_path / "inbox.sqlite3", project)
    assert (
        receive(restarted, SECRET, *delivery(good, NOW + 100), now_ms=NOW + 100) == 204
    )
    assert restarted.next_pending(NOW + 100) is None
    assert restarted.status()["claimed"] == 1
    restarted.complete(row)
    assert restarted.status()["completed"] == 1


def test_disable_fences_unclaimed_events(tmp_path, bind):
    project = str(uuid4())
    db = Inbox(tmp_path / "inbox.sqlite3", project)
    bind(db, "old-session", now_ms=NOW)
    item = event(project)
    assert receive(db, SECRET, *delivery(item, NOW + 1), now_ms=NOW + 1) == 204
    old = db.next_pending(NOW + 1)
    assert old is not None
    disable(db)
    assert db.claim(old) is None
    bind(db, "new-session", now_ms=NOW + 2)
    assert receive(db, SECRET, *delivery(item, NOW + 1), now_ms=NOW + 2) == 204
    assert db.next_pending(NOW + 2) is None
    assert db.status()["session_id"] == "new-session"


def test_retries_only_pre_admission(tmp_path, bind):
    project = str(uuid4())
    db = Inbox(tmp_path / "inbox.sqlite3", project)
    bind(db, "owner-session", now_ms=NOW - 1)
    receive(db, SECRET, *delivery(event(project)), now_ms=NOW)
    row = db.next_pending(NOW)
    assert row is not None
    db.retry(row, NOW)
    assert db.next_pending(NOW) is None
    retry = db.next_pending(NOW + 100_000)
    assert retry is not None
    assert retry.event == row.event and retry.attempts == 1
    assert db.claim(retry) == "owner-session"
    db.uncertain(retry)
    assert db.next_pending(NOW + 100_000) is None
    assert db.status()["uncertain"] == 1


def test_strict_event_contract():
    fields = event(str(uuid4())).model_dump()
    with pytest.raises(ValueError):
        Event.model_validate({**fields, "text": "not routing metadata"})
    with pytest.raises(ValueError):
        Event.model_validate({**fields, "has_annotation": "false"})
    with pytest.raises(ValueError):
        Event.model_validate({**fields, "version": True})


def test_real_unix_http_admission_and_authorized_exact_reads(tmp_path, bind):
    project = str(uuid4())
    inbox = Inbox(tmp_path / "inbox.sqlite3", project)
    now = current_ms()
    generation = bind(inbox, "webui-test-session", now_ms=now - 1)
    item = event(project).model_copy(update={"has_annotation": True})
    message = {
        "id": item.message_id,
        "text": "Проверь время последней выгрузки.",
        "annotation": {"version": 1},
    }
    image = b"\x89PNG\r\n\x1a\nfixture"
    socket_path = tmp_path / "events.sock"
    with SocketServer(str(socket_path), handler_type(inbox, SECRET)) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            with httpx.Client(
                transport=httpx.HTTPTransport(uds=str(socket_path)),
                base_url="http://local",
            ) as sender:
                assert (
                    sender.post("/control", json={"op": "disable"}).status_code == 404
                )
                raw, headers = delivery(item, now, now)
                assert (
                    sender.post(
                        "/camera-path/events", content=raw, headers=headers
                    ).status_code
                    == 204
                )
                assert (
                    sender.post(
                        "/camera-path/events", content=raw, headers=headers
                    ).status_code
                    == 204
                )
        finally:
            server.shutdown()
            thread.join(timeout=3)

    reads = []
    expected = f"/internal/comment-events/{item.event_id}"

    def api_read(request):
        assert request.headers["Authorization"] == "Bearer different-read-secret"
        reads.append(request.url.path)
        if request.url.path == expected:
            return httpx.Response(
                200, json={"event": item.model_dump(), "message": message}
            )
        assert request.url.path == expected + "/annotation"
        return httpx.Response(200, content=image)

    admitted = []
    with httpx.Client(
        transport=httpx.MockTransport(api_read),
        base_url="http://127.0.0.1",
        headers={"Authorization": "Bearer different-read-secret"},
    ) as source:
        assert process_one(
            inbox,
            lambda event: fetch(source, event),
            lambda *args: admitted.append(args),
        )
        assert not process_one(
            inbox,
            lambda event: fetch(source, event),
            lambda *args: admitted.append(args),
        )
    assert admitted == [
        ("webui-test-session", item, Context(message, image), now, generation)
    ]
    assert reads == [expected, expected + "/annotation"]


def test_disable_after_read_prevents_admission(tmp_path, bind):
    project = str(uuid4())
    inbox = Inbox(tmp_path / "inbox.sqlite3", project)
    now = current_ms()
    old = bind(inbox, "target-session", now_ms=now - 1)
    item = event(project)
    assert receive(inbox, SECRET, *delivery(item, now, now), now_ms=now) == 204

    def read(_):
        disable(inbox)
        assert bind(inbox, "target-session", now_ms=now) != old
        return Context({"id": item.message_id, "text": "Check the backup time"}, None)

    def admit(*_):
        pytest.fail("A disabled binding must not admit new work")

    assert process_one(inbox, read, admit)
    assert inbox.status()["discarded"] == 1


def test_control_wire_and_stale_mutations(tmp_path):
    project = str(uuid4())
    location = tmp_path / "inbox.sqlite3"
    inbox = Inbox(location, project)
    with tempfile.TemporaryDirectory(
        prefix="crc-", dir=os.environ.get("TMPDIR")
    ) as root:
        address = Path(root) / "control.sock"

        def rpc(op, **fields):
            with socket.socket(socket.AF_UNIX) as channel:
                channel.settimeout(4)
                channel.connect(str(address))
                channel.sendall(
                    json.dumps({"op": op, "project_id": project, **fields}).encode()
                    + b"\n"
                )
                with channel.makefile("rb") as reply:
                    return json.loads(reply.readline())

        with listener(address, control_handler(inbox)):
            assert address.stat().st_mode & 0o777 == 0o600
            assert rpc("status", project_id=str(uuid4())) == {"error": "wrong_project"}
            assert rpc("status", path="/tmp/not-a-control-field") == {
                "error": "invalid_request"
            }
            assert rpc("enable", session_id="fixture") == {"error": "invalid_request"}
            before = rpc("status")["status"]
            old = {"generation": uuid4().hex, "expected": before["control_revision"]}
            assert rpc("disable", **old)["status"]["generation"] is None
            # A timed-out enable has not arrived yet. Off->off disable still invalidates it.
            assert rpc("enable", session_id="fixture", **old) == {"error": "conflict"}
            new = {
                "generation": uuid4().hex,
                "expected": rpc("status")["status"]["control_revision"],
            }
            with ThreadPoolExecutor(max_workers=2) as pool:
                outcomes = list(
                    pool.map(
                        lambda _: rpc("enable", session_id="one-session", **new),
                        range(2),
                    )
                )
            assert sum("status" in reply for reply in outcomes) == 1
            assert {"error": "conflict"} in outcomes
            enabled = rpc("status")["status"]
            assert rpc("disable", **old) == {"error": "conflict"}
            assert rpc(
                "disable", **{**old, "expected": enabled["control_revision"]}
            ) == {"error": "conflict"}
        reopened = Inbox(location, project)
        with listener(address, control_handler(reopened)):
            assert rpc("status")["status"] == enabled
            assert rpc("enable", session_id="fixture", **old) == {"error": "conflict"}


def test_restart_separates_pending_from_uncertain(tmp_path, bind):
    project = str(uuid4())
    location = tmp_path / "inbox.sqlite3"
    inbox = Inbox(location, project)
    bind(inbox, "bound-session", now_ms=NOW - 1)
    lost, pending = event(project), event(project)
    assert inbox.enqueue(lost, NOW, NOW)
    row = inbox.next_pending(NOW)
    assert row is not None and inbox.claim(row) == "bound-session"
    assert inbox.enqueue(pending, NOW, NOW)
    reopened = Inbox(location, project)
    reopened.recover_claimed()
    counts = reopened.status()
    assert (counts["pending"], counts["claimed"], counts["uncertain"]) == (1, 0, 1)
    queued = reopened.next_pending(NOW)
    assert queued is not None and queued.event == pending
    assert reopened.enqueue(lost, NOW, NOW)
    disable(reopened)
    assert reopened.status()["discarded"] == reopened.status()["uncertain"] == 1


def test_upgrade_closes_legacy_binding_without_replaying(tmp_path, bind):
    project = str(uuid4())
    location = tmp_path / "inbox.sqlite3"
    old = Inbox(location, project)
    bind(old, "legacy-session", now_ms=NOW - 1)
    assert old.enqueue(event(project), NOW, NOW)
    with old.transaction() as connection:
        connection.execute("ALTER TABLE binding DROP COLUMN control_revision")
    migrated = Inbox(location, project)
    assert migrated.status()["session_id"] is None
    assert migrated.status()["discarded"] == 1
    assert migrated.next_pending(NOW) is None
