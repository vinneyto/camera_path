import asyncio
import json
from base64 import b64encode
from contextlib import asynccontextmanager
from io import BytesIO
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from PIL import Image
from sqlalchemy import text

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.models import Project
from camera_path.repositories import ProjectRepository
from camera_path.routers import comment_events
from camera_path.services.api_keys import ApiKeyCreate
from camera_path.services.comment_events import CommentEvent

ORIGIN = "https://editor.example.test"
HOST = "editor.example.test"
EDITOR = "editor@example.test"
PASSWORD = "a disposable editor password"


@pytest.fixture
async def app_parts(tmp_path):
    db_url = f"sqlite+aiosqlite:///{tmp_path / 'event-test.sqlite3'}"
    repo = ProjectRepository(db_url)
    settings = Settings(
        _env_file=None,
        database_url=db_url,
        library_directory=tmp_path / "library",
        auth_second_factor="off",
        jwt_secret="a disposable signing secret longer than 32 bytes",
        comment_event_browser_origins=ORIGIN,
    )
    try:
        yield repo, settings
    finally:
        await repo.close()


@pytest.fixture
async def sockets(app_parts):
    repo, settings = app_parts
    app = create_app(settings, repo)
    auth = app.state.auth_service
    project = Project(name="Test project")
    await repo.create(project)
    await auth.create_editor(EDITOR, PASSWORD)
    token = (await auth.login(EDITOR, PASSWORD))["access_token"]
    path = f"/api/v1/projects/{project.id}/comment-events"
    yield app, token, project, path
    assert not app.state.comment_event_hub._projects


@asynccontextmanager
async def connect(app, url, headers, *, first_frame=None):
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
    if first_frame is not None:
        incoming.put_nowait({"type": "websocket.receive", "text": first_frame})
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
        (path, bearer(token)),
        (path, bearer(worker.api_key)),
        (path, bearer(ordinary_key.api_key)),
        (path, {"X-Forwarded-Authorization": f"Bearer {approved}"}),
        (path, {**browser(token), "Sec-WebSocket-Protocol": "unsupported"}),
        (f"{path}?unused=1", browser(token)),
        (path.replace(project.id, "missing-project"), browser(token)),
    ):
        async with connect(app, url, headers) as receive:
            assert await receive() == {"type": "websocket.close", "code": 1008, "reason": ""}
    async with connect(app, path.removeprefix("/api/v1"), browser(token)) as receive:
        assert await receive() == {"type": "websocket.close", "code": 1000, "reason": ""}


async def test_cookie_opt_in_and_receive_only(sockets, app_parts):
    app, token, _, path = sockets
    async with connect(app, path, browser(token), first_frame="unexpected") as receive:
        assert (await receive())["type"] == "websocket.accept"
        assert await receive() == {"type": "websocket.close", "code": 1008, "reason": ""}

    repo, settings = app_parts
    settings.comment_event_browser_origins = ""
    settings.cors_origins = ORIGIN
    default_app = create_app(settings, repo)
    async with connect(default_app, path, browser(token)) as receive:
        assert await receive() == {"type": "websocket.close", "code": 1008, "reason": ""}


async def test_socket_delivers_to_editor_and_approved_key_and_closes_on_key_revocation(sockets):
    app, token, project, path = sockets
    keys = app.state.api_key_service
    hub = app.state.comment_event_hub
    key = await keys.issue_local_agent(1234)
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

        await keys.issue_local_agent(1234)  # Rotation revokes this exact key, not its UID.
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
    hub._queue_size = 1
    async with connect(app, path, browser(token)) as editor:
        assert (await editor())["type"] == "websocket.accept"
        hub.publish_committed(changed(project.id), changed(project.id, "next"))
        assert await editor() == {"type": "websocket.close", "code": 1013, "reason": ""}
    async with connect(app, path, browser(token)) as editor:
        assert (await editor())["type"] == "websocket.accept"
        event = changed(project.id, "after-reconnect")
        hub.publish_committed(event)
        await assert_event(editor, event)


@pytest.mark.parametrize("origin", ["*", "https://*.example.test", ORIGIN + "/"])
def test_invalid_origin_configuration_fails_closed(app_parts, origin):
    repo, settings = app_parts
    settings.comment_event_browser_origins = origin
    with pytest.raises(ValueError, match="COMMENT_EVENT_BROWSER_ORIGINS"):
        create_app(settings, repo)


def note(text, **extra):
    return {"client_message_id": str(uuid4()), "text": text, **extra}


def screenshot():
    png = BytesIO()
    Image.new("RGB", (8, 8)).save(png, "PNG")
    identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    return {
        "version": 1,
        "css_width": 8,
        "css_height": 8,
        "raster_width": 8,
        "raster_height": 8,
        "view_matrix": identity,
        "projection_matrix": identity,
        "ndc_depth": "minus_one_to_one",
        "strokes": [{"color": "#FF3300", "width_css_px": 1, "points": [[0.5, 0.5]]}],
        "png_base64": b64encode(png.getvalue()).decode(),
    }


async def test_rest_mutations_fan_out_to_the_native_writer_and_browser(sockets):
    app, token, project, path = sockets
    key = await app.state.api_key_service.issue_local_agent(1234, allow_destructive=True)
    base = path.removesuffix("/comment-events")
    pins = base + "/comment-pins"
    async with (
        AsyncClient(transport=ASGITransport(app=app), base_url=ORIGIN, headers=bearer(key)) as rest,
        connect(app, path, browser(token)) as editor,
        connect(app, path, bearer(key)) as writer,
    ):
        assert (await writer())["type"] == (await editor())["type"] == "websocket.accept"
        tag = (await rest.get(pins)).headers["etag"]

        async def mutate(method, url, status, data=None):
            nonlocal tag
            response = await rest.request(method, url, headers={"If-Match": tag}, json=data)
            assert response.status_code == status, response.text
            tag = response.headers["etag"]
            return response.json() if response.content else None

        async def both(event):
            await assert_event(writer, event)
            await assert_event(editor, event)

        obj = await mutate("POST", base + "/scene-objects", 201, {"primitive": '{"type":"cube"}'})
        first = await mutate("POST", pins + "/thread", 201, note("first", position=[1, 2, 3]))
        pin = first["pin"]["id"]
        root = first["message"]["id"]
        thread = f"{pins}/{pin}/thread"

        def comment(action):
            return CommentEvent.comment(action, project.id, pin)

        def message(action, msg):
            return CommentEvent.message(action, project.id, pin, msg)

        await both(comment("created"))
        await both(message("created", root))
        assert (await rest.get(thread)).json()["messages"] == [first["message"]]
        reply = await mutate("POST", thread, 201, note("private reply"))
        reply_id = reply["message"]["id"]
        await both(message("created", reply_id))

        await mutate(
            "PATCH",
            f"{pins}/{pin}",
            200,
            {
                "position": [2, 3, 4],
                "scene_object_id": obj["id"],
                "text": "edited pin",
            },
        )
        await both(comment("updated"))
        await both(message("updated", root))
        await mutate("DELETE", base + f"/scene-objects/{obj['id']}", 204)
        await both(comment("updated"))
        assert (await rest.get(thread)).json()["pin"]["scene_object_id"] is None

        message_url = f"{thread}/messages/{reply_id}"
        await mutate("PATCH", message_url, 200, {"text": "edited private reply"})
        await both(message("updated", reply_id))
        attachment = await mutate("POST", message_url + "/annotation", 201, screenshot())
        await both(message("updated", reply_id))
        assert attachment["message"]["attachments"]
        await mutate("DELETE", message_url + "/annotation", 204)
        await both(message("updated", reply_id))
        await mutate("DELETE", message_url, 204)
        await both(message("deleted", reply_id))
        assert [m["id"] for m in (await rest.get(thread)).json()["messages"]] == [root]

        await mutate("PUT", thread + "/workflow", 200, {"status": "in_progress"})
        await both(comment("updated"))
        await mutate("PUT", thread + "/workflow", 200, {"status": "done", "solution": "fixed"})
        await both(comment("updated"))
        solution_id = (await rest.get(thread)).json()["messages"][-1]["id"]
        await both(message("created", solution_id))
        followup = await mutate("POST", thread, 201, note("reopen"))
        await both(comment("updated"))
        await both(message("created", followup["message"]["id"]))

        # A marker move changes collection visibility, not the identity of its history.
        lift = {
            "client_conversion_id": str(uuid4()),
            "marker_id": pin,
            "destination": "anchor",
            "lift": 1,
        }
        await mutate("POST", pins + "/convert", 200, lift)
        await both(comment("deleted"))
        await mutate("POST", pins + "/convert", 200, lift)  # Existing receipt; no new frame.
        await mutate(
            "POST",
            pins + "/convert",
            200,
            {
                "client_conversion_id": str(uuid4()),
                "marker_id": pin,
                "destination": "comment",
            },
        )
        await both(comment("created"))
        assert (await rest.get(thread)).json()["messages"][-1] == followup["message"]
        await mutate("DELETE", f"{pins}/{pin}", 204)
        await both(comment("deleted"))

        plain = await mutate("POST", pins, 201, {"text": "plain", "position": [0, 0, 0]})
        pin = plain["id"]
        await both(comment("created"))
        await both(message("created", pin))
        await mutate("POST", base + "/reset", 200)
        await both(comment("deleted"))
        assert (await rest.get(pins)).json() == []


async def test_shared_proposal_notifies_every_peer_once_after_commit(sockets):
    app, token, project, path = sockets
    base = path.removesuffix("/comment-events")
    pins = base + "/comment-pins"
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url=ORIGIN,
        headers=bearer(token),
    ) as rest:
        tag = (await rest.get(pins)).headers["etag"]
        peers = []
        for label in ("one", "two"):
            pin = await rest.post(
                pins, json={"text": label, "position": [0, 0, 0]}, headers={"If-Match": tag}
            )
            assert pin.status_code == 201
            peers.append(pin.json()["id"])
            tag = pin.headers["etag"]
        peers.sort()
        drafts = [f"{pins}/{pin}/thread/scene-diff" for pin in peers]
        body = {
            "pin_ids": peers,
            "operations": [
                {
                    "op": "create_model",
                    "object_id": str(uuid4()),
                    "data": {"name": "Proposal cube", "primitive": {"type": "cube"}},
                }
            ],
        }
        author = base + "/comment-scene-diffs"
        async with connect(app, path, browser(token)) as receive:
            assert (await receive())["type"] == "websocket.accept"
            repo = app.state.project_repository
            async with repo.session_factory.begin() as session:
                await session.execute(
                    text("""
                    CREATE TRIGGER reject_second_link BEFORE UPDATE OF proposal_id ON comment_pins
                    WHEN NEW.id=(SELECT max(id) FROM comment_pins)
                    BEGIN SELECT RAISE(ABORT, 'fixture link failure'); END
                """)
                )
            failed = await rest.post(author, json=body)
            assert failed.status_code == 500
            assert (await rest.get(author)).json()["proposals"] == []
            for draft in drafts:
                assert (await rest.get(draft)).json()["state"] == "none"
            async with repo.session_factory.begin() as session:
                assert (
                    await session.execute(text("SELECT count(*) FROM scene_proposals"))
                ).scalar() == 0
                await session.execute(text("DROP TRIGGER reject_second_link"))
            created = await rest.post(author, json=body)
            assert created.status_code == 201
            for peer, draft in zip(peers, drafts, strict=True):
                await assert_event(receive, changed(project.id, peer))
                assert (await rest.get(draft)).json() == created.json()
            reviewed = {"proposal_id": created.json()["proposal_id"], "revision": 1}
            applied = await rest.post(
                drafts[1] + "/apply", json=reviewed, headers={"If-Match": tag}
            )
            assert applied.status_code == 200
            for peer, draft in zip(peers, drafts, strict=True):
                await assert_event(receive, changed(project.id, peer))
                assert (await rest.get(draft)).json()["receipt"] == applied.json()
            replay = await rest.post(drafts[0] + "/apply", json=reviewed, headers={"If-Match": tag})
            assert replay.json() == applied.json()
            # A subsequent known event proves replay did not enqueue a peer invalidation.
            edited = await rest.patch(
                f"{pins}/{peers[1]}",
                json={"position": [1, 0, 0]},
                headers={"If-Match": applied.headers["etag"]},
            )
            assert edited.status_code == 200
            await assert_event(receive, changed(project.id, peers[1]))


async def test_receipt_replay_noop_and_rolled_back_write_do_not_emit(sockets):
    app, token, project, path = sockets
    pins = path.removesuffix("/comment-events") + "/comment-pins"
    repo = app.state.project_repository
    async with (
        AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url=ORIGIN,
            headers=bearer(token),
        ) as rest,
        connect(app, path, browser(token)) as receive,
    ):
        assert (await receive())["type"] == "websocket.accept"
        initial = (await rest.get(pins)).headers["etag"]
        payload = note("first", position=[0, 0, 0])
        create = pins + "/thread"
        first = await rest.post(create, json=payload, headers={"If-Match": initial})
        assert first.status_code == 201, first.text
        pin = first.json()["pin"]["id"]
        await assert_event(receive, CommentEvent.comment("created", project.id, pin))
        await assert_event(receive, CommentEvent.message("created", project.id, pin, pin))
        replay = await rest.post(create, json=payload, headers={"If-Match": initial})
        assert replay.json() == first.json()
        assert replay.headers["etag"] == first.headers["etag"]
        unchanged = await rest.patch(
            f"{pins}/{pin}",
            json={"text": "first", "position": [0, 0, 0]},
            headers={"If-Match": first.headers["etag"]},
        )
        assert unchanged.status_code == 200
        tag = unchanged.headers["etag"]
        # The receipt is inserted at transaction exit, after pin/message inserts have flushed.
        async with repo.session_factory.begin() as session:
            await session.execute(
                text("""
                CREATE TRIGGER reject_test_receipt BEFORE INSERT ON comment_submissions
                BEGIN SELECT RAISE(ABORT, 'test receipt rollback'); END
            """)
            )
        failed = await rest.post(
            create, json=note("must roll back", position=[0, 1, 0]), headers={"If-Match": tag}
        )
        assert failed.status_code == 500
        listed = await rest.get(pins)
        assert listed.headers["etag"] == tag
        assert [p["id"] for p in listed.json()] == [pin]

        # The next real commit must deliver the next frame, with no spurious frames ahead.
        moved = await rest.patch(
            f"{pins}/{pin}", json={"position": [0, 1, 0]}, headers={"If-Match": tag}
        )
        assert moved.status_code == 200
        await assert_event(receive, CommentEvent.comment("updated", project.id, pin))
