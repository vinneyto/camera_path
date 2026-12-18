"""Only the publisher read for the exact event may become a Gateway sender."""

import asyncio
import contextvars
import sqlite3
from contextlib import closing

import httpx
import pytest
import test_comment_gateway_adapter as gateway_fixtures
import test_gateway_admission as admission_fixtures
from run_comment_event_relay import BridgeResult, Event, fetch, send_to_bridge

bridge_module = gateway_fixtures.bridge_module
bridge_server = admission_fixtures.bridge_server
OWNER = gateway_fixtures.OWNER
OTHER = "successor@example.test"


@pytest.mark.parametrize(
    "metadata", [{}, {"publisher_username": {}}, {"publisher_username": OWNER}]
)
def test_relay_forwards_publisher_only_from_private_event_metadata(bridge_server, metadata):
    envelope = gateway_fixtures.envelope()
    event = Event.model_validate(envelope["event"])
    message = envelope["message"] | {"_verified_publisher": OTHER}

    def private(request):
        assert request.url.path == f"/internal/comment-events/{event.event_id}"
        return httpx.Response(
            200, json={"event": event.model_dump(), "message": message, **metadata}
        )

    with httpx.Client(base_url="http://private", transport=httpx.MockTransport(private)) as reader:
        ctx = fetch(reader, event)
    offers, answers = bridge_server
    answers.append({"ok": True, "status": "queued"})
    assert (
        send_to_bridge(
            admission_fixtures.SUBMIT,
            envelope["session_id"],
            event,
            ctx,
            envelope["created_ms"],
            envelope["generation"],
        )
        is BridgeResult.LEGACY_RECEIPT
    )
    (offer,) = offers
    assert offer["event"] == envelope["event"]
    expected_message = envelope["message"].copy()
    expected_message.pop("_verified_publisher", None)
    if metadata.get("publisher_username") == OWNER:
        expected_message["_verified_publisher"] = OWNER
    assert offer["message"] == expected_message


@pytest.mark.parametrize(
    "publisher,admitted,turned",
    [(None, False, False), (OTHER, False, False), (OWNER, True, True), (OWNER, True, False)],
)
def test_gateway_checks_publisher_at_admission_and_turn(
    bridge_module,
    monkeypatch,
    tmp_path,
    publisher,
    admitted,
    turned,
):
    m = gateway_fixtures.adapter_module(bridge_module)
    from gateway.config import PlatformConfig
    from gateway.platform_registry import PlatformEntry, platform_registry

    platform_registry.register(
        PlatformEntry(m.PLATFORM, "Camera Path", lambda _: None, lambda: True)
    )
    ctx = gateway_fixtures.Context()
    ctx.state["binding"] = {
        **gateway_fixtures.binding(),
        "mode": "gateway",
        "approval": gateway_fixtures.APPROVAL,
    }
    bridge = bridge_module.Bridge(ctx)
    monkeypatch.setattr(bridge, "_gateway_approval", lambda: gateway_fixtures.APPROVAL)
    monkeypatch.setattr(m.Turn, "permits", lambda _: True)
    monkeypatch.setattr(m, "safe_profile", lambda _: True)
    monkeypatch.setattr(m, "exact_tool_inventory", lambda: True)
    data = gateway_fixtures.envelope("Ordinary comment")
    public_record = data["message"].copy()
    public_record.pop("_verified_publisher", None)
    data["message"] = public_record.copy()
    if publisher is not None:
        data["message"]["_verified_publisher"] = publisher
    journal = tmp_path / "claims.sqlite3"
    seen = []

    class ThreadAPI:
        def thread(self, _project, pin):
            if not turned:
                # Simulate the approval identity changing during the deferred thread read.
                adapter.settings = ("api", "key", OTHER)
            return {"pin": {"id": pin}, "messages": [public_record]}

    adapter = m.CameraPathAdapter(
        PlatformConfig(),
        bridge,
        ThreadAPI(),
        ("api", "key", OWNER),
        m.Receipts(journal),
    )

    async def drive():
        bridge.gateway = adapter
        adapter.loop = asyncio.get_running_loop()
        adapter.scope = contextvars.copy_context()
        adapter.accepting = True

        async def handle(event):
            seen.append(event.source.user_id)
            assert OWNER not in event.text and "_verified_publisher" not in event.text
            event._gateway_accepted = False

        monkeypatch.setattr(adapter, "handle_message", handle)
        answer = bridge._deliver(data)
        if admitted:
            assert answer == {"ok": True, "status": "queued", "phase": "gateway_claimed"}
        else:
            assert answer == {"ok": True, "status": "discarded", "phase": "gateway_preclaim"}
        await asyncio.sleep(0)
        await asyncio.gather(*adapter.tasks)

    asyncio.run(drive())
    with closing(sqlite3.connect(journal)) as db:
        assert db.execute("SELECT event_id FROM claims").fetchall() == (
            [(data["event"]["event_id"],)] if admitted else []
        )
    assert seen == ([OWNER] if turned else [])
