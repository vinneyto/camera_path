"""Exercise the Gateway admission boundary with the real relay and socket client."""

import asyncio
import contextvars
import json
import os
import socketserver
import sqlite3
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from uuid import uuid4

import pytest
import test_comment_event_relay as relay_fixtures
import test_comment_gateway_adapter as gateway_fixtures
from comment_event_relay import MAX_READ_ATTEMPTS, Inbox
from run_comment_event_relay import Context, process_one, send_to_bridge
from test_comment_event_relay import NOW, disable, event

bind = relay_fixtures.bind
bridge_module = gateway_fixtures.bridge_module
adapter_module = gateway_fixtures.adapter_module

SUBMIT = Path(__file__).resolve().parents[1] / "hermes_comment_bridge/submit-card"
PRECLAIM_FULL = {
    "ok": False,
    "phase": "gateway_preclaim",
    "error": "camera_path_gateway_unavailable_or_full",
}
QUEUED = {"ok": True, "phase": "gateway_claimed", "status": "queued"}


def next_event(item, revision):
    return item.model_copy(
        update={
            "project_revision": revision,
            "event_id": str(uuid4()),
            "message_id": str(uuid4()),
        }
    )


def read_context(item):
    return Context({"id": item.message_id, "text": "Synthetic comment"}, None)


def test_older_private_read_backoff_blocks_only_its_pin(tmp_path, bind, monkeypatch):
    inbox = Inbox(tmp_path / "inbox.sqlite3", str(uuid4()))
    bind(inbox, "owner-session", now_ms=NOW - 1)
    early = event(inbox.project_id)
    later = next_event(early, early.project_revision + 1)
    independent = event(inbox.project_id)
    # Reverse both arrival and creation times to make commit revision the only order signal.
    for item, ms in [(later, NOW), (early, NOW + 1)]:
        assert inbox.enqueue(item, ms, ms)
    clock = [NOW + 1]
    monkeypatch.setattr("run_comment_event_relay.current_ms", lambda: clock[0])
    fail_first = [True]
    seen = []

    def read(item):
        if item == early and fail_first and fail_first.pop():
            raise ValueError("temporary private read failure")
        return read_context(item)

    def admit(_session, item, *_):
        seen.append(item)

    assert process_one(inbox, read, admit) and not seen
    assert inbox.enqueue(independent, NOW + 1, NOW + 1)
    assert process_one(inbox, read, admit) and seen == [independent]
    assert not process_one(inbox, read, admit)
    clock[0] += 2000
    assert process_one(inbox, read, admit)
    assert process_one(inbox, read, admit)
    assert seen == [independent, early, later]


def test_late_old_event_is_discarded_after_possible_newer_effect_across_restart(tmp_path, bind):
    path = tmp_path / "inbox.sqlite3"
    inbox = Inbox(path, str(uuid4()))
    bind(inbox, "owner-session", now_ms=NOW - 1)
    early = event(inbox.project_id)
    later = next_event(early, early.project_revision + 1)
    assert inbox.enqueue(later, NOW, NOW)
    row = inbox.next_pending(NOW)
    assert row is not None and row.event == later and inbox.claim(row)
    # Newer is in transport; simulate a lost response and crash before any local outcome.
    assert inbox.enqueue(early, NOW, NOW)
    restarted = Inbox(path, inbox.project_id)
    restarted.recover_claimed()
    assert restarted.next_pending(NOW) is None
    assert restarted.status()["discarded"] == 1
    assert restarted.status()["uncertain"] == 1
    latest_old_arrival = next_event(early, early.project_revision - 1)
    assert restarted.enqueue(latest_old_arrival, NOW, NOW)
    assert restarted.next_pending(NOW) is None
    assert restarted.status()["discarded"] == 2


def test_newly_received_older_event_fences_newer_after_private_read(tmp_path, bind, monkeypatch):
    inbox = Inbox(tmp_path / "inbox.sqlite3", str(uuid4()))
    bind(inbox, "owner-session", now_ms=NOW - 1)
    early = event(inbox.project_id)
    later = next_event(early, early.project_revision + 1)
    assert inbox.enqueue(later, NOW, NOW)
    monkeypatch.setattr("run_comment_event_relay.current_ms", lambda: NOW)

    def read(item):
        if item == later:
            assert inbox.enqueue(early, NOW, NOW)
        return read_context(item)

    seen = []
    for _ in range(3):
        assert process_one(inbox, read, lambda _s, item, *_: seen.append(item))
    assert seen == [early, later]


@pytest.fixture
def bridge_server(monkeypatch):
    with tempfile.TemporaryDirectory(prefix="cpa-", dir=os.environ.get("TMPDIR")) as root:
        address = Path(root) / "bridge.sock"
        offers = []
        answers = []

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                offers.append(json.loads(self.rfile.read()))
                answer = answers.pop(0)
                if callable(answer):
                    answer = answer(offers[-1])
                if answer is not None:
                    raw = (
                        answer if isinstance(answer, bytes) else json.dumps(answer).encode() + b"\n"
                    )
                    self.wfile.write(raw)

        with socketserver.UnixStreamServer(str(address), Handler) as server:
            address.chmod(0o600)
            monkeypatch.setenv("CP321_HERMES_SOCKET", str(address))
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
            thread.start()
            try:
                yield offers, answers
            finally:
                server.shutdown()
                thread.join(timeout=3)


@pytest.fixture
def relay(tmp_path, bind, monkeypatch):
    inbox = Inbox(tmp_path / "inbox.sqlite3", str(uuid4()))
    bind(inbox, "owner-session", now_ms=NOW - 1)
    clock = [NOW]
    monkeypatch.setattr("run_comment_event_relay.current_ms", lambda: clock[0])

    def process():
        return process_one(inbox, read_context, lambda *args: send_to_bridge(SUBMIT, *args))

    return inbox, clock, process


@pytest.mark.parametrize("refusal", [PRECLAIM_FULL, {"ok": False, "error": "gateway_unavailable"}])
def test_preclaim_refusal_is_retried_without_same_pin_overtake(bridge_server, relay, refusal):
    inbox, clock, process = relay
    offers, answers = bridge_server
    first = event(inbox.project_id)
    follow = next_event(first, first.project_revision + 1)
    for item in (first, follow):
        assert inbox.enqueue(item, NOW, NOW)
    answers.extend([refusal, QUEUED, QUEUED])
    assert process()
    assert not process()  # Backoff holds the later message even though it is already due.
    assert inbox.status()["pending"] == 2 and inbox.status()["uncertain"] == 0
    clock[0] += 2000
    assert process() and process() and not process()
    assert [offer["event"]["event_id"] for offer in offers] == [
        first.event_id,
        first.event_id,
        follow.event_id,
    ]
    assert inbox.status()["gateway_admitted"] == 2
    assert inbox.status()["legacy_completed"] == 0


@pytest.mark.parametrize(
    "answer",
    [
        None,  # Wire closes without a response: a claim could already exist.
        {"ok": False, "error": "camera_path_admission_unconfirmed"},
        {"ok": False, "phase": "gateway_preclaim", "error": "other_error"},
        {**PRECLAIM_FULL, "extra": True},
        json.dumps(PRECLAIM_FULL).encode(),  # Truncated frame (missing LF).
        (
            b'{"ok":true,"ok":false,"phase":"gateway_preclaim",'
            b'"error":"camera_path_gateway_unavailable_or_full"}\n'
        ),
    ],
)
def test_ambiguous_socket_or_postclaim_outcome_never_retries(bridge_server, relay, answer):
    inbox, clock, process = relay
    offers, answers = bridge_server
    item = event(inbox.project_id)
    assert inbox.enqueue(item, NOW, NOW)
    answers.append(answer)
    assert process()
    clock[0] += 10**6
    assert not process()
    assert len(offers) == inbox.status()["uncertain"] == 1
    assert inbox.status()["gateway_admitted"] == 0


def test_gateway_stale_response_is_discard_not_admission(bridge_server, relay):
    inbox, clock, process = relay
    offers, answers = bridge_server
    item = event(inbox.project_id)
    assert inbox.enqueue(item, NOW, NOW)
    answers.append({"ok": True, "phase": "gateway_preclaim", "status": "discarded"})
    assert process()
    clock[0] += 10**6
    assert not process()
    assert len(offers) == inbox.status()["discarded"] == 1
    assert inbox.status()["gateway_admitted"] == inbox.status()["uncertain"] == 0


def test_relay_cli_phases_do_not_change_legacy_status(tmp_path, relay, bridge_server):
    inbox, _, process = relay
    _, answers = bridge_server
    assert inbox.enqueue(event(inbox.project_id), NOW, NOW)
    answers.append(QUEUED)
    assert process()
    settings = tmp_path / "relay.json"
    settings.write_text(
        json.dumps(
            {
                "project_id": inbox.project_id,
                "camera_path_url": "http://127.0.0.1:1",
                "signing_secret": "a" * 32,
                "read_secret": "b" * 32,
                "bridge_executable": str(SUBMIT),
            }
        )
    )
    settings.chmod(0o600)
    command = [
        sys.executable,
        "-B",
        SUBMIT.parents[1] / "run_comment_event_relay.py",
        "--state-dir",
        tmp_path,
        "--settings",
        settings,
        "status",
    ]
    old = json.loads(subprocess.check_output(command, timeout=10))
    assert old["completed"] == 1 and "gateway_admitted" not in old
    detailed = json.loads(subprocess.check_output([*command, "--phases"], timeout=10))
    assert detailed == {**old, "gateway_admitted": 1, "legacy_completed": 0}


def test_disable_between_proven_refusal_and_retry_never_requeues(bridge_server, relay):
    inbox, clock, process = relay
    offers, answers = bridge_server
    item = event(inbox.project_id)
    assert inbox.enqueue(item, NOW, NOW)

    def owner_disables(_):
        disable(inbox)
        return PRECLAIM_FULL

    answers.append(owner_disables)
    assert process()
    clock[0] += 10**6
    assert not process()
    assert len(offers) == inbox.status()["discarded"] == 1
    assert inbox.status()["pending"] == inbox.status()["claimed"] == 0


def test_proven_refusal_retry_budget_is_bounded(bridge_server, relay):
    inbox, clock, process = relay
    offers, answers = bridge_server
    first = event(inbox.project_id)
    follow = next_event(first, first.project_revision + 1)
    for item in (first, follow):
        assert inbox.enqueue(item, NOW, NOW)
    answers.extend([PRECLAIM_FULL] * MAX_READ_ATTEMPTS + [QUEUED])
    for _ in range(MAX_READ_ATTEMPTS):
        assert process()
        clock[0] += 60_000
    assert inbox.status()["failed"] == 1
    assert process() and not process()
    assert [offer["event"]["event_id"] for offer in offers] == [
        first.event_id
    ] * MAX_READ_ATTEMPTS + [follow.event_id]


@pytest.mark.parametrize("status", ["queued", "duplicate", "discarded"])
def test_legacy_client_exit_codes_do_not_change(bridge_server, status):
    offers, answers = bridge_server
    answers.append({"ok": True, "status": status})
    assert subprocess.run([SUBMIT], input=b"{}", check=False).returncode == 0
    answers.append({"ok": False, "error": "gateway_unavailable", "certain": True})
    assert subprocess.run([SUBMIT], input=b"{}", check=False).returncode == 1
    assert len(offers) == 2


def test_gateway_receipts_distinguish_admission_from_held_and_sdk_outcome(
    bridge_module,
    tmp_path,
    monkeypatch,
):
    m = adapter_module(bridge_module)
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry
    from gateway.platforms.event import ProcessingOutcome

    platform_registry.register(
        PlatformEntry(m.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )
    path = tmp_path / "claims.sqlite3"
    receipts = m.Receipts(path)
    bridge = bridge_module.Bridge(type("Ctx", (), {"get_config": lambda *_: "gateway"})())
    initial = event(str(uuid4()))
    old = next_event(initial, initial.project_revision - 1)
    newer = next_event(initial, initial.project_revision + 1)
    ready = asyncio.Event()
    release = asyncio.Event()

    def raw(item):
        return {
            "event": item.model_dump(),
            "message": read_context(item).message | {"_verified_publisher": "owner"},
            "annotation_png_base64": None,
        }

    class ThreadAPI:
        def thread(self, project, pin):
            assert (project, pin) == (newer.project_id, newer.pin_id)
            return {"pin": {"id": pin}, "messages": [raw(newer)["message"]]}

    async def drive():
        adapter = m.CameraPathAdapter(
            PlatformConfig(), bridge, ThreadAPI(), ("api", "key", "owner"), receipts
        )
        adapter.loop = asyncio.get_running_loop()
        adapter.scope = contextvars.copy_context()
        adapter.accepting = True

        async def handle(message):
            # Only the exact message present in the thread is presented to the SDK.
            assert message.message_id == newer.message_id
            ready.set()
            await release.wait()
            message._gateway_accepted = True
            await adapter.on_processing_complete(message, ProcessingOutcome.SUCCESS)

        monkeypatch.setattr(m.Turn, "permits", lambda _: True)
        monkeypatch.setattr(m, "safe_profile", lambda _: True)
        monkeypatch.setattr(m, "exact_tool_inventory", lambda: True)
        monkeypatch.setattr(adapter, "handle_message", handle)
        monkeypatch.setattr(m, "MAX_PENDING", 0)
        assert adapter.submit(raw(initial)) == PRECLAIM_FULL
        with sqlite3.connect(path) as db:
            assert db.execute("SELECT count(*) FROM claims").fetchone() == (0,)
        monkeypatch.setattr(m, "MAX_PENDING", 32)
        assert adapter.submit(raw(initial)) == QUEUED
        assert adapter.submit(raw(newer)) == QUEUED
        assert adapter.submit(raw(old)) == {
            "ok": True,
            "phase": "gateway_preclaim",
            "status": "discarded",
        }
        await asyncio.wait_for(ready.wait(), 2)
        with sqlite3.connect(path) as db:
            assert db.execute(
                "SELECT outcome FROM claims WHERE event_id=?", (newer.event_id,)
            ).fetchone() == ("held",)
        release.set()
        await asyncio.gather(*adapter.tasks)
        await asyncio.sleep(0)

    asyncio.run(drive())
    with sqlite3.connect(path) as db:
        assert dict(db.execute("SELECT event_id,outcome FROM claims")) == {
            initial.event_id: "held",
            newer.event_id: "processed",
        }


def test_preexisting_id_receipt_migrates_as_held(bridge_module, tmp_path):
    m = adapter_module(bridge_module)
    item = event(str(uuid4()))
    path = tmp_path / "legacy.sqlite3"
    with sqlite3.connect(path) as db:
        db.execute("""CREATE TABLE claims (
            event_id TEXT PRIMARY KEY, project TEXT NOT NULL, pin TEXT NOT NULL,
            message TEXT NOT NULL, UNIQUE (project, pin, message))""")
        db.execute(
            "INSERT INTO claims VALUES (?,?,?,?)",
            (
                item.event_id,
                item.project_id,
                item.pin_id,
                item.message_id,
            ),
        )
    path.chmod(0o600)
    receipts = m.Receipts(path)
    assert (
        receipts.claim_gateway(
            item.event_id,
            item.project_id,
            item.pin_id,
            item.message_id,
            item.project_revision,
        )
        == "duplicate"
    )
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT revision,outcome FROM claims").fetchall() == [(None, "held")]
