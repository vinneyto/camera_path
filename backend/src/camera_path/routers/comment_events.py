"""Unmounted until the comment REST policy and WebSocket ingress are integrated."""

import asyncio
from collections.abc import Iterable, Mapping
from contextlib import suppress
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from sqlalchemy.exc import SQLAlchemyError

from camera_path.routers.auth import authenticate_project_data_actor
from camera_path.services.api_keys import API_KEY_PREFIX
from camera_path.services.comment_events import (
    CommentEventHub,
    CommentSubscription,
    SubscriptionClosed,
)

_SESSION_COOKIE = "camera-path-session"  # Existing frontend session-cookie.ts contract.
_RECHECK_SECONDS = 5
_AUTH_TIMEOUT = 5
_SEND_TIMEOUT = 5


def _credential(socket: WebSocket, browser_hosts: Mapping[str, str]) -> str | None:
    # Never accept credentials via query strings, subprotocols or forwarded headers.
    if socket.scope.get("query_string") or socket.scope.get("subprotocols"):
        return None
    origins = socket.headers.getlist("origin")
    authorization = socket.headers.getlist("authorization")
    cookie = socket.cookies.get(_SESSION_COOKIE)
    if authorization:
        if len(authorization) != 1 or origins or cookie is not None:
            return None
        scheme, _, token = authorization[0].partition(" ")
        if scheme.lower() == "bearer" and token.startswith(API_KEY_PREFIX):
            return token
        return None
    if not cookie or cookie.startswith(API_KEY_PREFIX) or len(origins) != 1:
        return None
    host = browser_hosts.get(origins[0])
    # An explicit allowlist plus original Host, not X-Forwarded-* or CORS middleware.
    if host is not None and socket.headers.getlist("host") == [host]:
        return cookie
    return None


async def _can_read(socket: WebSocket, project_id: str, token: str) -> bool:
    state = socket.app.state
    async with asyncio.timeout(_AUTH_TIMEOUT):
        try:
            await authenticate_project_data_actor(socket, state.auth_service, token)
        except HTTPException as error:
            if error.status_code in (401, 403):
                return False
            raise
        # The REST policy grants access to project data, not a per-project ACL.
        # Still check the exact project, including after deletion while connected.
        return await state.project_repository.get_revision(project_id) is not None


async def _stream(
    socket: WebSocket, project_id: str, token: str, subscriber: CommentSubscription
) -> int | None:
    incoming = asyncio.create_task(socket.receive())
    pending = asyncio.create_task(subscriber.receive())
    try:
        while True:
            ready, _ = await asyncio.wait(
                (incoming, pending), timeout=_RECHECK_SECONDS, return_when=asyncio.FIRST_COMPLETED
            )
            if incoming in ready:
                return None if incoming.result()["type"] == "websocket.disconnect" else 1008
            if subscriber.closed:
                raise SubscriptionClosed
            # Recheck on idle and before every event so busy streams cannot extend a grant.
            if not await _can_read(socket, project_id, token):
                return 1008
            if incoming.done():
                continue
            if subscriber.closed:
                raise SubscriptionClosed
            if pending in ready:
                event = pending.result()
                try:
                    async with asyncio.timeout(_SEND_TIMEOUT):
                        await socket.send_json(event.model_dump(mode="json", exclude_none=True))
                except TimeoutError:
                    return 1013
                pending = asyncio.create_task(subscriber.receive())
    finally:
        incoming.cancel()
        pending.cancel()
        await asyncio.gather(incoming, pending, return_exceptions=True)


def comment_event_router(browser_origins: Iterable[str]) -> APIRouter:
    """Prepare a receive-only route; mount separately under the canonical API prefix."""
    browser_hosts = {}
    for origin in browser_origins:
        url = urlsplit(origin)
        if (
            url.scheme in ("http", "https")
            and url.hostname
            and url.username is None
            and origin == f"{url.scheme}://{url.netloc}"
        ):
            browser_hosts[origin] = url.netloc
    router = APIRouter()

    @router.websocket("/projects/{project_id}/comment-events")
    async def comment_events(socket: WebSocket, project_id: str) -> None:
        token = _credential(socket, browser_hosts)
        code = 1008
        try:
            if token is not None and await _can_read(socket, project_id, token):
                hub: CommentEventHub = socket.app.state.comment_event_hub
                with hub.subscribe(project_id) as subscriber:
                    async with asyncio.timeout(_SEND_TIMEOUT):
                        await socket.accept()
                    code = await _stream(socket, project_id, token, subscriber)
        except (WebSocketDisconnect, OSError):
            return
        except SubscriptionClosed:
            code = 1013
        except (SQLAlchemyError, TimeoutError):
            code = 1011
        if code is not None:
            with suppress(WebSocketDisconnect, OSError, TimeoutError):
                async with asyncio.timeout(_SEND_TIMEOUT):
                    await socket.close(code=code)

    return router
