import asyncio
import json
import os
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
        async with client_for(app) as client:
            path = f"/api/v1/projects/{retry['project_id']}/comment-pins/{retry['pin_id']}"
            etag = (await client.get(path.rsplit("/", 1)[0])).headers["etag"]
            edited = await client.patch(
                path, headers={**owner, "If-Match": etag},
                json={"text": "Edited after reservation"},
            )
            assert edited.status_code == 200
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
        event_id = headers["idempotency-key"].removeprefix("camera-path.comment.v3:")
        row = queued[event_id]
        project_id, pin_id = records[row["message_id"]]
        payload = json.loads(body)
        assert set(payload) == {"input"}
        content = payload["input"]
        assert f"Project ID: {project_id}\n" in content
        assert f"Thread/pin ID: {pin_id}\n" in content
        assert f"Trigger message ID: {row['message_id']}\n" in content
        assert content.endswith(json.dumps(PRIVATE_TEXT))
        assert "Edited after reservation" not in content
        for secret in (OWNER, HERMES_KEY):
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
                "hermes_api_key": "another-test-hermes-key",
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
    for _ in range(4):
        assert (await submit(client, path, owner, message(first=True))).status_code == 201
    legacy, identifier_only, expired, wrong_editor = await outbox(repo)
    async with repo.session_factory.begin() as session:
        await session.execute(text(
            "UPDATE comment_event_outbox SET version=1, attempts=1 WHERE event_id=:event"
        ), {"event": legacy["event_id"]})
        await session.execute(text(
            "UPDATE comment_event_outbox SET version=2, attempts=1 WHERE event_id=:event"
        ), {"event": identifier_only["event_id"]})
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
                f"/internal/comment-events/{legacy['event_id']}", headers=bearer(HERMES_KEY)
            )
            assert old_read.status_code == 404
            assert (await submit(enabled, path, owner, message(first=True))).status_code == 201
            assert await events.dispatch_once(hermes)
            assert not await events.dispatch_once(hermes)
    rows = await outbox(repo)
    assert rows[:-1] == excluded
    assert observed == [f"camera-path.comment.v3:{rows[-1]['event_id']}"]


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


async def test_stock_observations_drive_only_one_start_and_reply(rig, tmp_path, monkeypatch):
    from camera_path.services import comment_events

    repo, project, app, client, owner = rig
    clock = comment_events.now_ms() + 10_000
    monkeypatch.setattr(comment_events, "now_ms", lambda: clock)
    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201
    thread = f"{pins_path(project)}/{saved.json()['pin']['id']}/thread"
    run_id = "run_" + uuid4().hex
    status = "queued"
    calls = []

    def handle(request):
        assert request.headers["authorization"] == f"Bearer {HERMES_KEY}"
        calls.append(request.method)
        if request.method == "POST":
            assert request.url.path == "/v1/runs"
            return httpx.Response(202, json={"run_id": run_id, "status": "completed"})
        assert request.url.path == "/v1/runs/" + run_id
        assert "idempotency-key" not in request.headers
        return httpx.Response(200, json={
            "run_id": run_id, "session_id": run_id, "status": status,
            "output": "Which label would you prefer?",
        })

    async def current():
        response = await client.get(thread, headers=owner)
        return response.headers["etag"], response.json()

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as hermes:
        events = app.state.comment_events
        assert await events.dispatch_once(hermes)
        unchanged = await current()
        assert unchanged[0] == saved.headers["etag"]
        assert unchanged[1]["pin"]["status"] == "not_in_progress"
        assert await events.poll_once(hermes)  # queued, regardless of the 'output' field
        assert await current() == unchanged
        (row,) = await outbox(repo)
        clock = row["next_attempt_ms"]
        status = "running"
        assert await events.poll_once(hermes)
        started = await current()
        assert started[0] != unchanged[0]
        assert started[1]["pin"]["status"] == "in_progress"
        assert started[1]["messages"] == [saved.json()["message"]]
        (row,) = await outbox(repo)
        clock = row["next_attempt_ms"]
        assert await events.poll_once(hermes)
        assert await current() == started
        (row,) = await outbox(repo)
        clock = row["next_attempt_ms"]
        status = "completed"
        restarted = create_app(settings_for(tmp_path), repo).state.comment_events
        await asyncio.gather(events.poll_once(hermes), restarted.poll_once(hermes))
        settled = await current()
        assert settled[0] != started[0]
        assert settled[1]["pin"]["status"] == "in_progress"
        human, reply = settled[1]["messages"]
        assert human == saved.json()["message"]
        assert reply["text"] == "Which label would you prefer?"
        assert reply["author_kind"] == "local_agent" and reply["is_solution"] is False
        clock += 1_000
        assert not await restarted.poll_once(hermes)
        assert not await restarted.dispatch_once(hermes)
        assert await current() == settled

    assert calls.count("POST") == 1
    (row,) = await outbox(repo)
    assert row["hermes_observation"] == "settled"
    assert reply["id"] == row["event_id"]


async def test_oversized_thread_is_not_sent_as_a_partial_conversation(rig, monkeypatch):
    from camera_path.services import comment_events

    repo, project, app, client, owner = rig
    pins = pins_path(project)
    earlier = await submit(client, pins, owner, {"position": [0, 0, 0], "text": "é" * 400})
    assert earlier.status_code == 201
    thread = f"{pins}/{earlier.json()['id']}/thread"
    assert (await submit(client, thread, owner, message(text="Short follow-up"))).status_code == 201
    monkeypatch.setattr(comment_events, "MAX_INPUT_BYTES", 750)

    def handle(_request):
        raise AssertionError("No network request is allowed for oversized history")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as hermes:
        events = app.state.comment_events
        assert await events.dispatch_once(hermes)
        assert not await events.dispatch_once(hermes)
        assert not await events.poll_once(hermes)
    (row,) = await outbox(repo)
    assert row["hermes_input"] is None and row["hermes_run_id"] is None
    state = (await client.get(thread, headers=owner)).json()
    assert state["pin"]["status"] == "not_in_progress"
    assert len(state["messages"]) == 2


async def test_failed_mismatched_and_revoked_runs_do_not_write(rig):
    repo, project, app, client, owner = rig
    pins = pins_path(project)
    sibling = await submit(client, pins, owner, {"position": [0, 0, 0], "text": "sibling"})
    assert sibling.status_code == 201
    scenarios = [
        {"status": "failed"},
        {"status": "completed", "partial": True},
        {"status": "completed", "run_id": "run_" + uuid4().hex},
        {"status": "completed", "session_id": "run_" + uuid4().hex},
        {"status": "completed"},  # valid stock receipt, but the committed binding was revoked
    ]
    for fields in scenarios:
        saved = await submit(client, pins + "/thread", owner, message(first=True))
        assert saved.status_code == 201
        event = (await outbox(repo))[-1]
        thread = f"{pins}/{saved.json()['pin']['id']}/thread"
        run_id = "run_" + uuid4().hex

        async def handle(request, run_id=run_id, fields=fields, event=event):
            if request.method == "POST":
                return httpx.Response(202, json={"run_id": run_id, "status": "queued"})
            if fields == {"status": "completed"}:
                # Individual FKs still exist, but no longer form the bound chain.
                async with repo.session_factory.begin() as session:
                    await session.execute(text(
                        "UPDATE comment_event_outbox SET pin_id=:pin WHERE event_id=:event"
                    ), {"pin": sibling.json()["id"], "event": event["event_id"]})
            return httpx.Response(200, json={
                "run_id": run_id, "session_id": run_id, "output": "Never post this", **fields,
            })

        events = app.state.comment_events
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as hermes:
            assert await events.dispatch_once(hermes)
            assert await events.poll_once(hermes)
            assert not await events.poll_once(hermes)
        after = await client.get(thread, headers=owner)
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
    assert Settings(
        _env_file=None, environment="production", auth_email_delivery="ses"
    ).comment_events == stage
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
