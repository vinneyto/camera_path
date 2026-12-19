import asyncio
import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import text

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.models import Project
from camera_path.repositories import ProjectRepository

OWNER = "owner@example.invalid"
OTHER = "other@example.invalid"
PASSWORD = "a disposable editor password"
JWT = "local test JWT signing material only"
HERMES_KEY = "fixture-only-hermes-api-key-for-loopback-runs"
PRIVATE_TEXT = "sentinel private #321 task text"


def bearer(secret):
    return {"Authorization": f"Bearer {secret}"}


def settings_for(tmp_path, hermes_origin="http://127.0.0.1:1", *, owner_username=OWNER):
    return Settings(
        _env_file=None,
        auth_second_factor="off",
        library_directory=tmp_path / "library",
        jwt_secret=JWT,
        comment_events={
            "editor_username": owner_username,
            "hermes_origin": hermes_origin,
            "hermes_api_key": HERMES_KEY,
        },
    )


def client_for(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


@pytest.fixture
async def rig(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'events.sqlite3'}")
    await repo.initialize()
    project = await repo.create(Project(name="Staging test"))
    app = create_app(settings_for(tmp_path), repo)
    auth = app.state.auth_service
    await auth.create_editor(OWNER, PASSWORD)
    async with client_for(app) as client:
        result = await client.post(
            "/api/v1/auth/login", json={"username": OWNER, "password": PASSWORD}
        )
        assert result.status_code == 200
        yield repo, project, app, client, bearer(result.json()["access_token"])
    await repo.close()


def pins_path(project):
    return f"/api/v1/projects/{project.id}/comment-pins"


def message(*, first=False, **fields):
    result = {"text": PRIVATE_TEXT, "client_message_id": str(uuid4()), **fields}
    if first:
        result["position"] = [1, 2, 3]
    return result


async def submit(client, path, auth, payload, etag=None):
    if etag is None:
        source = path.split("/comment-pins")[0] + "/comment-pins"
        etag = (await client.get(source)).headers["etag"]
    return await client.post(path, headers={**auth, "If-Match": etag}, json=payload)


async def outbox(repo):
    async with repo.session_factory() as session:
        rows = await session.execute(
            text("SELECT * FROM comment_event_outbox ORDER BY project_revision")
        )
        return [dict(row) for row in rows.mappings()]


async def start_http(handle):
    async def accept(reader, writer):
        try:
            request_line = (await reader.readline()).decode().strip()
            headers = {}
            while (line := await reader.readline()) != b"\r\n":
                if not line:
                    return
                name, value = line.decode().split(":", 1)
                headers[name.lower()] = value.strip()
            body = await reader.readexactly(int(headers.get("content-length", 0)))
            response = await handle(request_line, headers, body)
            writer.write(response)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    return await asyncio.start_server(accept, "127.0.0.1", 0)


def origin(server):
    return f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"


def accepted(run_id, *, replayed=False, status="queued"):
    body = json.dumps({"run_id": run_id, "status": status, "replayed": replayed}).encode()
    return runs_response(202, body)


def runs_response(status, body):
    return (
        f"HTTP/1.1 {status} Fixture\r\nConnection: close\r\n"
        f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n".encode()
        + body
    )


async def seed_v3(repo, service, owner, saved, *, attempts=1, **overrides):
    """Simulate a row from the old release; the new app never creates it."""
    from camera_path.persistence.comment_events import CommentEventRecord as Event
    from camera_path.services.comment_events import now_ms

    row = dict(
        event_id=str(uuid4()),
        project_id=owner.id,
        pin_id=saved["pin"]["id"],
        message_id=saved["message"]["id"],
        version=3,
        project_revision=1,
        has_annotation=False,
        created_at_ms=now_ms(),
        attempts=attempts,
        next_attempt_ms=0,
        publisher_username=OWNER,
        hermes_destination=service._destination if attempts else None,
        hermes_input=f"original frozen v3 wire input\n{saved['message']['text']}"
        if attempts
        else None,
    )
    row.update(overrides)
    async with repo.session_factory.begin() as session:
        session.add(Event(**row))
    return row


async def test_already_attempted_runs_retry_byte_stable_and_settle_once(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, _, client, owner = rig
    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201 and await outbox(repo) == []
    packets = []
    run_id = "run_" + uuid4().hex
    stock_status = "queued"

    async def handle(line, headers, raw):
        assert headers["authorization"] == f"Bearer {HERMES_KEY}"
        if line.startswith("POST "):
            packets.append((line, headers["idempotency-key"], raw))
            return b"" if len(packets) == 1 else accepted(run_id, replayed=True)
        assert line == f"GET /v1/runs/{run_id} HTTP/1.1"
        return runs_response(
            200,
            json.dumps(
                {
                    "run_id": run_id,
                    "session_id": run_id,
                    "status": stock_status,
                    "output": "Kept the original v3 receipt",
                }
            ).encode(),
        )

    async with await start_http(handle) as server:
        settings = settings_for(tmp_path, origin(server))
        service = create_app(settings, repo).state.comment_events.legacy
        old = await seed_v3(repo, service, project, saved.json())
        clock = old["created_at_ms"] + 100
        monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
        async with service.client() as hermes:
            assert await service.dispatch_once(hermes)
        (ambiguous,) = await outbox(repo)
        assert ambiguous["attempts"] == 2 and ambiguous["hermes_run_id"] is None
        async with repo.session_factory.begin() as session:
            await session.execute(text(
                "UPDATE comment_messages "
                "SET document=json_set(document, '$.text', 'edited after dispatch')"
            ))
        clock = ambiguous["next_attempt_ms"]
        wrong_destination = create_app(settings_for(tmp_path), repo).state.comment_events.legacy
        async with wrong_destination.client() as hermes:
            assert not await wrong_destination.dispatch_once(hermes)
        shared_listener = Settings.model_validate(
            {
                **settings.model_dump(by_alias=True),
                "hermes_chat_enabled": True,
                "hermes_profiles": {
                    project.id: {"url": origin(server) + "/v1", "api_key": HERMES_KEY}
                },
            }
        )
        restarted = create_app(shared_listener, repo).state.comment_events.legacy
        async with restarted.client() as hermes:
            assert sorted(
                await asyncio.gather(
                    restarted.dispatch_once(hermes), restarted.dispatch_once(hermes)
                )
            ) == [False, True]
            assert await restarted.poll_once(hermes)
            path = f"{pins_path(project)}/{saved.json()['pin']['id']}/thread"
            assert (await client.get(path, headers=owner)).json()["pin"][
                "status"
            ] == "not_in_progress"
            clock = (await outbox(repo))[0]["next_attempt_ms"]
            stock_status = "running"
            assert await restarted.poll_once(hermes)
            assert (await client.get(path, headers=owner)).json()["pin"]["status"] == "in_progress"
            clock = (await outbox(repo))[0]["next_attempt_ms"]
            stock_status = "completed"
            await asyncio.gather(restarted.poll_once(hermes), service.poll_once(hermes))
    assert (
        packets
        == [("POST /v1/runs HTTP/1.1", f"camera-path.comment.v3:{old['event_id']}", packets[0][2])]
        * 2
    )
    assert json.loads(packets[0][2]) == {"input": old["hermes_input"]}
    result = (await client.get(path, headers=owner)).json()
    assert result["pin"]["status"] == "in_progress"
    assert len(result["messages"]) == 2
    assert result["messages"][-1]["id"] == old["event_id"]
    assert result["messages"][-1]["author_kind"] == "local_agent"
    assert (await outbox(repo))[0]["hermes_observation"] == "settled"


async def test_cutover_will_not_replay_old_unattempted_or_expired_work(rig):
    repo, project, app, client, owner = rig
    service = app.state.comment_events.legacy
    for kwargs in (
        {"attempts": 0},
        {"version": 2},
        {"created_at_ms": 1},
        {"publisher_username": OTHER},
        {"attempts": 2, "hermes_input": None},
    ):
        saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
        assert saved.status_code == 201
        await seed_v3(repo, service, project, saved.json(), **kwargs)

    def no_network(_):
        raise AssertionError("Excluded v3 data must not reach stock Hermes")

    before = await outbox(repo)
    async with httpx.AsyncClient(transport=httpx.MockTransport(no_network)) as hermes:
        assert not await service.dispatch_once(hermes)
        assert not await service.poll_once(hermes)
    assert await outbox(repo) == before


@pytest.mark.parametrize(
    "fields",
    [
        {"status": "failed"},
        {"status": "completed", "partial": True},
        {"status": "completed", "session_id": "run_wrong"},
    ],
)
async def test_old_receipt_must_be_exact_and_complete(rig, fields):
    repo, project, app, client, owner = rig
    service = app.state.comment_events.legacy
    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    run_id = "run_" + uuid4().hex
    await seed_v3(repo, service, project, saved.json(), delivered_at_ms=1, hermes_run_id=run_id)

    def handle(request):
        assert request.method == "GET" and request.url.path == f"/v1/runs/{run_id}"
        return httpx.Response(
            200,
            json={"run_id": run_id, "session_id": run_id, "output": "Never post this", **fields},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as hermes:
        assert await service.poll_once(hermes)
        assert not await service.poll_once(hermes)
    after = await client.get(
        f"{pins_path(project)}/{saved.json()['pin']['id']}/thread", headers=owner
    )
    assert after.headers["etag"] == saved.headers["etag"]
    assert after.json() == {"pin": saved.json()["pin"], "messages": [saved.json()["message"]]}


async def test_disabled_has_no_route_or_public_contract_change(rig):
    repo, project, enabled, _, owner = rig
    disabled = create_app(Settings(_env_file=None, jwt_secret=JWT, auth_second_factor="off"), repo)
    path = f"/internal/comment-events/{uuid4()}"
    assert enabled.openapi() == disabled.openapi()
    async with client_for(disabled) as client:
        for suffix in ("", "/annotation"):
            for auth in ({}, owner, bearer(HERMES_KEY)):
                not_found = await client.get(path + suffix, headers=auth)
                assert not_found.status_code == 404
                assert "www-authenticate" not in not_found.headers
        saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
        assert saved.status_code == 201
    assert await outbox(repo) == []


def test_opt_in_configuration(tmp_path, monkeypatch):
    fresh = Settings(_env_file=None)
    assert fresh.comment_events is None
    stage = settings_for(tmp_path).comment_events
    assert stage is not None
    assert stage.editor_username == OWNER
    monkeypatch.setenv(
        "CAMERA_PATH_COMMENT_EVENTS",
        json.dumps(
            {
                **stage.model_dump(mode="json"),
                "hermes_api_key": HERMES_KEY,
            }
        ),
    )
    assert Settings(_env_file=None).comment_events == stage
    assert (
        Settings(_env_file=None, environment="production", auth_email_delivery="ses").comment_events
        == stage
    )
    with pytest.raises(ValidationError, match="Production requires Authentik"):
        Settings(_env_file=None, environment="production", auth_second_factor="off")
    monkeypatch.delenv("CAMERA_PATH_COMMENT_EVENTS")
    with pytest.raises(ValidationError, match="another application secret"):
        Settings(_env_file=None, jwt_secret=HERMES_KEY, comment_events=stage)
    for key, invalid in (
        ("editor_username", OWNER.upper()),
        ("hermes_origin", "http://localhost:8642"),
        ("hermes_origin", "http://127.0.0.1:***@outside.invalid"),
        ("hermes_origin", "http://127.0.0.1:8642/v1"),
        ("hermes_origin", "http://127.0.0.1:8642?override"),
        ("hermes_origin", "http://127.0.0.1:8642#fragment"),
        ("hermes_origin", "http://127.0.0.1:65536"),
        ("hermes_origin", "http://2130706433:8642"),
        ("hermes_origin", "https://outside.invalid:8642"),
        ("hermes_api_key", "with space"),
        ("reader_socket", "/run/obsolete/reader.sock"),
        ("read_secret", HERMES_KEY),
        ("project_id", str(uuid4())),
        ("receiver_socket", "/run/obsolete/relay.sock"),
    ):
        raw = {**stage.model_dump(), key: invalid}
        with pytest.raises(ValidationError):
            Settings(_env_file=None, comment_events=raw)


def test_legacy_and_project_chat_may_share_the_same_stock_listener_but_not_the_peer_key(tmp_path):
    stage = settings_for(tmp_path, "http://127.0.0.1:8898").comment_events
    assert stage is not None
    comment = stage.model_dump()
    profiles = {"fixture": {"url": "http://127.0.0.1:8898/v1", "api_key": HERMES_KEY}}
    settings = Settings(
        _env_file=None, hermes_chat_enabled=True, hermes_profiles=profiles, comment_events=comment
    )
    assert settings.comment_events is not None
    assert settings.comment_events.hermes_api_key == settings.hermes_profiles["fixture"].api_key
    with pytest.raises(
        ValidationError, match="another application secret|different Hermes listener"
    ):
        Settings(
            _env_file=None,
            hermes_profiles=profiles,
            comment_events={**comment, "hermes_origin": "http://127.0.0.1:8899"},
        )
    with pytest.raises(ValidationError, match="another application secret"):
        Settings(
            _env_file=None,
            hermes_profiles=profiles,
            comment_events={
                "editor_username": OWNER,
                "gateway_socket": tmp_path / "gateway.sock",
                "gateway_peer_key": HERMES_KEY,
            },
        )
