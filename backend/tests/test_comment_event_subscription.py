import asyncio
import json
from contextlib import asynccontextmanager

import pytest
from fastapi import FastAPI

from camera_path.config import Settings
from camera_path.models import Project
from camera_path.repositories import ProjectRepository
from camera_path.repositories.auth import AuthRepository
from camera_path.routers import comment_events
from camera_path.services.api_keys import ApiKeyCreate, ApiKeyService
from camera_path.services.auth import AuthService
from camera_path.services.comment_events import CommentEvent, CommentEventHub

ORIGIN = "https://editor.example.test"
HOST = "editor.example.test"
EDITOR = "editor@example.test"
PASSWORD = "a disposable editor password"


@pytest.fixture
async def sockets(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'event-test.sqlite3'}")
    auth = AuthService(
        AuthRepository(repo.session_factory),
        Settings(
            _env_file=None,
            auth_second_factor="off",
            jwt_secret="a disposable signing secret longer than 32 bytes",
        ),
    )
    project = Project(name="Test project")
    hub = CommentEventHub(queue_size=1)
    app = FastAPI()
    app.state.auth_service = auth
    app.state.api_key_service = ApiKeyService(auth)
    app.state.project_repository = repo
    app.state.comment_event_hub = hub
    app.include_router(comment_events.comment_event_router([ORIGIN, "*"]), prefix="/api/v1")
    try:
        await repo.create(project)
        await auth.create_editor(EDITOR, PASSWORD)
        token = (await auth.login(EDITOR, PASSWORD))["access_token"]
        path = f"/api/v1/projects/{project.id}/comment-events"
        yield app, token, project, path
    finally:
        await repo.close()
    assert not hub._projects


@asynccontextmanager
async def connect(app, url, headers):
    """Drive only the real FastAPI ASGI route, with no listener or external service."""
    path, _, query = url.partition("?")
    scope = {
        "type": "websocket",
        "scheme": "wss",
        "path": path,
        "query_string": query.encode(),
        "headers": [(key.lower().encode(), value.encode()) for key, value in headers.items()],
        "subprotocols": [],
    }
    incoming, outgoing = asyncio.Queue(), asyncio.Queue()
    incoming.put_nowait({"type": "websocket.connect"})
    task = asyncio.create_task(app(scope, incoming.get, outgoing.put))

    async def receive():
        return await asyncio.wait_for(outgoing.get(), 3)

    try:
        yield receive
    finally:
        incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(task, 6)


def browser(token, origin=ORIGIN, host=HOST):
    return {"Host": host, "Origin": origin, "Cookie": f"camera-path-session={token}"}


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def changed(project_id, comment_id="pin"):
    return CommentEvent(
        entity="comment", action="updated", project_id=project_id, comment_id=comment_id
    )


async def assert_event(receive, event):
    frame = await receive()
    assert frame["type"] == "websocket.send"
    assert json.loads(frame["text"]) == event.model_dump(exclude_none=True)


async def test_upgrade_rejects_wrong_origin_transport_role_and_project(sockets):
    app, token, project, path = sockets
    keys = app.state.api_key_service
    worker = await keys.issue(token, ApiKeyCreate(name="worker", role="worker"))
    ordinary_key = await keys.issue(token, ApiKeyCreate(name="agent", role="agent"))
    approved = await keys.issue_local_agent(1234, allow_destructive=True)
    for url, headers in (
        (path, {}),
        (path, browser(token, "https://wrong.example.test")),
        (path, browser(token, "null")),
        (path, browser(token, "*")),
        (path, browser(token, host="other.example.test")),
        (path, {"Cookie": browser(token)["Cookie"]}),
        (path, {**browser(token, host="other.example.test"), "X-Forwarded-Host": HOST}),
        (path, {**browser(token), **bearer(approved)}),
        (path, {**bearer(approved), "Origin": ORIGIN}),
        (path, browser(approved)),
        (path, bearer(worker.api_key)),
        (path, bearer(ordinary_key.api_key)),
        (path, {"X-Forwarded-Authorization": f"Bearer {approved}"}),
        (f"{path}?unused=1", browser(token)),
        (path.replace(project.id, "missing-project"), browser(token)),
    ):
        async with connect(app, url, headers) as receive:
            assert await receive() == {"type": "websocket.close", "code": 1008, "reason": ""}


async def test_socket_delivers_to_editor_and_approved_key_and_closes_on_key_revocation(sockets):
    app, token, project, path = sockets
    keys = app.state.api_key_service
    hub = app.state.comment_event_hub
    key = await keys.issue_local_agent(1234, allow_destructive=True)
    async with (
        connect(app, path, browser(token)) as editor,
        connect(app, path, bearer(key)) as api_key,
    ):
        assert (await editor())["type"] == "websocket.accept"
        assert (await api_key())["type"] == "websocket.accept"
        event = changed(project.id)
        hub.publish_committed(changed("other-project"), event)
        await assert_event(editor, event)
        await assert_event(api_key, event)

        await keys.remove_local_agent_destructive_permission(1234)
        hub.publish_committed(event)
        await assert_event(editor, event)
        assert await api_key() == {"type": "websocket.close", "code": 1008, "reason": ""}


async def test_idle_cookie_socket_closes_after_logout(sockets, monkeypatch):
    app, token, _, path = sockets
    monkeypatch.setattr(comment_events, "_RECHECK_SECONDS", 0.01)
    async with connect(app, path, browser(token)) as editor:
        assert (await editor())["type"] == "websocket.accept"
        await app.state.auth_service.logout(token)
        assert await editor() == {"type": "websocket.close", "code": 1008, "reason": ""}


async def test_socket_overflow_requires_reconnect_and_rest_refresh(sockets):
    app, token, project, path = sockets
    hub = app.state.comment_event_hub
    async with connect(app, path, browser(token)) as editor:
        assert (await editor())["type"] == "websocket.accept"
        hub.publish_committed(changed(project.id), changed(project.id, "next"))
        assert await editor() == {"type": "websocket.close", "code": 1013, "reason": ""}
    async with connect(app, path, browser(token)) as editor:
        assert (await editor())["type"] == "websocket.accept"
        event = changed(project.id, "after-reconnect")
        hub.publish_committed(event)
        await assert_event(editor, event)
