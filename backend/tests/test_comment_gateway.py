import asyncio
import json
from contextlib import suppress
from uuid import uuid4

import httpx
import pytest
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


async def test_documents_are_canonical_when_trigger_is_off_and_edits_keep_metadata(rig, tmp_path):
    repo, project, _, _, owner = rig
    config = settings_for(tmp_path).model_dump(exclude={"comment_events"})
    settings = Settings(_env_file=None, **config)
    base = pins_path(project)
    raw = '{"version":1,"text":"@ with 雪","metadata":{"project_id":"invented"}}'
    async with client_for(create_app(settings, repo)) as client:
        saved = await submit(client, base, owner, {"position": [0, 0, 0], "text": raw})
        assert saved.status_code == 201 and saved.json()["text"] == raw
        pin = saved.json()["id"]
        follow = await submit(client, f"{base}/{pin}/thread", owner, message(text=raw))
        assert follow.status_code == 201 and follow.json()["message"]["text"] == raw
        assert "document" not in follow.json()["message"]
    scope = {"source": "camera_path", "project_id": project.id, "thread_id": pin}
    async with repo.session_factory.begin() as db:
        query = text("SELECT document FROM comment_messages ORDER BY sequence")
        rows = (await db.execute(query)).all()
        assert [json.loads(row[0]) for row in rows] == [
            {"version": 1, "text": raw, "metadata": scope},
        ] * 2
        # A future private metadata field is not interpreted or overwritten by the editor.
        await db.execute(text("UPDATE comment_messages SET document=json_set(document, "
                              "'$.metadata.future', 'opaque') WHERE id=:pin"), {"pin": pin})
    async with client_for(create_app(settings, repo)) as restarted:
        tag = (await restarted.get(base)).headers["etag"]
        edited = await restarted.patch(
            f"{base}/{pin}", json={"text": "Edited verbatim @ café"},
            headers={**owner, "If-Match": tag},
        )
        assert edited.status_code == 200 and edited.json()["text"] == "Edited verbatim @ café"
        thread = (await restarted.get(f"{base}/{pin}/thread", headers=owner)).json()
        assert thread["pin"]["text"] == thread["messages"][0]["text"] == edited.json()["text"]
        assert thread["messages"][1]["text"] == raw
    async with repo.session_factory() as db:
        query = text("SELECT document FROM comment_messages WHERE id=:pin")
        frozen = await db.scalar(query, {"pin": pin})
        assert json.loads(frozen) == {"version": 1, "text": "Edited verbatim @ café",
                                     "metadata": {**scope, "future": "opaque"}}
    assert await outbox(repo) == []


@pytest.mark.parametrize("first_version", [4, 5])
async def test_new_comments_use_one_immutable_submission_and_one_binding_per_pin(
    rig, tmp_path, first_version
):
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
                assert path in {"/submit", "/submit-v5"} and body["handle"] == bindings[key]
                event = body["event_id"]
                requests.append((key, event))
                existing = gateway_admissions.setdefault(event, (path, raw))
                assert existing == (path, raw)
                original = body.get("text")
                if path == "/submit-v5":
                    original = json.loads(body["document"])["text"]
                if original == "Original committed text" and not dropped:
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
        scoped_messages = {one.json()["message"]["id"]: (project.id, pin)}
        for p, path in [(project, f"/{pin}"), (project, ""), (other, "")]:
            second = await submit(
                client,
                pins_path(p) + path + "/thread",
                owner,
                message(first=not path, text="Follow-up text"),
            )
            assert second.status_code == 201, second.text
            scoped_messages[second.json()["message"]["id"]] = (p.id, second.json()["pin"]["id"])
        rows = await outbox(repo)
        assert len(rows) == 4 and {row["version"] for row in rows} == {5}
        first_event = next(r for r in rows if r["message_id"] == one.json()["message"]["id"])
        async with repo.session_factory.begin() as db:
            if first_version == 4:
                # Fixture for an unchanged row enqueued by the preceding release.
                await db.execute(
                    text("UPDATE comment_event_outbox SET version=4, "
                         "hermes_input='Original committed text' WHERE event_id=:event"),
                    {"event": first_event["event_id"]},
                )
        pin_path = pins_path(project)
        tag = (await client.get(pin_path)).headers["etag"]
        edited = await client.patch(
            f"{pin_path}/{pin}", json={"text": "Changed after commit"},
            headers={**owner, "If-Match": tag},
        )
        assert edited.status_code == 200 and edited.json()["text"] == "Changed after commit"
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
        for row in rows:
            event = row["event_id"]
            path, raw = gateway_admissions[event]
            body = json.loads(raw)
            legacy = event == first_event["event_id"] and first_version == 4
            assert path == ("/submit" if legacy else "/submit-v5")
            field = "text" if legacy else "document"
            assert set(body) == {"project_id", "pin_id", "handle", "event_id", field}
            assert (body["project_id"], body["pin_id"]) == scoped_messages[row["message_id"]]
            expected = "Original committed text" if row == first_event else "Follow-up text"
            if legacy:
                assert body[field] == expected
            else:
                assert body[field] == row["hermes_input"]
                assert json.loads(body[field]) == {
                    "version": 1, "text": expected,
                    "metadata": {
                        "source": "camera_path", "project_id": body["project_id"],
                        "thread_id": body["pin_id"],
                    },
                }
            assert requests.count((scoped_messages[row["message_id"]], event)) == (
                2 if row == first_event else 1
            )
        assert [event for scope, event in requests if scope == (project.id, pin)][:2] == [
            first_event["event_id"], first_event["event_id"]
        ]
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

        web_text = "Web marker " + "現" * 2_114
        web_answer = "Final marker " + "é" * 2_037
        canonical_rows = [
            row("user", 1, "user:cp", "same", submission_id, executed=True),
            row("assistant", 2, "assistant:2", "same response", submission_id),
            row("user", 3, "user:web", web_text, "browser-input", executed=True),
            row("assistant", 4, "assistant:4", web_answer, "browser-input"),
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
                (web_text, None),
                (web_answer, "local_agent"),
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


@pytest.mark.parametrize("predecessor", ["expired", "exhausted", "retryable"])
async def test_same_pin_v4_predecessor_only_blocks_v5_while_retryable(rig, tmp_path, predecessor):
    from camera_path.services.comment_events import MAX_ATTEMPTS, MAX_EVENT_AGE_MS, now_ms
    from camera_path.services.comment_gateway import SUBMISSION_PREFIX

    repo, project, _, _, owner = rig
    settings = Settings(
        _env_file=None,
        **settings_for(tmp_path).model_dump(exclude={"comment_events"}),
        comment_events={
            "editor_username": OWNER,
            "gateway_socket": tmp_path / "unused.sock",
            "gateway_peer_key": "fixture-only-independent-private-peer-key",
        },
    )
    app = create_app(settings, repo)
    base = pins_path(project)
    async with client_for(app) as client:
        first = await submit(client, base + "/thread", owner, message(first=True, text="First"))
        pin = first.json()["pin"]["id"]
        thread = f"{base}/{pin}/thread"
        assert (await submit(client, thread, owner, message(text="Second"))).status_code == 201
        old, new = await outbox(repo)
        assert (
            await submit(client, base + "/thread", owner, message(first=True))
        ).status_code == 201
        _, _, unrelated = await outbox(repo)
        now = now_ms()
        async with repo.session_factory.begin() as db:
            await db.execute(
                text(
                    "UPDATE comment_event_outbox SET attempts=:attempts, "
                    "created_at_ms=:created_at, next_attempt_ms=:due, version=4, "
                    "hermes_input='First' WHERE event_id=:id"
                ),
                {
                    "attempts": MAX_ATTEMPTS if predecessor == "exhausted" else 1,
                    "created_at": now - MAX_EVENT_AGE_MS if predecessor == "expired" else now,
                    "due": now + 60_000,
                    "id": old["event_id"],
                },
            )
            await db.execute(
                text(
                    "UPDATE comment_gateway_threads SET handle='fixture-binding' WHERE pin_id=:pin"
                ),
                {"pin": pin},
            )
        sends = []

        def fake(request):
            body = json.loads(request.content)
            if request.url.path == "/bind":
                return httpx.Response(200, json={"handle": "sibling-binding"})
            if request.url.path == "/observe":
                rows = [
                    dict(
                        role="user",
                        row_id=1,
                        origin="user:first",
                        text="First",
                        time_ms=now,
                        submissions=[SUBMISSION_PREFIX + old["event_id"]],
                        executed=True,
                    ),
                    dict(
                        role="assistant",
                        row_id=2,
                        origin="assistant:2",
                        text="Late answer",
                        time_ms=now,
                        submissions=[SUBMISSION_PREFIX + old["event_id"]],
                        executed=False,
                    ),
                ]
                return httpx.Response(
                    200, json={"handle": body["handle"], "cursor": "saved", "messages": rows}
                )
            event_id = body["event_id"]
            assert request.url.path == ("/submit" if event_id == old["event_id"] else "/submit-v5")
            sends.append(event_id)
            return httpx.Response(200, json={"event_id": body["event_id"]})

        worker = create_app(settings, repo).state.comment_events.gateway
        async with httpx.AsyncClient(
            base_url="http://private.invalid", transport=httpx.MockTransport(fake)
        ) as peer:
            while await worker.dispatch_once(peer):
                pass
            assert unrelated["event_id"] in sends
            assert old["event_id"] not in sends
            if predecessor == "retryable":
                assert sends == [unrelated["event_id"]]
                async with repo.session_factory.begin() as db:
                    await db.execute(
                        text(
                            "UPDATE comment_event_outbox SET next_attempt_ms=0 WHERE event_id=:id"
                        ),
                        {"id": old["event_id"]},
                    )
                while await worker.dispatch_once(peer):
                    pass
                assert sends[1:] == [old["event_id"], new["event_id"]]
                return
            assert new["event_id"] in sends
            before, *_ = await outbox(repo)
            assert before["delivered_at_ms"] is None
            assert before["attempts"] == (MAX_ATTEMPTS if predecessor == "exhausted" else 1)
            assert before["next_attempt_ms"] == now + 60_000
            # Observation from another binding cannot adopt the original or expose its answer.
            async with repo.session_factory.begin() as db:
                await db.execute(
                    text(
                        "UPDATE comment_gateway_threads SET next_poll_ms="
                        "CASE WHEN pin_id=:pin THEN 1 ELSE 0 END"
                    ),
                    {"pin": pin},
                )
            assert await worker.poll_once(peer)
            assert (await outbox(repo))[0] == before
            sibling_path = f"{base}/{unrelated['pin_id']}/thread"
            sibling = await client.get(sibling_path, headers=owner)
            assert len(sibling.json()["messages"]) == 1
            # A late canonical observation is reconciliation, not another send.
            assert await worker.poll_once(peer)
            assert not await worker.dispatch_once(peer)
            after, *_ = await outbox(repo)
            assert after["delivered_at_ms"] is not None and after["attempts"] == before["attempts"]
            assert after["next_attempt_ms"] == before["next_attempt_ms"]
        visible = (await client.get(thread, headers=owner)).json()["messages"]
        assert [row["text"] for row in visible].count("First") == 1
        assert [row["text"] for row in visible].count("Late answer") == 1


async def test_last_attempt_in_flight_fences_a_successor_across_dispatcher_cancellation(
    rig, tmp_path
):
    from camera_path.services.comment_events import MAX_ATTEMPTS, now_ms
    from camera_path.services.comment_gateway import SUBMISSION_PREFIX

    repo, project, _, _, owner = rig
    settings = Settings(
        _env_file=None,
        **settings_for(tmp_path).model_dump(exclude={"comment_events"}),
        comment_events={
            "editor_username": OWNER,
            "gateway_socket": tmp_path / "unused.sock",
            "gateway_peer_key": "fixture-only-independent-private-peer-key",
        },
    )
    app = create_app(settings, repo)
    base = pins_path(project)
    async with client_for(app) as client:
        first = await submit(client, base + "/thread", owner, message(first=True, text="First"))
        pin = first.json()["pin"]["id"]
        thread = f"{base}/{pin}/thread"
        async with repo.session_factory.begin() as db:
            await db.execute(
                text("UPDATE comment_event_outbox SET attempts=:attempts"),
                {"attempts": MAX_ATTEMPTS - 1},
            )
            await db.execute(text("UPDATE comment_gateway_threads SET handle='fixture-binding'"))
        (old,) = await outbox(repo)
        entered, release = asyncio.Event(), asyncio.Event()
        stock_tasks = []
        admitted = []

        async def late_accept(event_id):
            entered.set()
            await release.wait()
            admitted.append(event_id)

        async def fake(request):
            body = json.loads(request.content)
            if request.url.path == "/bind":
                return httpx.Response(200, json={"handle": "sibling-binding"})
            if request.url.path == "/observe":
                rows = []
                if body["pin_id"] == pin and old["event_id"] in admitted:
                    rows = [
                        dict(
                            role="user",
                            row_id=1,
                            origin="user:first",
                            text="First",
                            time_ms=now_ms(),
                            submissions=[SUBMISSION_PREFIX + old["event_id"]],
                            executed=True,
                        )
                    ]
                return httpx.Response(
                    200, json={"handle": body["handle"], "cursor": "saved", "messages": rows}
                )
            event = body["event_id"]
            if event == old["event_id"]:
                task = asyncio.create_task(late_accept(event))
                stock_tasks.append(task)
                await asyncio.shield(task)
            else:
                admitted.append(event)
            return httpx.Response(200, json={"event_id": event})

        async with httpx.AsyncClient(
            base_url="http://private.invalid", transport=httpx.MockTransport(fake)
        ) as peer:
            outgoing = asyncio.create_task(app.state.comment_events.gateway.dispatch_once(peer))
            try:
                await asyncio.wait_for(entered.wait(), 2)
                assert (
                    await submit(client, thread, owner, message(text="Second"))
                ).status_code == 201
                sib = await submit(
                    client, base + "/thread", owner, message(first=True, text="Sibling")
                )
                assert sib.status_code == 201
                _, second, sibling = await outbox(repo)
                outgoing.cancel()
                with suppress(asyncio.CancelledError):
                    await outgoing
                restarted = create_app(settings, repo).state.comment_events.gateway
                while await restarted.dispatch_once(peer):
                    pass
                assert admitted == [sibling["event_id"]], (
                    "A same-pin note overtook the final attempt"
                )
                release.set()
                await asyncio.gather(*stock_tasks)
                while await restarted.poll_once(peer):
                    pass
                assert await restarted.dispatch_once(peer)
                assert not await restarted.dispatch_once(peer)
                assert admitted == [sibling["event_id"], old["event_id"], second["event_id"]]
                after, *_ = await outbox(repo)
                assert after["attempts"] == MAX_ATTEMPTS and after["delivered_at_ms"] is not None
            finally:
                release.set()
                await asyncio.gather(outgoing, *stock_tasks, return_exceptions=True)


@pytest.mark.parametrize("earlier_may_commit", [False, True])
async def test_missing_peer_only_releases_its_own_unsent_claim(rig, tmp_path, earlier_may_commit):
    from camera_path.services.comment_events import MAX_ATTEMPTS

    repo, project, _, _, owner = rig
    absent = tmp_path.parent / f"absent-{uuid4().hex[:6]}"
    settings = Settings(
        _env_file=None,
        **settings_for(tmp_path).model_dump(exclude={"comment_events"}),
        comment_events={
            "editor_username": OWNER,
            "gateway_socket": absent,
            "gateway_peer_key": "fixture-only-independent-private-peer-key",
        },
    )
    app = create_app(settings, repo)
    base = pins_path(project)
    async with client_for(app) as client:
        first = await submit(client, base + "/thread", owner, message(first=True, text="First"))
        pin = first.json()["pin"]["id"]
        thread = f"{base}/{pin}/thread"
        assert (await submit(client, thread, owner, message(text="Second"))).status_code == 201
    old, new = await outbox(repo)
    async with repo.session_factory.begin() as db:
        await db.execute(
            text(
                "UPDATE comment_event_outbox SET attempts=:attempts, "
                "gateway_submit_pending=:pending WHERE event_id=:event_id"
            ),
            {
                "attempts": MAX_ATTEMPTS - 1,
                "pending": earlier_may_commit,
                "event_id": old["event_id"],
            },
        )
        await db.execute(text("UPDATE comment_gateway_threads SET handle='fixture-binding'"))
    worker = app.state.comment_events.gateway
    assert not absent.exists()
    async with worker.client() as peer:
        assert await worker.dispatch_once(peer)  # Real Unix socket dial fails before any write.
    attempted, _ = await outbox(repo)
    assert attempted["attempts"] == MAX_ATTEMPTS
    assert bool(attempted["gateway_submit_pending"]) is earlier_may_commit
    assert attempted["delivered_at_ms"] is None

    def handle(request):
        body = json.loads(request.content)
        assert body["event_id"] == new["event_id"]
        return httpx.Response(200, json={"event_id": body["event_id"]})

    worker = create_app(settings, repo).state.comment_events.gateway
    async with httpx.AsyncClient(
        base_url="http://private.invalid", transport=httpx.MockTransport(handle)
    ) as peer:
        assert await worker.dispatch_once(peer) is not earlier_may_commit


def gateway_settings(tmp_path):
    return Settings(
        _env_file=None,
        **settings_for(tmp_path).model_dump(exclude={"comment_events"}),
        comment_events={
            "editor_username": OWNER,
            "gateway_socket": tmp_path / "unused.sock",
            "gateway_peer_key": "fixture-only-independent-private-peer-key",
        },
    )


async def test_marker_round_trip_keeps_a_held_submission_and_mirrored_identities(rig, tmp_path):
    from camera_path.services.comment_events import MAX_ATTEMPTS, now_ms
    from camera_path.services.comment_gateway import SUBMISSION_PREFIX

    repo, project, _, _, owner = rig
    settings = gateway_settings(tmp_path)
    app = create_app(settings, repo)
    worker = app.state.comment_events.gateway
    base = pins_path(project)
    async with client_for(app) as client:
        first = await submit(client, base + "/thread", owner, message(first=True, text="First"))
        pin = first.json()["pin"]["id"]
        thread = f"{base}/{pin}/thread"
        (old,) = await outbox(repo)
        async with repo.session_factory.begin() as db:
            await db.execute(
                text("UPDATE comment_event_outbox SET attempts=:attempts"),
                {"attempts": MAX_ATTEMPTS - 1},
            )
            await db.execute(
                text(
                    "UPDATE comment_gateway_threads SET handle='fixture-binding', "
                    "cursor='saved-stock-cursor'"
                )
            )
        entered, release = asyncio.Event(), asyncio.Event()
        sent = []
        observed_after_release = False
        calls = []

        def display(role, row, origin, content, submission):
            return {
                "role": role,
                "row_id": row,
                "origin": origin,
                "text": content,
                "time_ms": now_ms(),
                "submissions": [submission],
                "executed": role == "user",
            }

        async def fake(request):
            body = json.loads(request.content)
            calls.append(request.url.path)
            assert body["handle"] == "fixture-binding"
            if request.url.path == "/submit-v5":
                if body["event_id"] == old["event_id"]:
                    entered.set()
                    await release.wait()
                    sent.append(body["event_id"])
                    return httpx.Response(502)  # Only the later stock observation proves admission.
                sent.append(body["event_id"])
                return httpx.Response(200, json={"event_id": body["event_id"]})
            assert request.url.path == "/observe"
            rows = [
                display("user", 1, "user:web", "From WebUI", "web-input"),
                display("assistant", 2, "assistant:2", "Web answer", "web-input"),
            ]
            if observed_after_release:
                prompt = SUBMISSION_PREFIX + old["event_id"]
                rows.extend(
                    [
                        display("user", 3, "user:first", "First", prompt),
                        display("assistant", 4, "assistant:4", "Late answer", prompt),
                    ]
                )
            return httpx.Response(
                200,
                json={"handle": body["handle"], "cursor": "saved-stock-cursor", "messages": rows},
            )

        async def binding():
            async with repo.session_factory() as db:
                return (
                    (await db.execute(text("SELECT * FROM comment_gateway_threads")))
                    .mappings()
                    .one()
                )

        async with httpx.AsyncClient(
            base_url="http://private.invalid", transport=httpx.MockTransport(fake)
        ) as peer:
            assert await worker.poll_once(peer)
            original_web = (await client.get(thread, headers=owner)).json()["messages"][1:]
            assert len(original_web) == 2
            inflight = asyncio.create_task(worker.dispatch_once(peer))
            try:
                await asyncio.wait_for(entered.wait(), 2)
                assert (
                    await submit(client, thread, owner, message(text="Second"))
                ).status_code == 201
                before = await outbox(repo)
                bound = await binding()
                marker = {
                    "marker_id": pin,
                    "destination": "anchor",
                    "lift": 1,
                    "client_conversion_id": str(uuid4()),
                }
                raised = await submit(client, base + "/convert", owner, marker)
                assert raised.status_code == 200 and "fixture-binding" not in raised.text
                assert (await client.get(thread, headers=owner)).status_code == 404
                assert await outbox(repo) == before
                assert await binding() == bound
                restarted = create_app(settings, repo).state.comment_events.gateway
                assert not await restarted.poll_once(peer) and not await restarted.dispatch_once(
                    peer
                )
                assert calls == ["/observe", "/submit-v5"]
                marker = {
                    "marker_id": pin,
                    "destination": "comment",
                    "client_conversion_id": str(uuid4()),
                }
                assert (await submit(client, base + "/convert", owner, marker)).status_code == 200
                assert await outbox(repo) == before and await binding() == bound
                assert not await restarted.dispatch_once(peer)
                release.set()
                assert await inflight
                observed_after_release = True
                async with repo.session_factory.begin() as db:
                    await db.execute(text("UPDATE comment_gateway_threads SET next_poll_ms=0"))
                assert await restarted.poll_once(
                    peer
                )  # Stock repeats exactly the old Web rows, too.
                assert await restarted.dispatch_once(peer)
                assert sent == [old["event_id"], before[1]["event_id"]]
                seen = (await client.get(thread, headers=owner)).json()["messages"]
                assert [
                    r for r in seen if r["text"] in {"From WebUI", "Web answer"}
                ] == original_web
                assert [r["text"] for r in seen].count("Late answer") == 1
                result = await client.delete(
                    f"{base}/{pin}",
                    headers={**owner, "If-Match": (await client.get(base)).headers["etag"]},
                )
                assert result.status_code == 204 and await outbox(repo) == []
                async with repo.session_factory() as db:
                    assert (
                        await db.scalar(text("SELECT count(*) FROM comment_gateway_threads")) == 0
                    )
            finally:
                release.set()
                await asyncio.gather(inflight, return_exceptions=True)


async def test_public_nul_comment_is_saved_without_gateway_work(rig, tmp_path):
    repo, project, _, _, owner = rig
    app = create_app(gateway_settings(tmp_path), repo)
    base = pins_path(project)
    async with client_for(app) as client:
        bad = await submit(client, base + "/thread", owner, message(first=True, text="a\0b"))
        assert bad.status_code == 201 and bad.json()["message"]["text"] == "a\0b"
        assert await outbox(repo) == []
        path = f"{base}/{bad.json()['pin']['id']}/thread"
        good = await submit(client, path, owner, message(text="Current café 現 😀"))
        assert good.status_code == 201
        (event,) = await outbox(repo)
        assert json.loads(event["hermes_input"])["text"] == "Current café 現 😀"
        invalid = await client.post(
            path,
            content=json.dumps(message(text="\ud800")),
            headers={
                **owner,
                "If-Match": good.headers["etag"],
                "Content-Type": "application/json",
            },
        )
        assert invalid.status_code == 422 and (await outbox(repo)) == [event]


@pytest.mark.parametrize("earlier_uncertain", [False, True])
async def test_invalid_frozen_input_never_reserves_or_clears_an_earlier_fence(
    rig,
    tmp_path,
    earlier_uncertain,
):
    repo, project, _, _, owner = rig
    app = create_app(gateway_settings(tmp_path), repo)
    base = pins_path(project)
    async with client_for(app) as client:
        first = await submit(client, base + "/thread", owner, message(first=True, text="First"))
        pin = first.json()["pin"]["id"]
        assert (
            await submit(client, f"{base}/{pin}/thread", owner, message(text="Next"))
        ).status_code == 201
    old, following = await outbox(repo)
    async with repo.session_factory.begin() as db:
        await db.execute(
            text(
                "UPDATE comment_event_outbox SET hermes_input=:body, attempts=1, "
                "gateway_submit_pending=:pending WHERE event_id=:event"
            ),
            {"body": "old\0frozen", "pending": earlier_uncertain, "event": old["event_id"]},
        )
        await db.execute(text("UPDATE comment_gateway_threads SET handle='fixture-binding'"))

    def valid_only(request):
        body = json.loads(request.content)
        assert body["event_id"] == following["event_id"]
        assert body["document"] == following["hermes_input"]
        assert json.loads(body["document"])["text"] == "Next"
        return httpx.Response(200, json={"event_id": body["event_id"]})

    worker = app.state.comment_events.gateway
    async with httpx.AsyncClient(
        base_url="http://private.invalid", transport=httpx.MockTransport(valid_only)
    ) as peer:
        assert await worker.dispatch_once(peer)  # Only the incompatible local event is classified.
        assert await worker.dispatch_once(peer) is not earlier_uncertain
    old, _ = await outbox(repo)
    assert old["attempts"] == 1 and bool(old["gateway_submit_pending"]) is earlier_uncertain
    assert old["hermes_input"] == "old\0frozen" and old["delivered_at_ms"] is None


async def test_poll_from_before_marker_round_trip_cannot_commit_its_cursor(rig, tmp_path):
    repo, project, _, _, owner = rig
    app = create_app(gateway_settings(tmp_path), repo)
    base = pins_path(project)
    async with client_for(app) as client:
        first = await submit(client, base + "/thread", owner, message(first=True, text="First"))
        pin = first.json()["pin"]["id"]
        path = f"{base}/{pin}/thread"
        async with repo.session_factory.begin() as db:
            await db.execute(
                text("UPDATE comment_gateway_threads SET handle='binding', cursor='old'")
            )
        entered, release = asyncio.Event(), asyncio.Event()

        async def hold(request):
            assert request.url.path == "/observe"
            entered.set()
            await release.wait()
            return httpx.Response(
                200,
                json={
                    "handle": "binding",
                    "cursor": "stale",
                    "messages": [
                        {
                            "role": "user",
                            "row_id": 1,
                            "origin": "user:stale",
                            "text": "Stale read",
                            "time_ms": 1,
                            "submissions": ["web-stale"],
                            "executed": True,
                        }
                    ],
                },
            )

        async with httpx.AsyncClient(
            base_url="http://private.invalid", transport=httpx.MockTransport(hold)
        ) as peer:
            observing = asyncio.create_task(app.state.comment_events.gateway.poll_once(peer))
            try:
                await asyncio.wait_for(entered.wait(), 2)
                for destination in ("anchor", "comment"):
                    payload = {
                        "marker_id": pin,
                        "destination": destination,
                        "client_conversion_id": str(uuid4()),
                    }
                    if destination == "anchor":
                        payload["lift"] = 1
                    assert (
                        await submit(client, base + "/convert", owner, payload)
                    ).status_code == 200
            finally:
                release.set()
                await observing
        async with repo.session_factory() as db:
            assert await db.scalar(text("SELECT cursor FROM comment_gateway_threads")) == "old"
        given = first.json()
        assert (await client.get(path, headers=owner)).json() == {
            "pin": given["pin"],
            "messages": [given["message"]],
        }
