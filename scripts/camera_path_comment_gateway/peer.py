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
MAX_TEXT = 2_000
PAGE_SIZE = 8
SESSION_ID = re.compile(r"local-[0-9a-f]{64}")
ADMISSION_ID = re.compile(r"[0-9a-f]{32}")
HANDLE = re.compile(r"local-[0-9a-f]{64}\.[0-9a-f]{64}")


def require(value: bool) -> None:
    if not value:
        raise HTTPException(502, "Unexpected Gateway session response")


def text_ok(value):
    if not isinstance(value, str) or not 1 <= len(value) <= MAX_TEXT or "\0" in value:
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return bool(value.strip())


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
        sid = self.open_binding(project_id, pin_id, handle)
        async with self.connect() as (client, _):
            resumed = await client.rpc("session.resume", session_id=sid, omit_messages=True)
            require(resumed.get("session_id") == resumed.get("stored_session_id") == sid)
            # Different source attribution/format from the WebUI prevents stock FIFO batching
            # the two surfaces into one indistinguishable user row. The fixed prefix and quote
            # keep comment text out of Gateway slash-command and @file interpolation syntax.
            await client.rpc("client.capabilities", client=CLIENT)
            literal = json.dumps(text, ensure_ascii=False).replace("@", "\\u0040")
            receipt = await client.rpc(
                "prompt.submit",
                session_id=sid,
                submission_id=SUBMISSION_PREFIX + event_id,
                surface="cli",
                text=f"Camera Path comment (quoted as JSON text):\n{literal}",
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
        # The stock show-one-message endpoint, only used for receipt identity and final text.
        async with http.stream(
            "GET",
            f"/api/sessions/{sid}/messages/{row_id}",
            params={"inline_images": "false"},
            headers={"X-Hermes-Gateway-Ticket": ticket},
        ) as reply:
            if reply.status_code == 404:
                return None
            reply.raise_for_status()
            data_raw = bytearray()
            async for chunk in reply.aiter_bytes():
                if len(data_raw) + len(chunk) > 512 * 1024:
                    return None
                data_raw.extend(chunk)
        data = json.loads(data_raw)
        require(data.get("session_id") == sid and data.get("message", {}).get("id") == row_id)
        return data["message"]

    @staticmethod
    def _message(role, row_id, origin, text, timestamp, submissions, *, executed=False):
        if not text_ok(text) or type(timestamp) not in (int, float) or not 0 < timestamp < 9e15:
            return None
        return {
            "role": role,
            "row_id": row_id,
            "origin": origin,
            "text": text,
            "time_ms": int(timestamp * 1000),
            "submissions": submissions,
            "executed": executed,
        }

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
            page = await client.rpc(
                "session.transcript",
                session_id=sid,
                limit=PAGE_SIZE,
                inline_images=False,
                **({"cursor": cursor} if cursor else {}),
            )
            require(page.get("session_id") == sid and isinstance(page.get("next_cursor"), str))
            for row in page["rows"]:
                if (
                    row.get("row_kind") != "message"
                    or row.get("role") != "user"
                    or row.get("truncated")
                    or row.get("display_kind") not in (None, "steer")
                ):
                    continue
                meta = row.get("display_metadata") or {}
                submission = meta.get("submission_id")
                if not isinstance(submission, str) or not 0 < len(submission) <= 128:
                    continue
                submissions = meta.get("submission_ids") or [submission]
                require(
                    isinstance(submissions, list)
                    and 0 < len(submissions) <= 64
                    and all(isinstance(s, str) and 0 < len(s) <= 128 for s in submissions)
                )
                row_id = row.get("row_id")
                require(type(row_id) is int and row_id > 0)
                user = await self.read_message(http, endpoint, sid, row_id)
                # A concurrent reset may remove a row before this point. Let the next
                # canonical cursor read detect the reset rather than guessing an identity.
                if user is None:
                    active = True
                    break
                admission_id = user.get("platform_message_id")
                require(
                    user.get("role") == "user"
                    and (user.get("display_metadata") or {}).get("submission_id") == submission
                    and isinstance(admission_id, str)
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
                executed = status == "started" or (
                    status == "terminal" and receipt.get("outcome") == "completed"
                )
                active |= status in ("started", "queued")
                prompt = self._message(
                    "user",
                    row_id,
                    "user:" + admission_id,
                    "Camera Path comment"
                    if all(s.startswith(SUBMISSION_PREFIX) for s in submissions)
                    else row.get("text"),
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
                final = await self.read_message(http, endpoint, sid, final_id)
                if (
                    final
                    and final.get("role") == "assistant"
                    and not (final.get("display_kind") or final.get("tool_calls"))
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
        return {
            "handle": handle,
            "cursor": cursor if active else page["next_cursor"],
            "messages": messages,
        }


def make_app(gateway: OwnerGateway, peer_key: bytes) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    verbs = {
        "/bind": ({"project_id", "pin_id"}, gateway.bind),
        "/submit": ({"project_id", "pin_id", "handle", "event_id", "text"}, gateway.submit),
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
            or ("event_id" in data and not (valid_uuid(data["event_id"]) and text_ok(data["text"])))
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
