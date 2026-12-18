"""Private projection bounds tests; run with the pinned Hermes interpreter."""

from contextlib import asynccontextmanager
from pathlib import Path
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
