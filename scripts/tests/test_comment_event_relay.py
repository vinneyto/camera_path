import hashlib
import hmac
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from sys import path
from uuid import uuid4

import httpx
import pytest

path.insert(0, str(Path(__file__).resolve().parents[1]))
from comment_event_relay import Event, Inbox, current_ms, receive
from run_comment_event_relay import (
    Context,
    SocketServer,
    fetch,
    handler_type,
    process_one,
)

SECRET = bytes(range(32))
NOW = 1_800_000_000_000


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


def test_scope_freshness_and_deduplication(tmp_path):
    project = str(uuid4())
    db = Inbox(tmp_path / "inbox.sqlite3", project)
    pending = event(project)
    assert receive(db, SECRET, *delivery(pending), now_ms=NOW) == 204  # Off; no work.
    db.bind("owner-session", now_ms=NOW + 100)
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


def test_disable_fences_unclaimed_events(tmp_path):
    project = str(uuid4())
    db = Inbox(tmp_path / "inbox.sqlite3", project)
    db.bind("old-session", now_ms=NOW)
    item = event(project)
    assert receive(db, SECRET, *delivery(item, NOW + 1), now_ms=NOW + 1) == 204
    old = db.next_pending(NOW + 1)
    assert old is not None
    db.disable()
    assert db.claim(old) is None
    db.bind("new-session", now_ms=NOW + 2)
    assert receive(db, SECRET, *delivery(item, NOW + 1), now_ms=NOW + 2) == 204
    assert db.next_pending(NOW + 2) is None
    assert db.status()["session_id"] == "new-session"


def test_retries_only_pre_admission(tmp_path):
    project = str(uuid4())
    db = Inbox(tmp_path / "inbox.sqlite3", project)
    db.bind("owner-session", now_ms=NOW)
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


def test_real_unix_http_admission_and_authorized_exact_reads(tmp_path):
    project = str(uuid4())
    inbox = Inbox(tmp_path / "inbox.sqlite3", project)
    now = current_ms()
    inbox.bind("webui-test-session", now_ms=now)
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
    assert admitted == [("webui-test-session", item, Context(message, image), now)]
    assert reads == [expected, expected + "/annotation"]


def test_disable_after_read_prevents_admission(tmp_path):
    project = str(uuid4())
    inbox = Inbox(tmp_path / "inbox.sqlite3", project)
    now = current_ms()
    inbox.bind("target-session", now_ms=now)
    item = event(project)
    assert receive(inbox, SECRET, *delivery(item, now, now), now_ms=now) == 204

    def read(_):
        inbox.disable()
        return Context({"id": item.message_id, "text": "Check the backup time"}, None)

    def admit(*_):
        pytest.fail("A disabled binding must not admit new work")

    assert process_one(inbox, read, admit)
    assert inbox.status()["discarded"] == 1
