"""Owner-host half of the Camera Path #348 private Unix-socket peer.

Run with the pinned Hermes interpreter. It cannot start a Gateway and never
forwards arbitrary RPC methods, browser credentials, or raw owner responses.
"""

import argparse
import asyncio
import hmac
import json
import os
import re
import socket
import stat
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from hermes_cli.gateway_client import GatewayClientError, connect_gateway
from hermes_cli.gateway_runtime import discover_gateway_endpoint
from hermes_cli.gateway_runtime_attach import mint_ticket
from hermes_cli.gateway_runtime_discovery import DiscoveryError
from hermes_constants import get_hermes_home
from websockets.exceptions import WebSocketException

SUBMISSION_PREFIX = "camera-path.comment.v4:"
CLIENT = {"name": "camera-path", "version": "1"}
MAX_AUTHORED_TEXT = 2_000
# Six ASCII bytes per escaped code point, plus fixed keys and two canonical UUIDs.
MAX_MODEL_INPUT_BYTES = 13 * 1024
# The private display wire is separate from Camera Path authored-comment validation.
# Two transcript rows can produce at most four display rows (a user+final pair each).
PAGE_SIZE = 2
FINAL_LOOKAHEAD_PAGES = 4
FINAL_LOOKAHEAD_ROWS = 16
PROJECTED_TEXT_BYTES = 24 * 1024
SUBMISSION_LIST_BYTES = 16 * 1024
PEER_REPLY_BYTES = 192 * 1024
NATIVE_MESSAGE_BYTES = 512 * 1024
OVERSIZED_DISPLAY = "[Message exceeds the Camera Path display limit. Open it in Hermes.]"
UNRENDERABLE_DISPLAY = "[Message cannot be rendered in Camera Path. Open it in Hermes.]"
SESSION_ID = re.compile(r"local-[0-9a-f]{64}")
ADMISSION_ID = re.compile(r"[0-9a-f]{32}")
HANDLE = re.compile(r"local-[0-9a-f]{64}\.[0-9a-f]{64}")


def require(value: bool) -> None:
    if not value:
        raise HTTPException(502, "Unexpected Gateway session response")


def authored_text_ok(value):
    if not isinstance(value, str) or not 1 <= len(value) <= MAX_AUTHORED_TEXT or "\0" in value:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return bool(value.strip())


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def model_document_original(wire, project_id, pin_id):
    if not isinstance(wire, str) or not wire.startswith("{") or "@" in wire:
        return None
    try:
        if len(wire.encode("utf-8")) > MAX_MODEL_INPUT_BYTES:
            return None
        doc = json.loads(wire)
    except (ValueError, RecursionError):
        return None
    metadata = {"source": "camera_path", "project_id": project_id, "thread_id": pin_id}
    if (
        set(doc) != {"version", "text", "metadata"}
        or type(doc["version"]) is not int
        or doc["version"] != 1
        or doc["metadata"] != metadata
        or not authored_text_ok(doc["text"])
    ):
        return None
    return doc["text"]


def over_display_budget(text):
    return len(text) > PROJECTED_TEXT_BYTES or len(json_bytes(text)) > PROJECTED_TEXT_BYTES


def valid_uuid(value):
    try:
        return isinstance(value, str) and value == str(UUID(value))
    except ValueError:
        return False


def read_key(path: Path) -> bytes:
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Peer key files must have owner-only permissions")
        key = file.read(257).strip()
    if not re.fullmatch(rb"[!-~]{24,256}", key):
        raise ValueError("Invalid peer key file")
    return key


class OwnerGateway:
    def __init__(self, home: Path, seal: bytes):
        self.home = home.resolve()
        self.seal = seal

    @asynccontextmanager
    async def connect(self):
        found = await asyncio.to_thread(discover_gateway_endpoint, self.home, timeout=1.5)
        endpoint = found.endpoint
        if found.state != "ready" or endpoint is None or endpoint.profile_id != str(self.home):
            raise HTTPException(503, "Configured Gateway not ready")
        url = urlsplit(endpoint.api_origin)
        if (
            url.scheme not in {"http", "https"}
            or url.hostname not in {"127.0.0.1", "::1"}
            or url.username
            or url.password
            or url.path
            or url.query
            or url.fragment
        ):
            raise HTTPException(503, "Configured Gateway is not a private loopback endpoint")
        async with connect_gateway(endpoint=endpoint) as client:
            yield client, endpoint

    def seal_binding(self, project_id, pin_id, sid):
        addr = f"camera-path.v4\0{self.home}\0{project_id}\0{pin_id}\0{sid}"
        mac = hmac.digest(self.seal, addr.encode(), "sha256").hex()
        return f"{sid}.{mac}"

    def open_binding(self, project_id, pin_id, handle):
        sid, dot, _ = handle.partition(".")
        if (
            not dot
            or not SESSION_ID.fullmatch(sid)
            or not hmac.compare_digest(
                self.seal_binding(project_id, pin_id, sid).encode(),
                handle.encode(),
            )
        ):
            raise HTTPException(403, "Unrecognized comment session binding")
        return sid

    async def bind(self, project_id, pin_id):
        async with self.connect() as (client, _):
            response = await client.rpc(
                "session.create",
                request_id=f"{SUBMISSION_PREFIX}{project_id}:{pin_id}",
                source="gui",
                toolsets=[],
                client=CLIENT,
            )
            sid = response.get("session_id", "")
            require(
                isinstance(sid, str)
                and SESSION_ID.fullmatch(sid) is not None
                and response.get("stored_session_id") == sid
            )
            return {"handle": self.seal_binding(project_id, pin_id, sid)}

    async def submit(self, project_id, pin_id, handle, event_id, text):
        return await self._submit(project_id, pin_id, handle, event_id, text)

    async def submit_v5(self, project_id, pin_id, handle, event_id, document):
        original = model_document_original(document, project_id, pin_id)
        if original is None:
            raise HTTPException(400, "Invalid Camera Path model document")
        return await self._submit(project_id, pin_id, handle, event_id, original, api_text=document)

    async def _submit(self, project_id, pin_id, handle, event_id, text, *, api_text=None):
        sid = self.open_binding(project_id, pin_id, handle)
        # Keep v4's frozen RPC body (including the client label) byte-for-byte unchanged.
        # Its fixed prefix and escaped quote prevent slash commands and @file interpolation.
        literal = json.dumps(text, ensure_ascii=False).replace("@", "\\u0040")
        prompt = {"text": f"Camera Path comment (quoted as JSON text):\n{literal}"}
        client_label = CLIENT
        if api_text is not None:
            # Stock api_text is a model-facing sidecar of this same visible admission.
            prompt["api_text"] = api_text
            # At the pinned owner, queued viewer turns with equal surface metadata can
            # batch. Its announced client label participates in that key, grants no access,
            # and never enters the model prompt. Distinguish each v5 admission immutably.
            client_label = {**CLIENT, "version": f"1.{event_id}"}
        async with self.connect() as (client, _):
            resumed = await client.rpc("session.resume", session_id=sid, omit_messages=True)
            require(resumed.get("session_id") == resumed.get("stored_session_id") == sid)
            await client.rpc("client.capabilities", client=client_label)
            receipt = await client.rpc(
                "prompt.submit",
                session_id=sid,
                submission_id=SUBMISSION_PREFIX + event_id,
                surface="cli",
                **prompt,
            )
            require(
                receipt.get("ref", {}).get("session_id") == sid
                and isinstance(receipt.get("admission_id"), str)
                and receipt.get("status")
                in {
                    "queued",
                    "started",
                    "unknown",
                    "terminal",
                }
            )
        return {"event_id": event_id}

    async def read_message(self, http, endpoint, sid, row_id):
        ticket = await asyncio.to_thread(mint_ticket, self.home, endpoint, purpose="native-http")
        # Stock Show All endpoint, for receipt identity and any non-preview display text.
        async with http.stream(
            "GET",
            f"/api/sessions/{sid}/messages/{row_id}",
            params={"inline_images": "false"},
            headers={"X-Hermes-Gateway-Ticket": ticket, "Accept-Encoding": "identity"},
        ) as reply:
            if reply.status_code == 404:
                return None
            reply.raise_for_status()
            require(reply.headers.get("content-encoding", "identity").lower() == "identity")
            data_raw = bytearray()
            async for chunk in reply.aiter_bytes():
                if len(data_raw) + len(chunk) > NATIVE_MESSAGE_BYTES:
                    # The stock reply is not independently framed by field. We cannot prove
                    # visibility or receipt identity from a partial response. Hold the cursor.
                    raise HTTPException(502, "Hermes message exceeds the private read limit")
                data_raw.extend(chunk)
        data = json.loads(data_raw)
        require(data.get("session_id") == sid and data.get("message", {}).get("id") == row_id)
        return data["message"]

    @staticmethod
    def _message(role, row_id, origin, text, timestamp, submissions, *, executed=False):
        require(type(timestamp) in (int, float) and 0 < timestamp < 9e15)
        if not isinstance(text, str) or not text.strip():
            return None
        try:
            if "\0" in text:
                text = UNRENDERABLE_DISPLAY
            elif over_display_budget(text):
                text = OVERSIZED_DISPLAY
        except UnicodeEncodeError:
            text = UNRENDERABLE_DISPLAY
        return {
            "role": role,
            "row_id": row_id,
            "origin": origin,
            "text": text,
            "time_ms": int(timestamp * 1000),
            "submissions": submissions,
            "executed": executed,
        }

    @staticmethod
    async def transcript_page(client, sid, cursor, *, limit):
        page = await client.rpc(
            "session.transcript",
            session_id=sid,
            limit=limit,
            inline_images=False,
            **({"cursor": cursor} if cursor else {}),
        )
        require(
            page.get("session_id") == sid
            and isinstance(page.get("next_cursor"), str)
            and 0 < len(page["next_cursor"]) <= 4096
        )
        return page

    async def final_display(self, client, http, endpoint, sid, page, final_id):
        # The completed receipt proves this exact ID is a settled non-tool final. Corroborate
        # with the same bound session's stock display projection (2 MiB page bound at the pin).
        # Lookahead is read-only: only the caller's original page can advance its cursor.
        search_page = page
        for index in range(FINAL_LOOKAHEAD_PAGES + 1):
            for row in search_page["rows"]:
                if row.get("row_kind") != "message" or row.get("row_id") != final_id:
                    continue
                require(row.get("role") == "assistant")
                if row.get("display_kind") or row.get("tool_calls"):
                    return {"role": "assistant", "display_kind": "hidden"}
                text = row.get("text")
                if isinstance(text, str):
                    if not row.get("truncated"):
                        return {
                            "role": "assistant",
                            "content": text,
                            "timestamp": row.get("timestamp"),
                        }
                    # The stock truncator retains display kind but can drop tool metadata;
                    # the receipt is required as well. A big prefix alone proves oversize,
                    # whereas a small preview may be clipped because of unrelated sidecars.
                    if over_display_budget(text):
                        return {
                            "role": "assistant",
                            "content": OVERSIZED_DISPLAY,
                            "timestamp": row.get("timestamp"),
                        }
                return await self.read_message(http, endpoint, sid, final_id)
            if index == FINAL_LOOKAHEAD_PAGES or not search_page["rows"]:
                break
            last_cursor = search_page["next_cursor"]
            search_page = await self.transcript_page(
                client, sid, last_cursor, limit=FINAL_LOOKAHEAD_ROWS
            )
            if search_page.get("reset") is not False or search_page["next_cursor"] == last_cursor:
                break
        # No proven display projection in the capped lookahead. Use stock Show All only if
        # its complete read fits; a wrong identity or failed/overflowed read is not a marker.
        return await self.read_message(http, endpoint, sid, final_id)

    async def observe(self, project_id, pin_id, handle, cursor):
        sid = self.open_binding(project_id, pin_id, handle)
        messages = []
        active = False
        async with (
            self.connect() as (client, endpoint),
            httpx.AsyncClient(
                base_url=endpoint.api_origin,
                trust_env=False,
                follow_redirects=False,
                timeout=4,
            ) as http,
        ):
            page = await self.transcript_page(client, sid, cursor, limit=PAGE_SIZE)
            for row in page["rows"]:
                if (
                    row.get("row_kind") != "message"
                    or row.get("role") != "user"
                    or row.get("display_kind") not in (None, "steer")
                ):
                    continue
                preview_metadata = row.get("display_metadata") or {}
                if not row.get("truncated") and not preview_metadata.get("submission_id"):
                    continue
                row_id = row.get("row_id")
                require(type(row_id) is int and row_id > 0)
                user = await self.read_message(http, endpoint, sid, row_id)
                # A concurrent reset may remove a row before this point. Let the next
                # canonical cursor read detect the reset rather than guessing an identity.
                if user is None:
                    active = True
                    break
                require(user.get("role") == "user")
                if user.get("display_kind") not in (None, "steer"):
                    continue
                # Stock truncated transcript rows omit metadata. Read it by the same row ID.
                meta = user.get("display_metadata") or {}
                submission = meta.get("submission_id")
                if not submission and row.get("truncated"):
                    continue  # Not an admitted user prompt (for example a scaffold row).
                if not isinstance(submission, str) or not 0 < len(submission) <= 128:
                    raise HTTPException(502, "Unexpected Gateway session response")
                require(row.get("truncated") or preview_metadata.get("submission_id") == submission)
                submissions = meta.get("submission_ids") or [submission]
                require(
                    isinstance(submissions, list)
                    and 0 < len(submissions) <= 64
                    and all(isinstance(s, str) and 0 < len(s) <= 128 for s in submissions)
                    and len(json_bytes(submissions)) <= SUBMISSION_LIST_BYTES
                )
                admission_id = user.get("platform_message_id")
                require(
                    isinstance(admission_id, str)
                    and ADMISSION_ID.fullmatch(admission_id) is not None
                )
                receipt = await client.rpc(
                    "prompt.receipt", session_id=sid, admission_id=admission_id, include_result=True
                )
                require(
                    receipt.get("ref", {}).get("session_id") == sid
                    and receipt.get("admission_id") == admission_id
                )
                status = receipt.get("status")
                require(status in ("queued", "started", "unknown", "terminal"))
                executed = status == "started" or (
                    status == "terminal" and receipt.get("outcome") == "completed"
                )
                # The stock owner may settle its captured answer without appending any row.
                # Keep this pin's checkpoint until this exact receipt is terminal.
                active |= status in ("started", "queued", "unknown")
                prompt_text = row.get("text")
                if all(s.startswith(SUBMISSION_PREFIX) for s in submissions):
                    prompt_text = "Camera Path comment"
                elif row.get("truncated"):
                    prompt_text = user.get("display_content", user.get("content"))
                prompt = self._message(
                    "user",
                    row_id,
                    "user:" + admission_id,
                    prompt_text,
                    row.get("timestamp"),
                    submissions,
                    executed=executed,
                )
                if prompt:
                    messages.append(prompt)
                if status != "terminal" or receipt.get("outcome") != "completed":
                    continue
                persisted = (receipt.get("result") or {}).get("persisted_turn") or {}
                if row_id not in (persisted.get("user_row_ids") or [persisted.get("user_row_id")]):
                    continue
                final_id = persisted.get("final_assistant_row_id")
                if type(final_id) is not int or final_id <= 0:
                    continue
                final = await self.final_display(client, http, endpoint, sid, page, final_id)
                if final is None:
                    active = True
                    break
                if final.get("role") == "assistant" and not (
                    final.get("display_kind") or final.get("tool_calls")
                ):
                    answer = self._message(
                        "assistant",
                        final_id,
                        f"assistant:{final_id}",
                        final.get("display_content", final.get("content")),
                        final.get("timestamp"),
                        submissions,
                    )
                    if answer:
                        messages.append(answer)
        result = {
            "handle": handle,
            "cursor": cursor if active else page["next_cursor"],
            "messages": messages,
        }
        # Never hand back a cursor for a response the backend cannot read in full.
        require(len(messages) <= 2 * PAGE_SIZE and len(json_bytes(result)) <= PEER_REPLY_BYTES)
        return result


def make_app(gateway: OwnerGateway, peer_key: bytes) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    submit_fields = {"project_id", "pin_id", "handle", "event_id"}
    verbs = {
        "/bind": ({"project_id", "pin_id"}, gateway.bind),
        "/submit": (submit_fields | {"text"}, gateway.submit),
        "/submit-v5": (submit_fields | {"document"}, gateway.submit_v5),
        "/observe": ({"project_id", "pin_id", "handle", "cursor"}, gateway.observe),
    }

    @app.post("/{operation}")
    async def private(operation: str, request: Request):
        given = request.headers.get("authorization", "").encode("utf-8")
        if not hmac.compare_digest(given, b"Bearer " + peer_key):
            raise HTTPException(401, "Private Camera Path peer required")
        route = verbs.get("/" + operation)
        if route is None:
            raise HTTPException(404, "Unknown comment peer endpoint")
        try:
            raw = bytearray()
            async with asyncio.timeout(5):
                async for chunk in request.stream():
                    if len(raw) + len(chunk) > 24 * 1024:
                        raise HTTPException(413, "Comment peer request too large")
                    raw.extend(chunk)
            data = json.loads(raw)
        except TimeoutError:
            raise HTTPException(408, "Comment peer request timed out") from None
        except (ValueError, RecursionError):
            raise HTTPException(400, "Invalid comment peer request") from None
        fields, handler = route
        if (
            not isinstance(data, dict)
            or set(data) != fields
            or not all(valid_uuid(data[k]) for k in ("project_id", "pin_id"))
        ):
            raise HTTPException(400, "Invalid comment peer request")
        if (
            (
                "handle" in data
                and not (isinstance(data["handle"], str) and HANDLE.fullmatch(data["handle"]))
            )
            or (
                "event_id" in data
                and not valid_uuid(data["event_id"])
            )
            or ("text" in data and not authored_text_ok(data["text"]))
            or (
                data.get("cursor") is not None
                and not (isinstance(data["cursor"], str) and 1 <= len(data["cursor"]) <= 4096)
            )
        ):
            raise HTTPException(400, "Invalid comment peer request")
        try:
            async with asyncio.timeout(12):
                return await handler(**data)
        except (
            GatewayClientError,
            DiscoveryError,
            WebSocketException,
            httpx.HTTPError,
            OSError,
            TimeoutError,
            ValueError,
            KeyError,
            TypeError,
        ):
            # The public backend must never see native tickets, frames, or private input data.
            raise HTTPException(503, "Comment Gateway temporarily unavailable") from None

    return app


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=Path, required=True)
    parser.add_argument("--peer-key-file", type=Path, required=True)
    parser.add_argument("--seal-key-file", type=Path, required=True)
    args = parser.parse_args()
    key, seal = read_key(args.peer_key_file), read_key(args.seal_key_file)
    if hmac.compare_digest(key, seal):
        parser.error("The peer key and owner-only signing key must be different")
    parent = args.socket.parent.stat()
    if (
        not args.socket.is_absolute()
        or parent.st_uid != os.getuid()
        or parent.st_mode & 0o027
        or not stat.S_ISDIR(parent.st_mode)
    ):
        parser.error("The socket parent must be an owner-controlled private directory (0700/0750)")
    app = make_app(OwnerGateway(get_hermes_home(), seal), key)
    with socket.socket(socket.AF_UNIX) as server:
        previous = os.umask(0o117)
        try:
            server.bind(str(args.socket))
        finally:
            os.umask(previous)
        owned = args.socket.lstat()
        try:
            config = uvicorn.Config(
                app, access_log=False, proxy_headers=False, lifespan="off", log_level="warning"
            )
            uvicorn.Server(config).run(sockets=[server])
        finally:
            current = args.socket.lstat() if args.socket.exists() else None
            if current is not None and (current.st_dev, current.st_ino) == (
                owned.st_dev,
                owned.st_ino,
            ):
                args.socket.unlink()


if __name__ == "__main__":
    main()
