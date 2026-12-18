import asyncio
import base64
import hashlib
import json
import os
import socket
import stat
import time
from contextlib import asynccontextmanager, contextmanager
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4

import httpx
import jwt
import pytest
import uvicorn
from cryptography.hazmat.primitives.asymmetric import rsa
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import text

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.models import Project
from camera_path.repositories import ProjectRepository
from camera_path.services import authentik_editor
from camera_path.services.comment_events import POLL_SECONDS

OWNER = "owner@example.invalid"
OTHER = "other@example.invalid"
PASSWORD = "a disposable editor password"
READER = "b7XnVzc4A0Kq_258MNLpOvaThY1sE3IWZSTPdFGxJYo"
JWT = "local test JWT signing material only"
HERMES_KEY = "fixture-only-hermes-api-key-for-loopback-runs"
TASK = "Use the Camera Path comment task handler for this committed comment.\n"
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
            body = await reader.readexactly(int(headers.get("content-length", "0")))
            response = await handle(request_line, headers, body)
            writer.write(response)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    return await asyncio.start_server(accept, "127.0.0.1", 0)


def origin(server):
    return f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"


def accepted(run_id, *, replayed=False, status="started"):
    body = json.dumps({"run_id": run_id, "status": status, "replayed": replayed}).encode()
    return runs_response(202, body)


def runs_response(status, body):
    return (
        f"HTTP/1.1 {status} Fixture\r\nConnection: close\r\n"
        f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n".encode()
        + body
    )


async def test_real_comments_admitted_by_stock_contract_over_loopback(rig, tmp_path, monkeypatch):
    repo, first_project, _, _, owner = rig
    second_project = await repo.create(Project(name="No preselection"))
    seen = []
    admitted = {}
    from camera_path.services import comment_events

    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)

    async def handle(line, headers, body):
        key = headers["idempotency-key"]
        seen.append((line, headers, body))
        if key in admitted:
            run, first_body = admitted[key]
            assert body == first_body
            return accepted(run, replayed=True, status="running")
        run = "run_" + uuid4().hex
        admitted[key] = (run, body)
        # Commit the admission and close without a receipt for the first event.
        return b"" if len(admitted) == 1 else accepted(run)

    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
    monkeypatch.setenv("NO_PROXY", "")
    async with await start_http(handle) as server:
        settings = settings_for(tmp_path, origin(server))
        app = create_app(settings, repo)
        records = {}
        async with client_for(app) as client:
            for project in (first_project, second_project):
                path = pins_path(project) + "/thread"
                saved = await submit(client, path, owner, message(first=True))
                assert saved.status_code == 201
                records[saved.json()["message"]["id"]] = (project.id, saved.json()["pin"]["id"])
                if project.id == first_project.id:
                    pin = saved.json()["pin"]["id"]
                    thread = f"{pins_path(project)}/{pin}/thread"
                    follow_up = await submit(client, thread, owner, message())
                    assert follow_up.status_code == 201
                    records[follow_up.json()["message"]["id"]] = (project.id, pin)
        queued = {row["event_id"]: row for row in await outbox(repo)}
        assert len(queued) == len(records) == 3
        sender = app.state.comment_events
        async with sender.client() as client:
            for _ in queued:
                assert await sender.dispatch_once(client)
        retry = next(row for row in await outbox(repo) if row["delivered_at_ms"] is None)
        clock = retry["next_attempt_ms"]
        restarted = create_app(settings, repo).state.comment_events
        async with restarted.client() as client:
            assert await restarted.dispatch_once(client)
            assert not await restarted.dispatch_once(client)

    assert len(seen) == 4 and len(admitted) == 3
    assert seen[0][1]["idempotency-key"] == seen[-1][1]["idempotency-key"]
    assert seen[0][2] == seen[-1][2]
    for line, headers, body in seen:
        assert line == "POST /v1/runs HTTP/1.1"
        assert headers["authorization"] == f"Bearer {HERMES_KEY}"
        assert headers["content-type"] == "application/json"
        event_id = headers["idempotency-key"].removeprefix("camera-path.comment.v1:")
        row = queued[event_id]
        project_id, pin_id = records[row["message_id"]]
        ids = {
            "event_id": event_id, "project_id": project_id,
            "pin_id": pin_id, "message_id": row["message_id"],
        }
        assert json.loads(body) == {
            "input": TASK + json.dumps(ids, separators=(",", ":")),
            "session_id": "camera-path-comment-" + event_id,
        }
        assert all(str(UUID(value)) == value for value in ids.values())
        for secret in (PRIVATE_TEXT, OWNER, HERMES_KEY, READER):
            assert secret.encode() not in body
    assert all(row["delivered_at_ms"] is not None for row in await outbox(repo))
    assert {
        row["event_id"]: row["hermes_run_id"] for row in await outbox(repo)
    } == {key.split(":")[1]: receipt[0] for key, receipt in admitted.items()}


async def test_commit_wakes_dispatch_before_retry_poll(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, _, _, owner = rig
    observed = asyncio.Event()
    idle = asyncio.Event()
    monkeypatch.setattr(comment_events, "POLL_SECONDS", 60)

    async def ack(*_):
        observed.set()
        return accepted("run_" + uuid4().hex)

    async with await start_http(ack) as server:
        app = create_app(settings_for(tmp_path, origin(server)), repo)
        events = app.state.comment_events
        claim = events._claim

        async def watch_scan():
            row = await claim()
            if row is None:
                idle.set()
            return row

        monkeypatch.setattr(events, "_claim", watch_scan)
        async with app.router.lifespan_context(app), client_for(app) as client:
            await asyncio.wait_for(idle.wait(), 5)
            path = pins_path(project) + "/thread"
            saved = await submit(client, path, owner, message(first=True))
            assert saved.status_code == 201
            await asyncio.wait_for(observed.wait(), 5)
            async with asyncio.timeout(5):
                while (await outbox(repo))[0]["hermes_run_id"] is None:
                    await asyncio.sleep(0.01)


async def test_ambiguous_retry_does_not_change_hermes_destination(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, _, client, owner = rig
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    observed = []

    async def lost(_, headers, __):
        observed.append(headers["authorization"])
        return b""

    async with await start_http(lost) as server:
        settings = settings_for(tmp_path, origin(server))
        events = create_app(settings, repo).state.comment_events
        assert (await submit(
            client, pins_path(project) + "/thread", owner, message(first=True)
        )).status_code == 201
        async with events.client() as hermes:
            assert await events.dispatch_once(hermes)
        (ambiguous,) = await outbox(repo)
        clock = ambiguous["next_attempt_ms"]
        rotated = create_app(Settings(
            _env_file=None, auth_second_factor="off", jwt_secret=JWT,
            library_directory=tmp_path / "library",
            comment_events={
                "editor_username": OWNER, "hermes_origin": origin(server),
                "hermes_api_key": "another-test-hermes-key", "read_secret": READER,
            },
        ), repo).state.comment_events
        async with rotated.client() as hermes:
            assert not await rotated.dispatch_once(hermes)
        async with events.client() as hermes:
            assert await events.dispatch_once(hermes)

    assert observed == [f"Bearer {HERMES_KEY}"] * 2
    (still_ambiguous,) = await outbox(repo)
    assert still_ambiguous["hermes_run_id"] is None
    assert HERMES_KEY not in str(still_ambiguous)
    clock = still_ambiguous["created_at_ms"] + comment_events.MAX_EVENT_AGE_MS
    async with events.client() as hermes:
        assert not await events.dispatch_once(hermes)
    assert await outbox(repo) == [still_ambiguous]


async def test_cutover_excludes_legacy_and_expired_outbox_rows(rig, tmp_path):
    repo, project, _, client, owner = rig
    path = pins_path(project) + "/thread"
    for _ in range(3):
        assert (await submit(client, path, owner, message(first=True))).status_code == 201
    legacy, expired, wrong_editor = await outbox(repo)
    async with repo.session_factory.begin() as session:
        await session.execute(text(
            "UPDATE comment_event_outbox SET version=1, attempts=1 WHERE event_id=:event"
        ), {"event": legacy["event_id"]})
        await session.execute(text(
            "UPDATE comment_event_outbox SET created_at_ms=created_at_ms-7200000 "
            "WHERE event_id=:event"
        ), {"event": expired["event_id"]})
        await session.execute(text(
            "UPDATE comment_event_outbox SET publisher_username=:editor WHERE event_id=:event"
        ), {"editor": OTHER, "event": wrong_editor["event_id"]})
    excluded = await outbox(repo)
    observed = []

    async def ack(_, headers, __):
        observed.append(headers["idempotency-key"])
        return accepted("run_" + uuid4().hex)

    async with await start_http(ack) as server:
        app = create_app(settings_for(tmp_path, origin(server)), repo)
        events = app.state.comment_events
        async with events.client() as hermes, client_for(app) as enabled:
            assert not await events.dispatch_once(hermes)
            assert observed == [] and await outbox(repo) == excluded
            old_read = await enabled.get(
                f"/internal/comment-events/{legacy['event_id']}", headers=bearer(READER)
            )
            assert old_read.status_code == 404
            assert (await submit(enabled, path, owner, message(first=True))).status_code == 201
            assert await events.dispatch_once(hermes)
            assert not await events.dispatch_once(hermes)
    rows = await outbox(repo)
    assert rows[:-1] == excluded
    assert observed == [f"camera-path.comment.v1:{rows[-1]['event_id']}"]


async def test_only_bounded_valid_stock_receipt_marks_admission(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, _, client, owner = rig
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    run_id = "run_" + uuid4().hex
    body = json.dumps({"run_id": run_id}).encode()
    responses = iter([
        runs_response(200, body),
        runs_response(202, b"invalid json"),
        runs_response(202, b'{"run_id":"not-a-stock-run-id"}'),
        runs_response(202, b'{"status":"started"}'),
        runs_response(202, body + b" " * 2048),
        accepted(run_id, replayed=True, status="failed"),
    ])

    async def handle(*_):
        return next(responses)

    async with await start_http(handle) as server:
        events = create_app(settings_for(tmp_path, origin(server)), repo).state.comment_events
        path = pins_path(project) + "/thread"
        saved = await submit(client, path, owner, message(first=True))
        assert saved.status_code == 201
        async with events.client() as hermes:
            for attempt in range(1, 6):
                assert await events.dispatch_once(hermes)
                (row,) = await outbox(repo)
                assert row["attempts"] == attempt and row["delivered_at_ms"] is None
                clock = row["next_attempt_ms"]
            assert await events.dispatch_once(hermes)
            assert not await events.dispatch_once(hermes)
    (admitted,) = await outbox(repo)
    assert admitted["delivered_at_ms"] == clock
    assert admitted["hermes_run_id"] == run_id
    # Even a terminal-status replay is only a receipt here; never change workflow or text.
    thread = f"{pins_path(project)}/{saved.json()['pin']['id']}/thread"
    current = await client.get(thread, headers=owner)
    assert current.headers["etag"] == saved.headers["etag"]
    assert current.json()["messages"] == [saved.json()["message"]]


async def test_outbox_excludes_replays_stale_failed_other_editor_and_legacy(rig, tmp_path, caplog):
    repo, project, app, client, owner = rig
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
    mismatch = create_app(settings_for(tmp_path, owner_username=OTHER), repo)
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
    keys = app.state.api_key_service
    local = await keys.issue_local_agent(os.geteuid(), allow_destructive=True)
    agent_reply = await submit(client, thread, bearer(local), message())
    assert agent_reply.status_code == 201
    assert agent_reply.json()["message"]["author_kind"] == "local_agent"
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
    assert OWNER not in failed.text and OWNER not in caplog.text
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
    for credentials in ({}, owner, bearer(HERMES_KEY), bearer("incorrect-reader")):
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
        return accepted("run_" + uuid4().hex)

    async with await start_http(ack) as server:
        events = create_app(settings_for(tmp_path, origin(server)), repo).state.comment_events
        async with events.client() as hermes:
            assert await events.dispatch_once(hermes)
            assert await events.dispatch_once(hermes)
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

    different = create_app(settings_for(tmp_path, owner_username=OTHER), repo)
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
    repo, project, _, client, owner = rig
    from camera_path.services import comment_events

    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201
    (queued,) = await outbox(repo)
    packets = []
    ack = False

    async def handle(line, headers, body):
        packets.append((line, headers, body))
        if len(packets) == 1:
            return b""
        if ack:
            return accepted("run_" + uuid4().hex)
        return b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /wrong\r\nContent-Length: 0\r\n\r\n"

    async with await start_http(handle) as server:
        settings = settings_for(tmp_path, origin(server))
        initial = create_app(settings, repo).state.comment_events
        async with initial.client() as hermes:
            assert await initial.dispatch_once(hermes)
            assert not await initial.dispatch_once(hermes)
        (first,) = await outbox(repo)
        assert first["attempts"] == 1 and first["delivered_at_ms"] is None
        assert 0 < first["next_attempt_ms"] - clock <= 900_000
        restarted = create_app(settings, repo).state.comment_events
        clock = first["next_attempt_ms"]
        # Two competing dispatches cannot claim the same event.
        async with restarted.client() as hermes:
            assert sorted(await asyncio.gather(
                restarted.dispatch_once(hermes), restarted.dispatch_once(hermes),
            )) == [False, True]
            (second,) = await outbox(repo)
            assert second["attempts"] == 2 and second["delivered_at_ms"] is None
            assert not await restarted.dispatch_once(hermes)
            clock = second["next_attempt_ms"]
            ack = True
            assert await restarted.dispatch_once(hermes)
            assert not await restarted.dispatch_once(hermes)
            (recovered,) = await outbox(repo)
            assert recovered["attempts"] == 3 and recovered["delivered_at_ms"] == clock
            assert recovered["event_id"] == queued["event_id"]
            assert len(packets) == 3 and packets[0][2] == packets[1][2] == packets[2][2]
            assert all(line == "POST /v1/runs HTTP/1.1" for line, _, _ in packets)

            exhausted = await submit(
                client, pins_path(project) + "/thread", owner, message(first=True)
            )
            assert exhausted.status_code == 201
            ack = False
            for attempt in range(1, comment_events.MAX_ATTEMPTS + 1):
                assert await restarted.dispatch_once(hermes)
                row = (await outbox(repo))[-1]
                assert row["attempts"] == attempt and row["delivered_at_ms"] is None
                assert not await restarted.dispatch_once(hermes)
                clock = row["next_attempt_ms"]
            assert not await restarted.dispatch_once(hermes)
            assert len(packets) == 3 + comment_events.MAX_ATTEMPTS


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


async def test_silent_runs_api_has_a_deadline(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, _, client, owner = rig
    accessed = asyncio.Event()
    release = asyncio.Event()
    monkeypatch.setattr(comment_events, "SEND_TIMEOUT_SECONDS", 0.1)

    async def handle(*_):
        accessed.set()
        await release.wait()
        return b""

    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201
    async with await start_http(handle) as server:
        events = create_app(settings_for(tmp_path, origin(server)), repo).state.comment_events
        async with events.client() as hermes:
            try:
                async with asyncio.timeout(1):
                    assert await events.dispatch_once(hermes)
                assert accessed.is_set()
            finally:
                release.set()
    (row,) = await outbox(repo)
    assert row["attempts"] == 1 and row["delivered_at_ms"] is None


def test_configuration_requires_private_reader_in_production(tmp_path, monkeypatch):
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
                "read_secret": READER,
            }
        ),
    )
    assert Settings(_env_file=None).comment_events == stage
    with pytest.raises(ValidationError, match="reader_socket"):
        Settings(_env_file=None, environment="production", auth_email_delivery="ses")
    monkeypatch.delenv("CAMERA_PATH_COMMENT_EVENTS")
    raw = {
        **stage.model_dump(),
        "reader_socket": Path("/run/test-comment-events/read.sock"),
    }
    production = Settings(
        _env_file=None, environment="production", auth_email_delivery="ses", comment_events=raw
    )
    assert production.comment_events is not None
    assert production.comment_events.reader_socket == raw["reader_socket"]
    with pytest.raises(ValidationError, match="Production requires Authentik"):
        Settings(
            _env_file=None, environment="production", auth_second_factor="off", comment_events=raw
        )
    for key, invalid in (
        ("editor_username", OWNER.upper()),
        ("hermes_origin", "http://localhost:8642"),
        ("hermes_origin", "http://127.0.0.1:8642@outside.invalid"),
        ("hermes_origin", "http://127.0.0.1:8642/v1"),
        ("hermes_origin", "http://127.0.0.1:8642?override"),
        ("hermes_origin", "http://127.0.0.1:8642#fragment"),
        ("hermes_origin", "http://127.0.0.1:65536"),
        ("hermes_origin", "http://2130706433:8642"),
        ("hermes_origin", "https://outside.invalid:8642"),
        ("hermes_api_key", "with space"),
        ("reader_socket", "relative.sock"),
        ("reader_socket", "/run/../reader.sock"),
        ("reader_socket", "/run/" + "x" * 108),
        ("read_secret", "short"),
        ("read_secret", HERMES_KEY),
        ("project_id", str(uuid4())),
        ("receiver_socket", "/run/obsolete/relay.sock"),
    ):
        raw = {**stage.model_dump(), key: invalid}
        with pytest.raises(ValidationError):
            Settings(_env_file=None, comment_events=raw)


@pytest.fixture
def sockets():
    # Keep the generated path below the kernel Unix socket pathname limit.
    with TemporaryDirectory(prefix="cp-ce-") as directory:
        yield Path(directory) / "read.sock"


@asynccontextmanager
async def public_http(app):
    class TestServer(uvicorn.Server):
        @contextmanager
        def capture_signals(self):
            yield

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        server = TestServer(uvicorn.Config(app, proxy_headers=False, log_config=None))
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            # Startup on a scratch database applies the entire Alembic chain.
            async with asyncio.timeout(60):
                while not server.started:
                    assert not task.done(), "Public Uvicorn did not start"
                    await asyncio.sleep(0.01)
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as c:
                yield c
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 10)


def private_http(path):
    return httpx.AsyncClient(
        transport=httpx.AsyncHTTPTransport(uds=str(path)),
        base_url="http://camera-path-private",
        trust_env=False,
    )


async def oidc_session(client, monkeypatch):
    auth = "/api/v1/auth"
    assert (await client.get(f"{auth}/method")).json() == {"method": "authentik"}
    start = await client.post(f"{auth}/authentik/start", json={"return_path": "/"})
    assert start.is_success, start.text
    payload = start.json()
    query = parse_qs(urlsplit(payload["authorize_url"]).query)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    calls = []

    def fake_provider(request):
        # Replace only the IdP transport; the app still exchanges and verifies
        # RS256, nonce, issuer, audience and subject before issuing its editor JWT.
        assert request.url.host == "idp.example.invalid"
        calls.append(request.url.path)
        if request.method == "POST":
            form = parse_qs(request.content.decode())
            challenge = base64.urlsafe_b64encode(
                hashlib.sha256(form["code_verifier"][0].encode()).digest()
            ).rstrip(b"=")
            assert [challenge.decode()] == query["code_challenge"]
            assert form["code"] == ["test-code"]
            assert form["redirect_uri"] == query["redirect_uri"]
            assert request.headers["authorization"].startswith("Basic ")
            now = int(time.time())
            claims = {
                "iss": "https://idp.example.invalid/application/o/camera-path/",
                "aud": "test-client",
                "sub": "test-subject",
                "iat": now,
                "exp": now + 60,
                "nonce": query["nonce"][0],
            }
            token = jwt.encode(claims, key, algorithm="RS256", headers={"kid": "test-key"})
            return httpx.Response(200, json={"id_token": token})
        jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
        return httpx.Response(200, json={"keys": [jwk | {"kid": "test-key"}]})

    def idp_client(**kwargs):
        return httpx.AsyncClient(transport=httpx.MockTransport(fake_provider), **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(authentik_editor, "httpx", SimpleNamespace(AsyncClient=idp_client))
        callback = await client.get(
            f"{auth}/authentik/callback",
            params={"state": query["state"][0], "code": "test-code"},
            headers={"Cookie": f"{authentik_editor.BINDING_COOKIE}={payload['browser_binding']}"},
        )
    assert callback.is_success, callback.text
    assert calls == ["/application/o/token/", "/application/o/camera-path/jwks/"]
    editor = bearer(callback.json()["access_token"])
    assert (await client.get(f"{auth}/session", headers=editor)).json() == {"username": OWNER}
    return editor


async def test_production_public_tcp_and_private_uds_across_restart(tmp_path, sockets, monkeypatch):
    read_path = sockets
    packets = asyncio.Queue()
    scoped = Project(name="First project")
    outside = Project(name="Other project")
    raw = dict(
        editor_username=OWNER,
        reader_socket=str(read_path),
        hermes_api_key=HERMES_KEY,
        read_secret=READER,
    )
    reader = bearer(READER)

    async def receive(line, headers, body):
        assert line == "POST /v1/runs HTTP/1.1"
        assert headers["authorization"] == f"Bearer {HERMES_KEY}"
        instructions, ids = json.loads(body)["input"].split("\n", 1)
        assert instructions + "\n" == TASK
        event = json.loads(ids)
        async with private_http(read_path) as c:
            # The reader must be online before the producer sends the first attempt.
            result = await c.get(f"/internal/comment-events/{event['event_id']}", headers=reader)
        await packets.put((event, result))
        return accepted("run_" + uuid4().hex)

    def production(event_config=None):
        if event_config is None:
            monkeypatch.delenv("CAMERA_PATH_COMMENT_EVENTS", raising=False)
        else:
            monkeypatch.setenv("CAMERA_PATH_COMMENT_EVENTS", json.dumps(event_config))
        return create_app(
            Settings(
                _env_file=None,
                environment="production",
                database_url=f"sqlite+aiosqlite:///{tmp_path / 'production.sqlite3'}",
                library_directory=tmp_path / "library",
                image_generation_provider="none",
                jwt_secret=JWT,
                auth_second_factor="authentik",
                auth_authentik_issuer="https://idp.example.invalid/application/o/camera-path/",
                auth_authentik_redirect_uri="https://scene.example.invalid/api/v1/auth/authentik/callback",
                auth_authentik_client_id="test-client",
                auth_authentik_client_secret="test-client-secret",
                auth_authentik_subject="test-subject",
                auth_authentik_editor=OWNER,
            )
        )

    async with await start_http(receive) as server:
        raw["hermes_origin"] = origin(server)
        disabled = production()
        repo = disabled.state.project_repository
        async with public_http(disabled) as public:
            assert (await public.get("/health")).status_code == 200
            await repo.create(scoped)
            await repo.create(outside)
            await disabled.state.auth_service.create_editor(OWNER, PASSWORD)
            editor = await oidc_session(public, monkeypatch)
            openapi = (await public.get("/api/v1/openapi.json")).json()
            assert not hasattr(disabled.state, "comment_events") and not read_path.exists()
            with pytest.raises(httpx.ConnectError):
                async with private_http(read_path) as private:
                    await private.get("/")
            assert (
                await submit(public, pins_path(scoped) + "/thread", editor, message(first=True))
            ).status_code == 201
            assert await outbox(repo) == [] and packets.empty()

        app = production(raw)
        async with public_http(app) as public, private_http(read_path) as private:
            mode = read_path.lstat()
            assert stat.S_ISSOCK(mode.st_mode) and stat.S_IMODE(mode.st_mode) == 0o600
            assert mode.st_uid == os.geteuid()
            assert (await public.get("/api/v1/openapi.json")).json() == openapi
            path = pins_path(outside) + "/thread"
            other = await submit(public, path, editor, message(first=True))
            assert other.status_code == 201
            other_ids, other_read = await asyncio.wait_for(packets.get(), 4)
            assert other_ids["project_id"] == outside.id
            assert other_read.json()["message"] == other.json()["message"]
            png, data = annotation()
            saved = await submit(
                public, pins_path(scoped) + "/thread", editor, message(first=True, annotation=data)
            )
            assert saved.status_code == 201, saved.text
            ids, result = await asyncio.wait_for(packets.get(), 4)
            assert ids["project_id"] == scoped.id
            assert result.json() == {
                "event": {
                    **ids, "type": "comment.message.created", "version": 2,
                    "project_revision": int(saved.headers["etag"].strip('"')),
                    "has_annotation": True,
                },
                "message": saved.json()["message"],
                "publisher_username": OWNER,
            }
            path = f"/internal/comment-events/{ids['event_id']}"
            for suffix in ("", "/annotation"):
                for credentials in ({}, reader, editor):
                    assert (await public.get(path + suffix, headers=credentials)).status_code == 404
                for credentials in ({}, bearer(HERMES_KEY), editor):
                    denied = await private.get(path + suffix, headers=credentials)
                    assert denied.status_code == 401
            duplicate = [("authorization", reader["Authorization"])] * 2
            assert (await private.get(path, headers=duplicate)).status_code == 401
            assert (await private.get(path, headers=reader)).status_code == 200
            image = await private.get(path + "/annotation", headers=reader)
            assert image.status_code == 200 and image.content == png
            assert image.headers["cache-control"] == "private, no-store"
            for unrelated in ("/openapi.json", "/health", pins_path(scoped) + "/thread"):
                assert (await private.get(unrelated, headers=reader)).status_code == 404
            assert (await private.post(path, headers=reader)).status_code == 405
            thread = f"{pins_path(scoped)}/{ids['pin_id']}/thread"
            assert (await public.get(thread, headers=reader)).status_code == 401
            assert OWNER not in (await public.get(thread, headers=editor)).text
            active_repo = app.state.project_repository
            async with asyncio.timeout(3):
                while not all(row["delivered_at_ms"] for row in await outbox(active_repo)):
                    await asyncio.sleep(0.01)
            assert len(await outbox(active_repo)) == 2

        assert not read_path.exists()
        rotated = production(raw | {"editor_username": OTHER})
        async with public_http(rotated), private_http(read_path) as private:
            for suffix in ("", "/annotation"):
                assert (await private.get(path + suffix, headers=reader)).status_code == 404
        assert not read_path.exists() and packets.empty()

        # A disabled runtime neither enqueues nor claims even an existing due row.
        # Re-arm only this test row directly, without sending to a live receiver.
        disabled = production()
        repo = disabled.state.project_repository
        async with public_http(disabled) as public:
            async with repo.session_factory.begin() as session:
                await session.execute(
                    text("UPDATE comment_event_outbox SET delivered_at_ms=NULL, next_attempt_ms=0")
                )
            before = await outbox(repo)
            assert (
                await submit(public, pins_path(scoped) + "/thread", editor, message(first=True))
            ).status_code == 201
            await asyncio.sleep(POLL_SECONDS * 2)
            assert (await public.get(path, headers=reader)).status_code == 404
            assert await outbox(repo) == before
            assert not read_path.exists() and packets.empty()


@pytest.mark.parametrize("unsafe_path", ["public_directory", "symlink_directory", "file", "socket"])
async def test_reader_refuses_unsafe_or_occupied_paths(rig, sockets, unsafe_path):
    from camera_path.comment_event_server import serve_comment_reader

    _, _, app, _, _ = rig
    path = sockets
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as existing:
        if unsafe_path == "public_directory":
            path.parent.chmod(0o755)
        elif unsafe_path == "symlink_directory":
            alias = path.parent / "alias"
            alias.symlink_to(path.parent, target_is_directory=True)
            path = alias / path.name
        elif unsafe_path == "file":
            path.write_text("unrelated data")
        else:
            existing.bind(str(path))
            existing.listen()
        before = path.lstat() if path.exists() else None
        error = ValueError if unsafe_path.endswith("directory") else OSError
        with pytest.raises(error):
            async with serve_comment_reader(
                path, app.state.comment_events, app.state.comment_threads.annotations
            ):
                pytest.fail("Unsafe path was accepted")
        if before is not None:
            assert path.lstat().st_ino == before.st_ino
        else:
            assert not path.exists()
