import asyncio
import json
from uuid import uuid4

from sqlalchemy import text
from test_comment_events import OWNER, client_for, message, outbox, pins_path, settings_for, submit
from test_comment_events import rig as rig

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.models import Project


async def test_old_runs_configuration_never_enqueues_new_work(rig):
    repo, project, _, client, owner = rig
    saved = await submit(client, pins_path(project) + "/thread", owner, message(first=True))
    assert saved.status_code == 201
    assert await outbox(repo) == []


async def test_new_comments_use_one_immutable_submission_and_one_binding_per_pin(rig, tmp_path):
    repo, project, _, _, owner = rig
    other = await repo.create(Project(name="Other synthetic project"))
    socket_path = tmp_path / "private.sock"
    token = "fixture-only-private-comment-peer-key"
    bindings = {}
    requests = []
    gateway_admissions = {}
    dropped = False

    async def accept(reader, writer):
        nonlocal dropped
        try:
            verb, path, _ = (await reader.readline()).decode().strip().split()
            headers = {}
            while (line := await reader.readline()) != b"\r\n":
                k, v = line.decode().split(":", 1)
                headers[k.lower()] = v.strip()
            assert verb == "POST" and headers["authorization"] == "Bearer " + token
            raw = await reader.readexactly(int(headers["content-length"]))
            body = json.loads(raw)
            key = body["project_id"], body["pin_id"]
            if path == "/bind":
                bindings.setdefault(key, "fixture-handle-" + str(uuid4()))
                payload = {"handle": bindings[key]}
            else:
                assert path == "/submit" and body["handle"] == bindings[key]
                event = body["event_id"]
                requests.append((key, event))
                existing = gateway_admissions.setdefault(event, raw)
                assert existing == raw
                if not dropped:
                    dropped = True
                    return
                payload = {"event_id": event}
            response = json.dumps(payload).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\n"
                + f"Content-Length: {len(response)}\r\n\r\n".encode()
                + response
            )
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    config = settings_for(tmp_path).model_dump(exclude={"comment_events"})
    config["comment_events"] = dict(
        editor_username=OWNER, gateway_socket=socket_path, gateway_peer_key=token
    )
    settings = Settings(_env_file=None, **config)
    server = await asyncio.start_unix_server(accept, socket_path)
    app = create_app(settings, repo)
    async with server, client_for(app) as client:
        one = await submit(
            client,
            pins_path(project) + "/thread",
            owner,
            message(first=True, text="Original committed text"),
        )
        assert one.status_code == 201, one.text
        pin = one.json()["pin"]["id"]
        for p, path in [(project, f"/{pin}"), (project, ""), (other, "")]:
            second = await submit(
                client,
                pins_path(p) + path + "/thread",
                owner,
                message(first=not path, text="Follow-up text"),
            )
            assert second.status_code == 201, second.text
        rows = await outbox(repo)
        assert len(rows) == 4 and {row["version"] for row in rows} == {4}
        async with repo.session_factory.begin() as db:
            await db.execute(
                text("UPDATE comment_messages SET text='Changed after commit' WHERE id=:id"),
                {"id": one.json()["message"]["id"]},
            )
        worker = app.state.comment_events
        async with worker.gateway.client() as peer:
            for _ in range(3):
                assert await worker.gateway.dispatch_once(peer)
            assert not await worker.gateway.dispatch_once(peer)
        async with repo.session_factory.begin() as db:
            await db.execute(text("UPDATE comment_event_outbox SET next_attempt_ms=0"))
        restarted = create_app(settings, repo).state.comment_events
        async with restarted.gateway.client() as peer:
            while await restarted.gateway.dispatch_once(peer):
                pass
        assert len(bindings) == 3
        assert len(gateway_admissions) == 4
        assert len(requests) == 5
        assert any(
            json.loads(wire)["text"] == "Original committed text"
            for wire in gateway_admissions.values()
        )
        assert all(row["delivered_at_ms"] for row in await outbox(repo))


async def test_gateway_only_enqueues_once_for_an_authorized_commit(rig, tmp_path):
    import os

    from test_comment_events import OTHER, bearer

    repo, project, _, _, owner = rig
    config = settings_for(tmp_path).model_dump(exclude={"comment_events"})
    settings = Settings(
        _env_file=None,
        **config,
        comment_events={
            "editor_username": OWNER,
            "gateway_socket": tmp_path / "unused.sock",
            "gateway_peer_key": "fixture-only-independent-private-peer-key",
        },
    )
    app = create_app(settings, repo)
    pins = pins_path(project)
    async with client_for(app) as client:
        data = message(first=True)
        old_tag = (await client.get(pins)).headers["etag"]
        saved = await submit(client, pins + "/thread", owner, data, old_tag)
        assert saved.status_code == 201
        (event,) = await outbox(repo)
        assert (await submit(client, pins + "/thread", owner, data, old_tag)).json() == saved.json()
        thread = f"{pins}/{saved.json()['pin']['id']}/thread"
        assert (await submit(client, thread, owner, message(), old_tag)).status_code == 409
        assert (await submit(client, thread, {}, message())).status_code == 401
        assert settings.comment_events is not None
        other_app = create_app(
            settings.model_copy(
                update={
                    "comment_events": settings.comment_events.model_copy(
                        update={"editor_username": OTHER}
                    )
                }
            ),
            repo,
        )
        async with client_for(other_app) as other:
            assert (await submit(other, thread, owner, message())).status_code == 201
        local = await app.state.api_key_service.issue_local_agent(
            os.geteuid(), allow_destructive=True
        )
        assert (await submit(client, thread, bearer(local), message())).status_code == 201
        before = await client.get(thread, headers=owner)
        async with repo.session_factory.begin() as session:
            await session.execute(
                text(
                    "CREATE TRIGGER fail_event BEFORE INSERT ON comment_event_outbox "
                    "BEGIN SELECT RAISE(ABORT, 'outbox fixture failure'); END"
                )
            )
        assert (await submit(client, thread, owner, message())).status_code == 500
        after = await client.get(thread, headers=owner)
        assert after.json() == before.json() and after.headers["etag"] == before.headers["etag"]
        assert await outbox(repo) == [event]


async def test_projection_is_idempotent_and_does_not_override_workflow_after_reconnect(
    rig, tmp_path
):
    import httpx

    from camera_path.services.comment_gateway import SUBMISSION_PREFIX

    repo, project, _, _, owner = rig
    config = settings_for(tmp_path).model_dump(exclude={"comment_events"})
    settings = Settings(
        _env_file=None,
        **config,
        comment_events={
            "editor_username": OWNER,
            "gateway_socket": tmp_path / "unused.sock",
            "gateway_peer_key": "fixture-only-independent-private-peer-key",
        },
    )
    app = create_app(settings, repo)
    worker = app.state.comment_events.gateway
    pin_path = pins_path(project)
    async with client_for(app) as client:
        saved = await submit(client, pin_path + "/thread", owner, message(first=True, text="same"))
        assert saved.status_code == 201
        rep = saved.json()
        thread = f"{pin_path}/{rep['pin']['id']}/thread"
        (event,) = await outbox(repo)
        submission_id = SUBMISSION_PREFIX + event["event_id"]
        mock_handle = "fixture-binding"

        def row(role, row_id, origin, content, submission, *, executed=False):
            return dict(
                role=role,
                row_id=row_id,
                origin=origin,
                text=content,
                time_ms=event["created_at_ms"],
                submissions=[submission],
                executed=executed,
            )

        canonical_rows = [
            row("user", 1, "user:cp", "same", submission_id, executed=True),
            row("assistant", 2, "assistant:2", "same response", submission_id),
            row("user", 3, "user:web", "same", "browser-input", executed=True),
            row("assistant", 4, "assistant:4", "same response", "browser-input"),
        ]
        requests = []

        async def handler(request):
            data = json.loads(request.content)
            assert data["pin_id"] == rep["pin"]["id"] and data["project_id"] == project.id
            assert data["handle"] == mock_handle
            requests.append(data["cursor"])
            return httpx.Response(
                200, json=dict(handle=mock_handle, cursor="cursor-1", messages=canonical_rows)
            )

        async def make_due():
            async with repo.session_factory.begin() as session:
                await session.execute(
                    text("UPDATE comment_gateway_threads SET handle=:handle, next_poll_ms=0"),
                    {"handle": mock_handle},
                )

        async with httpx.AsyncClient(
            base_url="http://private.invalid", transport=httpx.MockTransport(handler)
        ) as peer:
            await make_due()
            assert await worker.poll_once(peer)
            got = (await client.get(thread, headers=owner)).json()
            assert got["pin"]["status"] == "in_progress"
            assert got["messages"][0]["id"] == rep["message"]["id"]
            assert [(r["text"], r.get("author_kind")) for r in got["messages"]] == [
                ("same", None),
                ("same response", "local_agent"),
                ("same", None),
                ("same response", "local_agent"),
            ]
            etag = (await client.get(pin_path)).headers["etag"]
            reset = await client.put(
                thread + "/workflow",
                headers={**owner, "If-Match": etag},
                json={"status": "not_in_progress"},
            )
            assert reset.status_code == 200
            await make_due()
            assert await worker.poll_once(peer)
        assert requests == [None, "cursor-1"]
        after = await client.get(thread, headers=owner)
        assert after.json()["pin"]["status"] == "not_in_progress"
        assert after.json()["messages"] == got["messages"]
        assert after.headers["etag"] == reset.headers["etag"]
        assert await outbox(repo) == [event]
