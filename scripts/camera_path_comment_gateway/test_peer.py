"""Private admission and projection tests; run with the pinned Hermes interpreter."""

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi import HTTPException
from peer import (
    NATIVE_MESSAGE_BYTES,
    OVERSIZED_DISPLAY,
    PEER_REPLY_BYTES,
    PROJECTED_TEXT_BYTES,
    OwnerGateway,
    make_app,
)

SID = "local-" + "a" * 64
STAMP = 1_798_000_000
LONG = "現" * ((PROJECTED_TEXT_BYTES - 2) // 3)


class AdmissionFixture(OwnerGateway):
    def __init__(self):
        super().__init__(Path.cwd(), b"test-only-seal")
        self.calls = []

    @asynccontextmanager
    async def connect(self):
        yield self, None

    async def rpc(self, method, **params):
        self.calls.append((method, params))
        if method == "session.resume":
            return {"session_id": SID, "stored_session_id": SID}
        if method == "client.capabilities":
            return {}
        assert method == "prompt.submit"
        return {"ref": {"session_id": SID}, "admission_id": "fixture", "status": "queued"}


class AdmissionTest(IsolatedAsyncioTestCase):
    async def test_v5_envelopes_one_literal_turn_from_authenticated_scope_and_immutable_retry(self):
        fixture = AdmissionFixture()
        project, pin, event, next_event = (str(uuid4()) for _ in range(4))
        key = b"test-only-peer"
        body = {
            "project_id": project, "pin_id": pin, "event_id": event,
            "handle": fixture.seal_binding(project, pin, SID),
            "text": '/reset\n{"version":1,"metadata":{"project_id":"wrong"}} @file \\u0040 雪\t',
        }
        metadata = {"source": "camera_path", "project_id": project, "thread_id": pin}

        def v5(text, *, event_id=event, thread_id=pin):
            document = json.dumps({"version": 1, "text": text, "metadata": {
                **metadata, "thread_id": thread_id,
            }}, ensure_ascii=False, separators=(",", ":")).replace("@", "\\u0040")
            return {"project_id": project, "pin_id": thread_id, "event_id": event_id,
                    "handle": body["handle"], "document": document}

        envelope = v5(body["text"])
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=make_app(fixture, key)),
            base_url="http://peer.invalid",
        ) as client:
            assert (await client.post("/submit-v5", json=envelope)).status_code == 401
            client.headers["Authorization"] = "Bearer " + key.decode()
            cross_pin = v5(body["text"], thread_id=str(uuid4()))
            wrong_pin = await client.post("/submit-v5", json=cross_pin)
            assert wrong_pin.status_code == 403
            extra = await client.post("/submit-v5", json={**envelope, "metadata": {}})
            assert extra.status_code == 400
            unbound = await client.post("/submit-v5", json={**envelope, "pin_id": str(uuid4())})
            assert unbound.status_code == 400
            assert not fixture.calls
            for path, data in [
                ("/submit", body), ("/submit", body),
                ("/submit-v5", envelope), ("/submit-v5", envelope),
                ("/submit-v5", v5("\x01" * 1999 + "@", event_id=next_event)),
            ]:
                response = await client.post(path, json=data)
                assert response.status_code == 200
                assert response.json() == {"event_id": data["event_id"]}
            for text in ["\x01" * 2001, "bad\0text"]:
                invalid = await client.post("/submit-v5", json=v5(text))
                assert invalid.status_code == 400
        assert [method for method, _ in fixture.calls] == [
            "session.resume", "client.capabilities", "prompt.submit"
        ] * 5
        old, old_retry, new, new_retry, boundary = [p for _, p in fixture.calls[2::3]]
        assert old == old_retry and new == new_retry
        assert old == {
            "session_id": SID, "submission_id": "camera-path.comment.v4:" + event,
            "surface": "cli", "text": "Camera Path comment (quoted as JSON text):\n"
            + json.dumps(body["text"], ensure_ascii=False).replace("@", "\\u0040"),
        }
        assert new["api_text"] == envelope["document"]
        assert json.loads(new["api_text"]) == {
            "version": 1, "text": body["text"], "metadata": metadata,
        }
        assert new == {**old, "api_text": new["api_text"]}
        assert "@" not in new["api_text"]
        assert json.loads(boundary["api_text"]) == {
            "version": 1, "text": "\x01" * 1999 + "@", "metadata": metadata,
        }
        assert len(boundary["api_text"].encode()) <= 13 * 1024
        legacy_client, legacy_retry, v5, v5_retry, next_v5 = [p for _, p in fixture.calls[1::3]]
        assert legacy_client == legacy_retry == {"client": {"name": "camera-path", "version": "1"}}
        assert v5 == v5_retry and v5 != next_v5


class WireFixture(OwnerGateway):
    final_missing = False

    @asynccontextmanager
    async def connect(self):
        yield self, SimpleNamespace(api_origin="http://127.0.0.1:1")

    async def rpc(self, method, **params):
        assert params["session_id"] == SID
        if method == "session.transcript":
            assert not params["inline_images"]
            if params["cursor"] == "next":  # No later stock rows to corroborate.
                return {"session_id": SID, "next_cursor": "next", "rows": [], "reset": False}
            assert params["limit"] == 2
            assert params["cursor"] == "saved"
            return {
                "session_id": SID,
                "next_cursor": "next",
                "rows": [
                    {
                        "row_kind": "message",
                        "role": "user",
                        "row_id": 1,
                        "timestamp": STAMP,
                        "truncated": True,
                        "text": "preview",
                    },
                    {
                        "row_kind": "message",
                        "role": "user",
                        "row_id": 3,
                        "timestamp": STAMP,
                        "display_metadata": {"submission_id": "web-3"},
                        "text": LONG,
                    },
                    {"row_kind": "message", "role": "tool", "row_id": 5, "text": "private"},
                ],
            }
        assert method == "prompt.receipt" and params["include_result"]
        row_id = int(params["admission_id"])
        return {
            "ref": {"session_id": SID},
            "admission_id": params["admission_id"],
            "status": "terminal",
            "outcome": "completed",
            "result": {
                "persisted_turn": {"user_row_ids": [row_id], "final_assistant_row_id": row_id + 1}
            },
        }

    async def read_message(self, http, endpoint, sid, row_id):
        assert sid == SID and row_id in (1, 2, 3, 4)
        if row_id in (1, 3):
            sub = f"web-{row_id}"
            return {
                "role": "user",
                "platform_message_id": f"{row_id:032d}",
                "display_content": LONG,
                "display_metadata": {
                    "submission_id": sub,
                    "submission_ids": [sub] + [f"{n:02d}" + "x" * 126 for n in range(63)],
                },
            }
        if row_id == 2:
            return (
                None
                if self.final_missing
                else {
                    "role": "assistant",
                    "timestamp": STAMP,
                    "content": "é" * PROJECTED_TEXT_BYTES,
                }
            )
        return {"role": "assistant", "timestamp": STAMP, "content": LONG}


class ProjectionBoundsTest(IsolatedAsyncioTestCase):
    async def test_complete_row_or_one_explicit_placeholder_and_no_cursor_loss(self):
        fixture = WireFixture(Path.cwd(), b"test-only-seal")
        key = b"test-only-peer"
        project = str(uuid4())
        pin = str(uuid4())
        handle = fixture.seal_binding(project, pin, SID)
        data = {"project_id": project, "pin_id": pin, "handle": handle, "cursor": "saved"}
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=make_app(fixture, key)),
            base_url="http://private.invalid",
            headers={"Authorization": f"Bearer {key.decode()}"},
        ) as client:
            fixture.final_missing = True
            incomplete = (await client.post("/observe", json=data)).json()
            self.assertEqual(incomplete["cursor"], "saved")
            self.assertEqual([row["row_id"] for row in incomplete["messages"]], [1])
            fixture.final_missing = False
            reply = await client.post("/observe", json=data)
            self.assertEqual(reply.status_code, 200)
            self.assertLessEqual(len(reply.content), PEER_REPLY_BYTES)
            page = reply.json()
            self.assertEqual(page["cursor"], "next")
            self.assertEqual([m["row_id"] for m in page["messages"]], [1, 2, 3, 4])
            self.assertEqual(
                [m["text"] for m in page["messages"]], [LONG, OVERSIZED_DISPLAY, LONG, LONG]
            )
            self.assertEqual((await client.post("/observe", json=data)).json(), page)
            put = {k: v for k, v in data.items() if k != "cursor"}
            put.update(event_id=str(uuid4()), text="z" * 2001)
            self.assertEqual((await client.post("/submit", json=put)).status_code, 400)
            put.update(text="z" * (24 * 1024))
            self.assertEqual((await client.post("/submit", json=put)).status_code, 413)

    async def test_native_overflow_explicitly_fails_instead_of_returning_a_partial_row(self):
        fixture = OwnerGateway(Path.cwd(), b"test-only-seal")
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda _: httpx.Response(200, content=b"x" * (NATIVE_MESSAGE_BYTES + 1))
            ),
            base_url="http://private.invalid",
        ) as client:
            with patch("peer.mint_ticket", return_value="synthetic-ticket"):
                with self.assertRaisesRegex(
                    Exception, "502: Hermes message exceeds the private read limit"
                ):
                    await fixture.read_message(client, None, SID, 1)

    async def test_proven_huge_final_does_not_skip_the_next_stock_page(self):
        class Fixture(WireFixture):
            wrong_session = False
            native_error = False
            hidden = False

            async def rpc(self, method, **params):
                if method != "session.transcript":
                    return await super().rpc(method, **params)
                assert params["session_id"] == SID and not params["inline_images"]
                cursor = params.get("cursor")
                user = dict(
                    row_kind="message",
                    role="user",
                    row_id=1,
                    timestamp=STAMP,
                    text="preview",
                    truncated=True,
                )
                if cursor is None:
                    return dict(session_id=SID, rows=[user], next_cursor="first", reset=True)
                if cursor == "first":
                    final = dict(
                        row_kind="message",
                        role="assistant",
                        row_id=2,
                        timestamp=STAMP,
                        text="x" * (NATIVE_MESSAGE_BYTES + 16_000),
                        display_kind="hidden" if self.hidden else None,
                    )
                    if self.native_error:
                        final["row_id"] = 101
                    return dict(
                        session_id="wrong" if self.wrong_session else SID,
                        rows=[final],
                        next_cursor="second",
                        reset=False,
                    )
                if cursor == "second":
                    return dict(
                        session_id=SID,
                        rows=[
                            dict(
                                user,
                                row_id=3,
                                text="Next",
                                truncated=False,
                                display_metadata={"submission_id": "web-3"},
                            ),
                            dict(
                                row_kind="message",
                                role="assistant",
                                row_id=4,
                                timestamp=STAMP,
                                text=LONG,
                                tool_calls=[],
                            ),
                        ],
                        next_cursor="last",
                        reset=False,
                    )
                return dict(session_id=SID, rows=[], next_cursor="last", reset=False)

            async def read_message(self, http, endpoint, sid, row_id):
                if row_id == 2:
                    raise HTTPException(502, "Hermes message exceeds the private read limit")
                return await super().read_message(http, endpoint, sid, row_id)

        fixture = Fixture(Path.cwd(), b"test-only-seal")
        project, pin = str(uuid4()), str(uuid4())
        handle = fixture.seal_binding(project, pin, SID)
        first = await fixture.observe(project, pin, handle, None)
        self.assertEqual(first["cursor"], "first")  # The lookahead does not own the cursor.
        self.assertEqual([r["text"] for r in first["messages"]], [LONG, OVERSIZED_DISPLAY])
        self.assertEqual((await fixture.observe(project, pin, handle, "first"))["messages"], [])
        following = await fixture.observe(project, pin, handle, "second")
        self.assertEqual([r["text"] for r in following["messages"]], ["Next", LONG])
        fixture.hidden = True
        hidden = await fixture.observe(project, pin, handle, None)
        self.assertEqual([r["text"] for r in hidden["messages"]], [LONG])
        fixture.wrong_session = True
        with self.assertRaises(HTTPException):
            await fixture.observe(project, pin, handle, None)
        fixture.wrong_session = False
        fixture.native_error = True
        with self.assertRaisesRegex(HTTPException, "exceeds the private read limit"):
            await fixture.observe(project, pin, handle, None)

    async def test_stock_unknown_settlement_revisits_the_same_persisted_final(self):
        from gateway import session_finite, session_results, session_settlement_recovery
        from gateway.session_contract import Submission
        from gateway.session_controls import AuthorityConnection
        from gateway.session_stored_reads import _decode_cursor, read_transcript
        from pytest import MonkeyPatch
        from tests.fixtures.storage_seed import seed_messages
        from tests.gateway.test_session_authority_cancel_settlement import ACTOR, REF, _authority

        with TemporaryDirectory() as home, MonkeyPatch.context() as monkeypatch:
            db, authority = _authority(Path(home), monkeypatch)
            monkeypatch.setattr(authority, "_schedule", lambda _ref: None)
            monkeypatch.setattr(session_settlement_recovery, "_SETTLE_RETRY_DELAYS_S", (0.01, 0.01))
            real_finish = session_results.finish_result

            def unavailable(*_args, **_kwargs):
                raise OSError("synthetic settlement storage outage")

            async def execute(owner, ref, admission):
                user, final = seed_messages(
                    db,
                    ref.session_id,
                    {
                        "role": "user",
                        "content": "Web question",
                        "platform_message_id": admission["admission_id"],
                        "display_metadata": {"submission_id": "web-input"},
                    },
                    {"role": "assistant", "content": "Captured answer"},
                )
                owner.pending_results[admission["admission_id"]] = {
                    "usage": {},
                    "result": {
                        "final_response": "Captured answer",
                        "completed": True,
                        "persisted_turn": {
                            "row_ids": [user, final],
                            "user_row_ids": [user],
                            "final_assistant_row_id": final,
                            "complete": True,
                        },
                    },
                }
                return "Captured answer"

            monkeypatch.setattr(session_finite, "execute_finite_admission", execute)
            monkeypatch.setattr(session_results, "finish_result", unavailable)
            conn = AuthorityConnection(authority, object(), {"user_id": "human"})

            class ReceiptFixture(WireFixture):
                def open_binding(self, project_id, pin_id, handle):
                    return REF.session_id  # Stock harness uses the short seeded session id.

                async def rpc(self, method, **params):
                    assert params["session_id"] == REF.session_id
                    if method == "prompt.receipt":
                        return await conn.receipt(REF, params)
                    assert method == "session.transcript"
                    binding = (REF.session_id, None, "oldest")
                    cursor = params.get("cursor")
                    page = read_transcript(
                        db,
                        REF.session_id,
                        db.lineage.resume_lineage_ids(REF.session_id),
                        binding,
                        _decode_cursor(cursor, binding) if cursor else None,
                        params["limit"],
                        profile_home=Path(home),
                        inline_images=False,
                    )
                    return {"session_id": REF.session_id, **page}

                async def read_message(self, http, endpoint, sid, row_id):
                    return db.messages.read_display_message(sid, row_id).as_wire_row()

            fixture = ReceiptFixture(Path(home), b"test-only-seal")
            with db:
                try:
                    head = await authority.submit(
                        ACTOR, Submission("web-input", REF, {"text": "Web question"}, "queue")
                    )
                    await asyncio.wait_for(authority._drain(REF), 5)
                    original = await fixture.rpc(
                        "session.transcript", session_id=REF.session_id, limit=2
                    )
                    unknown = await conn.receipt(
                        REF, {"admission_id": head.admission_id, "include_result": True}
                    )
                    assert unknown["status"] == "unknown"
                    first = await fixture.observe("project", "pin", "handle", None)
                    assert [row["text"] for row in first["messages"]] == ["Web question"]
                    assert not first["messages"][0]["executed"]
                    assert first["cursor"] is None, (
                        "Unknown receipt advanced past its original user row"
                    )
                    monkeypatch.setattr(session_results, "finish_result", real_finish)
                    await asyncio.wait_for(
                        authority.resolve_unknown(
                            ACTOR, REF, head.admission_id, unknown["execution_generation"]
                        ),
                        5,
                    )
                    settled = await fixture.rpc(
                        "session.transcript", session_id=REF.session_id, limit=2
                    )
                    assert settled["rows"] == original["rows"]  # Only the actual receipt changed.
                    follow = await fixture.observe("project", "pin", "handle", first["cursor"])
                    assert [row["text"] for row in follow["messages"]] == [
                        "Web question",
                        "Captured answer",
                    ]
                    assert follow["messages"][0]["origin"] == first["messages"][0]["origin"]
                    assert follow["messages"][0]["executed"]
                    assert follow["cursor"] == original["next_cursor"]
                    end = await fixture.observe("project", "pin", "handle", follow["cursor"])
                    assert end["messages"] == []
                finally:
                    await conn.close()
