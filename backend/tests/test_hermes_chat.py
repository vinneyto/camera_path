import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest
from starlette.requests import ClientDisconnect
from test_auth import PASSWORD, SECRET, agent_bearer, sign_in
from test_mcp import mcp_client

from camera_path.agent.hermes_client import ALLOWED_TOOLS, HermesClient
from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.mcp_credentials import McpCredentials
from camera_path.mcp_server import create_mcp_app
from camera_path.models import ChatHistoryMessage, MotionProfileUpdate, Project
from camera_path.repositories import ProjectRepository

PROJECT = "camera-demo"
OTHER_PROJECT = "other-camera-demo"


def settings(tmp_path, *, enabled=True):
    return Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'chat.sqlite3'}",
        library_directory=tmp_path / "library",
        auth_second_factor="off",
        jwt_secret=SECRET,
        hermes_chat_enabled=enabled,
        hermes_profiles={
            PROJECT: {"url": "http://127.0.0.1:8643/v1", "api_key": "camera-path-a"},
            OTHER_PROJECT: {"url": "http://127.0.0.1:8644/v1", "api_key": "camera-path-b"},
        },
    )


def chat_path(project_id=PROJECT, *, stream=False):
    suffix = "/stream" if stream else ""
    return f"/api/v1/projects/{project_id}/chat/messages{suffix}"


def revision_header(project):
    return {"If-Match": f'"{project.revision}"'}


def sse(response):
    return [
        (lines[0].removeprefix("event: "), json.loads(lines[1].removeprefix("data: ")))
        for frame in response.text.strip().split("\n\n")
        for lines in [frame.splitlines()]
    ]


def chunk(content=None, finish_reason=None):
    delta = {"content": content} if content is not None else {}
    return (
        f"data: {json.dumps({'choices': [{'delta': delta, 'finish_reason': finish_reason}]})}\n\n"
    )


def reply(text="Done", *, stream=False):
    if stream:
        body = (
            'event: hermes.tool.progress\ndata: {"name":"private tool metadata"}\n\n'
            'data: {"choices":[{"delta":{"reasoning_content":"private reasoning"}}]}\n\n'
            + chunk(text)
            + chunk(finish_reason="stop")
            + "data: [DONE]\n\n"
        )
        return httpx.Response(200, text=body, headers={"Content-Type": "text/event-stream"})
    return httpx.Response(
        200, json={"choices": [{"finish_reason": "stop", "message": {"content": text}}]}
    )


class HermesPeer:
    def __init__(self, run=None, *, tools=None):
        self.run = run
        self.tools = tools
        self.turns = []

    async def respond(self, request):
        profiles = {8643: "camera-path-a", 8644: "camera-path-b"}
        assert request.headers["Authorization"] == f"Bearer {profiles[request.url.port]}"
        if request.method == "GET":
            assert request.url.path == "/v1/toolsets"
            advertised = [{"name": "terminal", "enabled": False, "tools": ["terminal"]}]
            if self.tools is not None:
                advertised.append(
                    {"name": "mcp-camera_path", "enabled": True, "tools": sorted(self.tools)}
                )
            return httpx.Response(200, json={"data": advertised})
        assert request.method == "POST" and request.url.path == "/v1/chat/completions"
        body = json.loads(request.content)
        metadata = json.loads(body["messages"][0]["content"].split("Server context: ")[1])
        assert "X-Hermes-Session-Id" not in request.headers
        assert "X-Hermes-Session-Key" not in request.headers
        assert request.headers["Idempotency-Key"] == metadata["turn_id"]
        assert "tools" not in body and "tool_choice" not in body
        self.turns.append((body, metadata, request.url.port))
        if self.run is not None:
            return await self.run(body, metadata)
        return reply(stream=body["stream"])

    def install(self, app):
        app.state.hermes_chat_agent.client = HermesClient(httpx.MockTransport(self.respond))


@pytest.fixture
async def chat_app(tmp_path):
    configured = settings(tmp_path)
    app = create_app(configured)
    repository = app.state.project_repository
    try:
        await repository.create(Project(id=PROJECT))
        await repository.create(Project(id=OTHER_PROJECT))
        await app.state.auth_service.create_editor("leonid@example.com", PASSWORD)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            headers = {"Authorization": f"Bearer {await sign_in(client)}"}
            yield app, client, headers, configured
    finally:
        await repository.close()


@pytest.mark.parametrize("stream", [False, True])
async def test_hermes_uses_mcp_and_returns_fresh_project_without_replaying(chat_app, stream):
    app, client, headers, configured = chat_app
    repository = app.state.project_repository
    project = await app.state.chat_service.save_user_message(
        PROJECT, "change-speed", "Increase speed", "trajectory"
    )
    key = await McpCredentials(repository.session_factory).issue(
        PROJECT, "hermes-chat", can_write=True
    )
    mcp = create_mcp_app(configured.database_url)

    async def run(body, metadata):
        assert metadata["project_id"] == PROJECT and metadata["message_id"] == "change-speed"
        assert '"scene_object_id": "trajectory"' in body["messages"][-1]["content"]
        async with mcp_client(httpx.ASGITransport(app=mcp), key.token) as (tools, _):
            current = await tools.call_tool("get_project_state", {"project_id": PROJECT})
            result = await tools.call_tool(
                "set_default_speed",
                {
                    "project_id": PROJECT,
                    "speed": 2.5,
                    "expected_revision": current.structuredContent["revision"],
                },
            )
            assert result.isError is False
        return reply("Speed changed", stream=body["stream"])

    peer = HermesPeer(run)
    peer.install(app)
    data = {"id": "change-speed", "message": "Increase speed", "selected_object_id": "trajectory"}
    async with mcp.router.lifespan_context(mcp):
        first = await client.post(
            chat_path(stream=stream), json=data, headers={**headers, **revision_header(project)}
        )
        assert first.status_code == 200, first.text
        current = await repository.get(PROJECT)
        retry = await client.post(
            chat_path(stream=not stream), json=data, headers={**headers, **revision_header(current)}
        )
    assert retry.status_code == 200, retry.text
    streamed, regular = (first, retry) if stream else (retry, first)
    events = sse(streamed)
    assert events == [("delta", {"text": "Speed changed"}), ("result", regular.json())]
    assert regular.json()["compiled"]["motion_profile"]["default_speed"] == 2.5
    assert regular.headers["etag"] == f'"{current.revision}"'
    assert current.revision == project.revision + 2
    assert (await repository.get(PROJECT)).chat_history == current.chat_history
    assert [item.content for item in current.chat_history] == ["Increase speed", "Speed changed"]
    assert len(peer.turns) == 1


async def test_hermes_bounds_history_and_separates_projects_and_cleared_chats(chat_app):
    app, client, headers, _ = chat_app
    peer = HermesPeer()
    peer.install(app)
    repository = app.state.project_repository
    first = await repository.get(PROJECT)
    first.chat_history = [
        ChatHistoryMessage(role="user", content=f"older-{index}-" + "x" * 4_000)
        for index in range(20)
    ]
    first = await repository.commit(first, first.revision)

    response = await client.post(
        chat_path(),
        json={"id": "first", "message": "Same opening"},
        headers={**headers, **revision_header(first)},
    )
    assert response.status_code == 200, response.text
    body, first_context, port = peer.turns[0]
    assert port == 8643
    previous = body["messages"][1:-1]
    assert len(previous) <= 12 and sum(len(item["content"]) for item in previous) <= 24_000
    assert all("older-0-" not in item["content"] for item in previous)

    other = await repository.get(OTHER_PROJECT)
    response = await client.post(
        chat_path(OTHER_PROJECT),
        json={"id": "other", "message": "Same opening"},
        headers={**headers, **revision_header(other)},
    )
    assert response.status_code == 200
    body, context, port = peer.turns[1]
    assert context["chat_id"] != first_context["chat_id"]
    assert context["turn_id"] != first_context["turn_id"]
    assert context["project_id"] == OTHER_PROJECT and port == 8644
    assert len(body["messages"]) == 2

    first = await repository.get(PROJECT)
    cleared = await client.delete(
        f"/api/v1/projects/{PROJECT}/chat", headers={**headers, **revision_header(first)}
    )
    assert cleared.status_code == 204
    fresh = await repository.get(PROJECT)
    assert fresh.chat_history == []
    previous_id = await client.post(
        chat_path(stream=True),
        json={"id": "first", "message": "Same opening"},
        headers={**headers, **revision_header(fresh)},
    )
    assert previous_id.status_code == 409
    response = await client.post(
        chat_path(),
        json={"id": "fresh", "message": "Same opening"},
        headers={**headers, **revision_header(fresh)},
    )
    assert response.status_code == 200
    body, context, _ = peer.turns[2]
    assert context["chat_id"] != first_context["chat_id"]
    assert len(body["messages"]) == 2
    assert [m.id for m in (await repository.get(PROJECT)).chat_history][0] == "fresh"


async def test_hermes_refuses_stale_revision_and_non_editor_credentials(chat_app):
    app, client, headers, _ = chat_app
    peer = HermesPeer()
    peer.install(app)
    before = await app.state.project_repository.get(PROJECT)
    api_key = await agent_bearer(client, headers, allow_destructive=True)
    data = {"id": "attempt", "message": "Change speed"}
    for mode in (False, True):
        response = await client.post(
            chat_path(stream=mode), json=data, headers={**api_key, **revision_header(before)}
        )
        assert response.status_code == 401
    response = await client.post(chat_path(), json=data, headers={**headers, "If-Match": '"12"'})
    assert response.status_code == 409
    assert peer.turns == []
    assert (await app.state.project_repository.get(PROJECT)).chat_history == []


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("retry_mode", ["hermes", "disabled", "unmapped"])
async def test_ambiguous_failure_does_not_resubmit_after_restart(
    chat_app, stream, retry_mode, monkeypatch
):
    app, client, headers, configured = chat_app

    async def interrupted(body, metadata):
        await app.state.timeline_service.update_motion_profile(
            metadata["project_id"], MotionProfileUpdate(default_speed=4)
        )
        if body["stream"]:
            return httpx.Response(
                200, text=chunk("Partial reply"), headers={"Content-Type": "text/event-stream"}
            )
        raise httpx.RemoteProtocolError("private upstream diagnostic")

    peer = HermesPeer(interrupted)
    peer.install(app)
    project = await app.state.project_repository.get(PROJECT)
    data = {"id": "ambiguous", "message": "Run the turn"}
    failed = await client.post(
        chat_path(stream=stream), json=data, headers={**headers, **revision_header(project)}
    )
    if stream:
        assert [event for event, _ in sse(failed)] == ["delta", "error"]
    else:
        assert failed.status_code == 502
        assert "private upstream diagnostic" not in failed.text

    if retry_mode == "disabled":
        configured = configured.model_copy(update={"hermes_chat_enabled": False})
    elif retry_mode == "unmapped":
        configured = configured.model_copy(
            update={"hermes_profiles": {OTHER_PROJECT: configured.hermes_profiles[OTHER_PROJECT]}}
        )
    restarted = create_app(configured)
    if configured.hermes_chat_enabled:
        peer.install(restarted)
    restarted.state.trajectory_agent.api_key = "test-only"

    def unexpected_builtin(**_):
        pytest.fail("Retry dispatched a built-in model turn")

    monkeypatch.setattr("camera_path.agent.trajectory_agent.AsyncOpenAI", unexpected_builtin)
    try:
        saved = await restarted.state.project_repository.get(PROJECT)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=restarted), base_url="http://test"
        ) as second:
            retry = await second.post(
                chat_path(stream=not stream),
                json=data,
                headers={**headers, **revision_header(saved)},
            )
        assert retry.status_code == 409
        assert len(peer.turns) == 1
        assert [item.role for item in saved.chat_history] == ["user"]
        assert saved.motion_profile.default_speed == 4
        assert await restarted.state.project_repository.get(PROJECT) == saved
    finally:
        await restarted.state.project_repository.close()


@pytest.mark.parametrize("stream", [False, True])
async def test_completed_hermes_turn_returns_saved_reply_after_disabling_hermes(
    chat_app, stream, monkeypatch
):
    app, client, headers, configured = chat_app
    peer = HermesPeer()
    peer.install(app)
    repository = app.state.project_repository
    data = {"id": "finished", "message": "Run the turn"}
    sent = await client.post(
        chat_path(),
        json=data,
        headers={**headers, **revision_header(await repository.get(PROJECT))},
    )
    assert sent.status_code == 200
    current = await app.state.timeline_service.update_motion_profile(
        PROJECT, MotionProfileUpdate(default_speed=3)
    )
    api_key = await agent_bearer(client, headers, allow_destructive=True)
    restarted = create_app(configured.model_copy(update={"hermes_chat_enabled": False}))
    restarted.state.trajectory_agent.api_key = "test-only"

    def unexpected_builtin(**_):
        pytest.fail("Retry dispatched a built-in model turn")

    monkeypatch.setattr("camera_path.agent.trajectory_agent.AsyncOpenAI", unexpected_builtin)

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=restarted), base_url="http://test"
        ) as second:
            denied = await second.post(
                chat_path(stream=stream), json=data, headers={**api_key, **revision_header(current)}
            )
            assert denied.status_code == 401
            conflict = await second.post(
                chat_path(stream=stream),
                json={**data, "message": "A different action"},
                headers={**headers, **revision_header(current)},
            )
            assert conflict.status_code == 409
            retry = await second.post(
                chat_path(stream=stream),
                json=data,
                headers={**headers, **revision_header(current)},
            )
        assert retry.status_code == 200, retry.text
        if stream:
            delta, result = sse(retry)
            assert delta == ("delta", {"text": "Done"})
            event, payload = result
            assert event == "result"
        else:
            payload = retry.json()
            assert retry.headers["etag"] == f'"{current.revision}"'
        assert payload["answer"] == "Done"
        assert payload["compiled"]["motion_profile"]["default_speed"] == 3
        assert len(peer.turns) == 1
        assert await restarted.state.project_repository.get(PROJECT) == current
    finally:
        await restarted.state.project_repository.close()


async def test_late_reply_cannot_reappear_after_clear(chat_app):
    app, client, headers, _ = chat_app

    async def cleared(body, metadata):
        await app.state.chat_service.clear_chat(metadata["project_id"])
        return reply()

    peer = HermesPeer(cleared)
    peer.install(app)
    project = await app.state.project_repository.get(PROJECT)
    response = await client.post(
        chat_path(),
        json={"id": "late", "message": "Old chat"},
        headers={**headers, **revision_header(project)},
    )
    assert response.status_code == 409
    assert len(peer.turns) == 1
    assert (await app.state.project_repository.get(PROJECT)).chat_history == []


@pytest.mark.parametrize("spec_version", ["2.3", "2.4"])
async def test_disconnect_closes_upstream_and_keeps_the_turn_claimed(chat_app, spec_version):
    app, client, headers, _ = chat_app
    repository = app.state.project_repository
    closed = asyncio.Event()
    disconnect = asyncio.Event()

    class PendingStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield chunk("Partial").encode()
            await asyncio.Future()

        async def aclose(self):
            await asyncio.sleep(0)
            closed.set()

    async def pending(body, metadata):
        return httpx.Response(
            200, stream=PendingStream(), headers={"Content-Type": "text/event-stream"}
        )

    peer = HermesPeer(pending)
    peer.install(app)
    data = {"message": "User message", "id": "disconnected"}
    request = client.build_request(
        "POST",
        chat_path(stream=True),
        json=data,
        headers={**headers, **revision_header(await repository.get(PROJECT))},
    )
    scope = {
        "type": "http",
        "asgi": {"spec_version": spec_version},
        "method": request.method,
        "path": request.url.path,
        "headers": [(name.lower(), value) for name, value in request.headers.raw],
        "query_string": b"",
    }
    body_sent = False

    async def receive():
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": request.content}
        await disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        if message["type"] == "http.response.start":
            assert message["status"] == 200
            return
        assert b'event: delta\ndata: {"text": "Partial"}' in message["body"]
        if spec_version == "2.4":
            raise OSError("client disconnected")
        disconnect.set()
        await asyncio.Future()

    async with asyncio.timeout(5):
        if spec_version == "2.4":
            with pytest.raises(ClientDisconnect):
                await app(scope, receive, send)
        else:
            await app(scope, receive, send)
    assert closed.is_set()
    project = await repository.get(PROJECT)
    retry = await client.post(
        chat_path(), json=data, headers={**headers, **revision_header(project)}
    )
    assert retry.status_code == 409
    assert len(peer.turns) == 1
    assert [message.role for message in project.chat_history] == ["user"]


async def test_extra_hermes_tools_fail_closed_and_builtin_mode_is_independent(
    chat_app, tmp_path, monkeypatch
):
    app, client, headers, _ = chat_app
    peer = HermesPeer(tools=ALLOWED_TOOLS | {"read_file"})
    peer.install(app)
    project = await app.state.project_repository.get(PROJECT)
    data = {"id": "unsafe-profile", "message": "Ask the agent"}
    response = await client.post(
        chat_path(), json=data, headers={**headers, **revision_header(project)}
    )
    assert response.status_code == 503
    assert peer.turns == []

    builtin = create_app(settings(tmp_path, enabled=False))
    assert builtin.state.hermes_chat_agent is None
    builtin.state.trajectory_agent.api_key = "test-only"

    async def respond(**_):
        return SimpleNamespace(output=[], output_text="Built-in reply")

    monkeypatch.setattr(
        "camera_path.agent.trajectory_agent.AsyncOpenAI",
        lambda **_: SimpleNamespace(responses=SimpleNamespace(create=respond)),
    )
    repository: ProjectRepository = builtin.state.project_repository
    try:
        project = await repository.get(PROJECT)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=builtin), base_url="http://test"
        ) as local:
            response = await local.post(
                chat_path(),
                json={**data, "id": "builtin"},
                headers={**headers, **revision_header(project)},
            )
        assert response.status_code == 200
        assert response.json()["answer"] == "Built-in reply"
    finally:
        await repository.close()
