import asyncio
import base64
import hmac
import json
from io import BytesIO
from uuid import UUID, uuid4

import httpx
import pytest
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import text

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.models import Project
from camera_path.repositories import ProjectRepository

OWNER = "owner@example.invalid"
OTHER = "other@example.invalid"
PASSWORD = "a disposable editor password"
SIGNING = "TnC4jLb8fQ_A2zR5YeP0hs3nVyEcZlWkUiBdGxj6a9F"
READER = "b7XnVzc4A0Kq_258MNLpOvaThY1sE3IWZSTPdFGxJYo"
JWT = "local test JWT signing material only"
PRIVATE_TEXT = "sentinel private #321 task text"


def bearer(secret):
    return {"Authorization": f"Bearer {secret}"}


def settings_for(tmp_path, project_id, *, owner_username=OWNER):
    return Settings(
        _env_file=None,
        auth_second_factor="off",
        library_directory=tmp_path / "library",
        jwt_secret=JWT,
        comment_events={
            "project_id": project_id,
            "editor_username": owner_username,
            "receiver_socket": tmp_path / "r.sock",
            "signing_secret": SIGNING,
            "read_secret": READER,
        },
    )


def client_for(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


@pytest.fixture
async def rig(tmp_path):
    repo = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'events.sqlite3'}")
    await repo.initialize()
    project = await repo.create(Project(name="Staging test"))
    app = create_app(settings_for(tmp_path, project.id), repo)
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


async def start_relay(path, handle):
    async def accept(reader, writer):
        try:
            request_line = (await reader.readline()).decode().strip()
            headers = {}
            while (line := await reader.readline()) != b"\r\n":
                if not line:
                    return
                name, value = line.decode().split(":", 1)
                headers[name.lower()] = value.strip()
            body = await reader.readexactly(int(headers["content-length"]))
            response = await handle(request_line, headers, body)
            writer.write(response)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    return await asyncio.start_unix_server(accept, path)


async def test_committed_thread_message_is_signed_over_unix_socket(rig, tmp_path):
    repo, project, app, client, owner = rig
    seen = asyncio.Queue()

    async def handle(line, headers, body):
        event = json.loads(body)
        private = f"/internal/comment-events/{event['event_id']}"
        read = await client.get(private, headers=bearer(READER))
        await seen.put((line, headers, body, read))
        return b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"

    async with await start_relay(tmp_path / "r.sock", handle), app.router.lifespan_context(app):
        path = pins_path(project) + "/thread"
        saved = await submit(client, path, owner, message(first=True))
        assert saved.status_code == 201
        try:
            line, headers, body, read = await asyncio.wait_for(seen.get(), 3)
        except TimeoutError:
            pytest.fail("A committed, opted-in owner thread message did not reach the Unix relay")
        event = json.loads(body)
        submitted = saved.json()
        assert line == "POST /camera-path/events HTTP/1.1"
        for key in ("event_id", "project_id", "pin_id", "message_id"):
            assert str(UUID(event[key])) == event[key]
        assert event == {
            "type": "comment.message.created",
            "version": 1,
            "event_id": event["event_id"],
            "project_id": project.id,
            "pin_id": submitted["pin"]["id"],
            "message_id": submitted["message"]["id"],
            "project_revision": int(saved.headers["etag"].strip('"')),
            "has_annotation": False,
        }
        assert PRIVATE_TEXT.encode() not in body
        assert headers["content-type"] == "application/json"
        assert "authorization" not in headers
        attempt = headers["x-camera-path-timestamp"]
        created = headers["x-camera-path-event-created-ms"]
        assert attempt.isdigit() and int(attempt) >= int(created) // 1000
        assert int(created) == submitted["message"]["created_at"]
        signature = hmac.digest(SIGNING.encode(), f"{attempt}.{created}.".encode() + body, "sha256")
        assert headers["x-camera-path-signature"] == f"v1={signature.hex()}"
        assert read.status_code == 200
        assert read.json() == {"event": event, "message": submitted["message"]}
        assert read.headers["cache-control"] == "private, no-store"
        async with asyncio.timeout(3):
            while not (await outbox(repo))[0]["delivered_at_ms"]:
                await asyncio.sleep(0.01)


async def test_outbox_excludes_replays_stale_failed_other_editor_and_legacy(rig, tmp_path, caplog):
    repo, project, _, client, owner = rig
    pins = pins_path(project)
    old_tag = (await client.get(pins)).headers["etag"]
    data = message(first=True)
    first = await submit(client, pins + "/thread", owner, data, old_tag)
    assert first.status_code == 201
    (initial_row,) = await outbox(repo)
    assert initial_row["attempts"] == 0
    assert (await submit(client, pins + "/thread", owner, data, old_tag)).json() == first.json()
    thread = f"{pins}/{first.json()['pin']['id']}/thread"
    assert (await submit(client, thread, owner, message(), old_tag)).status_code == 409
    mismatch = create_app(settings_for(tmp_path, project.id, owner_username=OTHER), repo)
    async with client_for(mismatch) as other:
        assert (await submit(other, thread, owner, message())).status_code == 201
        assert (
            await submit(other, pins + "/thread", owner, message(first=True))
        ).status_code == 201
    assert (
        await submit(client, pins, owner, {"position": [0, 0, 0], "text": "legacy"})
    ).status_code == 201
    tag = (await client.get(pins)).headers["etag"]
    completed = await client.put(
        thread + "/workflow",
        headers={**owner, "If-Match": tag},
        json={"status": "done", "solution": "explicit workflow solution"},
    )
    assert completed.status_code == 200
    outside = await repo.create(Project(name="Unconfigured project"))
    assert (
        await submit(client, pins_path(outside) + "/thread", owner, message(first=True))
    ).status_code == 201
    assert await outbox(repo) == [initial_row]
    tag = (await client.get(pins)).headers["etag"]
    unchanged = (await client.get(thread, headers=owner)).json()
    # Fail the outbox insert specifically: both message and revision must roll back.
    async with repo.session_factory.begin() as session:
        await session.execute(
            text(
                "CREATE TRIGGER fail_event BEFORE INSERT ON comment_event_outbox "
                "BEGIN SELECT RAISE(ABORT, 'outbox fixture failure'); END"
            )
        )
    failed = await submit(client, thread, owner, message(), tag)
    assert failed.status_code == 500
    assert PRIVATE_TEXT not in failed.text and PRIVATE_TEXT not in caplog.text
    assert await outbox(repo) == [initial_row]
    state = await client.get(thread, headers=owner)
    assert state.json() == unchanged and state.headers["etag"] == tag


def annotation():
    png = BytesIO()
    Image.new("RGB", (2, 2), "teal").save(png, "PNG")
    png = png.getvalue()
    matrix = [1 if i % 5 == 0 else 0 for i in range(16)]
    return png, {
        "version": 1,
        "css_width": 2,
        "css_height": 2,
        "raster_width": 2,
        "raster_height": 2,
        "view_matrix": matrix,
        "projection_matrix": matrix,
        "ndc_depth": "minus_one_to_one",
        "strokes": [{"color": "#FF0000", "width_css_px": 1, "points": [[0.5, 0.5]]}],
        "png_base64": base64.b64encode(png).decode(),
    }


async def test_read_scoped_to_dispatched_active_event_and_annotation(rig, tmp_path):
    repo, project, app, client, owner = rig
    pins = pins_path(project)
    first = await submit(client, pins + "/thread", owner, message(first=True))
    png, data = annotation()
    pin = first.json()["pin"]["id"]
    saved = await submit(client, f"{pins}/{pin}/thread", owner, message(annotation=data))
    assert saved.status_code == 201, saved.text
    first_event, second_event = await outbox(repo)
    private = f"/internal/comment-events/{second_event['event_id']}"
    first_private = f"/internal/comment-events/{first_event['event_id']}"
    reader = bearer(READER)
    assert (await client.get(private, headers=reader)).status_code == 404
    for credentials in ({}, owner, bearer(SIGNING), bearer("incorrect-reader")):
        assert (await client.get(private, headers=credentials)).status_code == 401
        assert (await client.get(private + "/annotation", headers=credentials)).status_code == 401
    assert (await client.get(f"{pins}/{pin}/thread", headers=reader)).status_code == 401
    assert (await client.get(first_private + "/annotation", headers=reader)).status_code == 404
    msg_id = saved.json()["message"]["id"]
    assert (
        await client.get(f"/internal/comment-events/{msg_id}", headers=reader)
    ).status_code == 404
    assert (await client.get("/internal/comment-events/bad-id", headers=reader)).status_code == 404

    async def ack(*_):
        return b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"

    events = app.state.comment_events
    async with await start_relay(tmp_path / "r.sock", ack), events.client() as relay:
        assert await events.dispatch_once(relay)
        assert await events.dispatch_once(relay)
    result = await client.get(private, headers=reader)
    assert result.status_code == 200
    assert result.json()["event"]["has_annotation"] is True
    assert result.json()["message"] == saved.json()["message"]
    assert "png_base64" not in result.text and "_comment_annotations/" not in result.text
    image = await client.get(private + "/annotation", headers=reader)
    assert (image.status_code, image.content) == (200, png)
    assert image.headers["content-type"] == "image/png"
    assert image.headers["cache-control"] == "private, no-store"
    assert (await client.get(first_private + "/annotation", headers=reader)).status_code == 404

    other_project = await repo.create(Project(name="Different scope"))
    different = create_app(settings_for(tmp_path, other_project.id), repo)
    async with client_for(different) as alt:
        assert (await alt.get(private, headers=reader)).status_code == 404
        assert (await alt.get(private + "/annotation", headers=reader)).status_code == 404
    # Even valid individual references cannot expose a message from another pin.
    legacy = await submit(client, pins, owner, {"position": [0, 0, 0], "text": "legacy"})
    async with repo.session_factory.begin() as session:
        await session.execute(
            text("UPDATE comment_event_outbox SET pin_id=:pin WHERE event_id=:event"),
            {"pin": legacy.json()["id"], "event": second_event["event_id"]},
        )
    assert (await client.get(private, headers=reader)).status_code == 404
    assert (await client.get(private + "/annotation", headers=reader)).status_code == 404
    removed = await client.delete(
        f"{pins}/{pin}",
        headers={**owner, "If-Match": legacy.headers["etag"]},
    )
    assert removed.status_code == 204
    assert await outbox(repo) == []
    assert (await client.get(first_private, headers=reader)).status_code == 404


async def test_dispatch_retries_persist_across_app_restart_and_are_bounded(
    rig, tmp_path, monkeypatch
):
    repo, project, app, client, owner = rig
    clock = 2_000_000_000_000

    from camera_path.services import comment_events

    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201
    (queued,) = await outbox(repo)
    events = app.state.comment_events
    # Missing socket is a transport failure, not a failed comment request.
    async with events.client() as relay:
        assert await events.dispatch_once(relay)
        assert not await events.dispatch_once(relay)
    (first,) = await outbox(repo)
    assert first["attempts"] == 1 and first["delivered_at_ms"] is None
    assert 0 < first["next_attempt_ms"] - clock <= 900_000

    restarted = create_app(settings_for(tmp_path, project.id), repo).state.comment_events
    packets = []
    ack = False

    async def handle(line, headers, body):
        packets.append((line, headers, body))
        if ack:
            return b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
        return b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /wrong\r\nContent-Length: 0\r\n\r\n"

    async with await start_relay(tmp_path / "r.sock", handle), restarted.client() as relay:
        clock = first["next_attempt_ms"]
        # Two competing dispatches cannot claim the same event.
        assert sorted(
            await asyncio.gather(restarted.dispatch_once(relay), events.dispatch_once(relay))
        ) == [False, True]
        (second,) = await outbox(repo)
        assert second["attempts"] == 2 and second["delivered_at_ms"] is None
        assert not await restarted.dispatch_once(relay)
        clock = second["next_attempt_ms"]
        ack = True
        assert await restarted.dispatch_once(relay)
        assert not await restarted.dispatch_once(relay)
        (recovered,) = await outbox(repo)
        assert recovered["attempts"] == 3 and recovered["delivered_at_ms"] == clock
        assert recovered["event_id"] == queued["event_id"]
        assert len(packets) == 2 and packets[0][2] == packets[1][2]
        assert packets[0][1]["x-camera-path-timestamp"] != packets[1][1]["x-camera-path-timestamp"]
        assert (
            packets[0][1]["x-camera-path-event-created-ms"]
            == packets[1][1]["x-camera-path-event-created-ms"]
        )
        assert packets[0][1]["x-camera-path-signature"] != packets[1][1]["x-camera-path-signature"]

        exhausted = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
        assert exhausted.status_code == 201
        ack = False
        for attempt in range(1, comment_events.MAX_ATTEMPTS + 1):
            assert await restarted.dispatch_once(relay)
            row = (await outbox(repo))[-1]
            assert row["attempts"] == attempt and row["delivered_at_ms"] is None
            assert not await restarted.dispatch_once(relay)
            clock = row["next_attempt_ms"]
        assert not await restarted.dispatch_once(relay)
        assert len(packets) == 2 + comment_events.MAX_ATTEMPTS


async def test_disabled_has_no_route_or_public_contract_change(rig):
    repo, project, enabled, _, owner = rig
    disabled = create_app(Settings(_env_file=None, jwt_secret=JWT, auth_second_factor="off"), repo)
    path = f"/internal/comment-events/{uuid4()}"
    assert enabled.openapi() == disabled.openapi()
    async with client_for(disabled) as client:
        for suffix in ("", "/annotation"):
            for auth in ({}, owner, bearer(READER)):
                not_found = await client.get(path + suffix, headers=auth)
                assert not_found.status_code == 404
                assert "www-authenticate" not in not_found.headers
        saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
        assert saved.status_code == 201
    assert await outbox(repo) == []


async def test_silent_relay_has_a_deadline(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, app, client, owner = rig
    accessed = asyncio.Event()
    release = asyncio.Event()
    monkeypatch.setattr(comment_events, "SEND_TIMEOUT_SECONDS", 0.1)

    async def handle(*_):
        accessed.set()
        await release.wait()
        return b""

    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201
    events = app.state.comment_events
    async with await start_relay(tmp_path / "r.sock", handle), events.client() as relay:
        try:
            async with asyncio.timeout(1):
                assert await events.dispatch_once(relay)
            assert accessed.is_set()
        finally:
            release.set()
    (row,) = await outbox(repo)
    assert row["attempts"] == 1 and row["delivered_at_ms"] is None


def test_configuration_only_opted_in_on_private_development(tmp_path, monkeypatch):
    project = uuid4()
    fresh = Settings(_env_file=None)
    assert fresh.comment_events is None
    stage = settings_for(tmp_path, project).comment_events
    assert stage.project_id == project
    assert stage.editor_username == OWNER
    monkeypatch.setenv(
        "CAMERA_PATH_COMMENT_EVENTS",
        json.dumps(
            {
                **stage.model_dump(mode="json"),
                "signing_secret": SIGNING,
                "read_secret": READER,
            }
        ),
    )
    assert Settings(_env_file=None).comment_events == stage
    with pytest.raises(ValidationError, match="requires development"):
        Settings(_env_file=None, environment="production", auth_email_delivery="ses")
    for key, invalid in (
        ("editor_username", OWNER.upper()),
        ("receiver_socket", "https://example.invalid/relay"),
        ("receiver_socket", "/run/../relay.sock"),
        ("signing_secret", "short"),
        ("read_secret", SIGNING),
    ):
        raw = {**stage.model_dump(), key: invalid}
        with pytest.raises(ValidationError):
            Settings(_env_file=None, comment_events=raw)
