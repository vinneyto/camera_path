import asyncio
import json
import signal
import sqlite3
import sys
from contextlib import closing, suppress
from pathlib import Path
from uuid import uuid4

import aiosqlite
import pytest
import test_auth
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select, text
from sqlalchemy.exc import DatabaseError, IntegrityError, OperationalError

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.persistence.hermes_comment_jobs import HermesCommentJob
from camera_path.services import comment_message_mutations, hermes_comment_dispatch
from camera_path.services.comment_scene_diffs import ReplaceCommentSceneDiff
from camera_path.services.hermes_comment_dispatch import HermesCommentDispatcher
from camera_path.services.hermes_comment_work import HermesCommentWork, JobStale, ToolRejected

auth_app = test_auth.auth_app


def dispatcher_settings(tmp_path, **kwargs):
    runtime = tmp_path / "runtime"
    runtime.mkdir(exist_ok=True)
    return Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'auth.sqlite3'}",
        hermes_comment_enabled=True,
        hermes_comment_runtime_dir=runtime,
        hermes_comment_model="fixture",
        hermes_comment_base_url="http://127.0.0.1:8081/v1",
        hermes_comment_api_key="local-fixture",
        **kwargs,
    )


@pytest.fixture
async def fixture(auth_app):
    app = auth_app
    notified = asyncio.Event()
    app.state.comment_threads.on_hermes_job_committed = notified.set
    work = HermesCommentWork(app.state.comment_scene_diffs, app.state.comment_event_hub)
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as client:
        client.headers["Authorization"] = f"Bearer {await test_auth.sign_in(client)}"
        project = (await client.post("/api/v1/projects", json={"name": "Fixture"})).json()
        base = f"/api/v1/projects/{project['id']}"

        async def change(method, path, body):
            revision = (await client.get(base)).headers["etag"]
            return await client.request(
                method, base + path, json=body, headers={"If-Match": revision}
            )

        yield client, base, change, work, notified


def note():
    return {"client_message_id": str(uuid4()), "text": "Hide cube", "position": [0, 0, 0]}


async def test_runtime_cannot_load_an_ignored_checkout_dotenv(fixture, tmp_path):
    _, _, _, work, _ = fixture
    runtime = tmp_path / "hermes"
    runtime.mkdir()
    (runtime / ".env").touch()
    integration = Path(__file__).resolve().parents[2] / "integrations/hermes-comment-agent"
    settings = Settings(
        _env_file=None,
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'jobs.sqlite3'}",
        hermes_comment_runtime_dir=runtime,
        hermes_comment_integration_dir=integration,
        hermes_comment_model="fixture",
        hermes_comment_base_url="http://127.0.0.1:8081/v1",
        hermes_comment_api_key="local-fixture",
    )
    with pytest.raises(ValueError, match=r"cannot contain a \.env"):
        await HermesCommentDispatcher(work, settings).verify_runtime()
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-IB",
        str(integration / "launch.py"),
        str(runtime),
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await process.communicate()
    assert process.returncode == 1 and b"cannot contain a .env" in stderr


async def test_runtime_git_probe_timeout_reaps_its_subprocess(fixture, tmp_path, monkeypatch):
    _, _, _, work, _ = fixture
    dispatcher = HermesCommentDispatcher(work, dispatcher_settings(tmp_path))
    spawn = asyncio.create_subprocess_exec
    started = []

    async def hold_git(_git, *_args, **kwargs):
        process = await spawn(sys.executable, "-c", "import time; time.sleep(60)", **kwargs)
        started.append(process)
        return process

    monkeypatch.setattr(hermes_comment_dispatch, "STARTUP_GIT_TIMEOUT", 0.1)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", hold_git)
    with pytest.raises(TimeoutError):
        await dispatcher._git("rev-parse", "HEAD")
    (child,) = started
    assert child.returncode == -signal.SIGKILL


async def test_job_admission_is_atomic_and_wakes_only_after_commit(fixture):
    client, base, change, work, notified = fixture
    async with work.sessions.begin() as session:
        await session.execute(
            text("""CREATE TRIGGER reject_job BEFORE INSERT ON hermes_comment_jobs
            BEGIN SELECT RAISE(ABORT, 'fixture failure'); END""")
        )
    body = note()
    previous = await client.get(base)
    assert (await change("POST", "/comment-pins/thread", body)).status_code == 500
    assert not notified.is_set()
    assert (await client.get(base)).headers["etag"] == previous.headers["etag"]
    assert (await client.get(base + "/comment-pins")).json() == []
    assert await work.claim_next() is None
    async with work.sessions.begin() as session:
        await session.execute(text("DROP TRIGGER reject_job"))
    response = await change("POST", "/comment-pins/thread", body)
    assert response.status_code == 201 and notified.is_set()
    bound = await work.claim_next()
    assert bound.message_id == response.json()["message"]["id"]


@pytest.mark.parametrize("fail_commit", [False, True])
async def test_cancelled_http_submission_joins_commit_and_publishes_once(
    fixture, monkeypatch, fail_commit
):
    client, base, _, work, notified = fixture
    body = note()
    path = base + "/comment-pins/thread"
    headers = {"If-Match": (await client.get(base)).headers["etag"]}
    entered, release, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit

    async def hold_commit(connection):
        if not entered.is_set():
            entered.set()
            await release.wait()
            try:
                if fail_commit:
                    raise sqlite3.OperationalError("fixture commit failure")
                await commit(connection)
            finally:
                completed.set()
        else:
            await commit(connection)

    monkeypatch.setattr(aiosqlite.Connection, "commit", hold_commit)
    with work.events.subscribe(base.rsplit("/", 1)[-1]) as subscriber:
        request = asyncio.create_task(client.post(path, headers=headers, json=body))
        try:
            await asyncio.wait_for(entered.wait(), 2)
            assert not notified.is_set()
            request.cancel()
            await asyncio.sleep(0)
            request.cancel()
            await asyncio.sleep(0)
            joined = not request.done()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await request
        await asyncio.wait_for(completed.wait(), 2)

        pins = (await client.get(base + "/comment-pins")).json()
        async with work.sessions() as session:
            jobs = (await session.scalars(select(HermesCommentJob))).all()
        if fail_commit:
            assert pins == [] and jobs == [] and not notified.is_set()
            assert (await client.get(base)).headers["etag"] == headers["If-Match"]
        else:
            (job,) = jobs
            assert len(pins) == 1 and job.pin_id == pins[0]["id"] and job.state == "queued"
            assert notified.is_set()
            events = [await asyncio.wait_for(subscriber.receive(), 1) for _ in range(2)]
            assert [event.entity for event in events] == ["comment", "message"]
            assert events[-1].message_id == job.message_id
            notified.clear()
            replay = await client.post(path, headers=headers, json=body)
            assert replay.status_code == 201 and replay.json()["message"]["id"] == job.message_id
            assert notified.is_set()  # A still-queued receipt can prompt a drain, not a new job.
            async with work.sessions() as session:
                assert (await session.scalars(select(HermesCommentJob.id))).all() == [job.id]
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.05)
        assert joined, "the cancelled request released ownership before commit finished"


@pytest.mark.parametrize("fail_commit", [False, True])
async def test_cancelled_finalization_joins_commit_and_publishes_only_committed_events(
    fixture, monkeypatch, fail_commit
):
    client, base, change, work, _ = fixture
    placement = (await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})).json()
    item = (await change("POST", "/comment-pins/thread", note())).json()
    bound = await work.claim_next()
    assert bound.message_id == item["message"]["id"]
    await work.read_thread(bound)
    _, revision = await work.read_scene(bound)
    path = base + f"/comment-pins/{bound.pin_id}/thread"
    tag = (await client.get(base)).headers["etag"]
    entered, release, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    commit = aiosqlite.Connection.commit
    commits = 0

    async def hold_final_commit(connection):
        nonlocal commits
        commits += 1
        if commits != 2:
            return await commit(connection)
        entered.set()
        try:
            await release.wait()
            if fail_commit:
                raise sqlite3.OperationalError("fixture final commit failure")
            await commit(connection)
        finally:
            completed.set()

    monkeypatch.setattr(aiosqlite.Connection, "commit", hold_final_commit)
    operations = [
        {"op": "update_model", "object_id": placement["id"], "changes": {"visible": False}}
    ]
    with work.events.subscribe(bound.project_id) as subscriber:
        publish = asyncio.create_task(
            work.publish(bound, revision, {"operations": operations, "summary": "Hide cube"})
        )
        try:
            await asyncio.wait_for(entered.wait(), 2)
            async with work.sessions() as session:
                assert (await session.get(HermesCommentJob, bound.id)).state == "published"
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(subscriber.receive(), 0.05)
            for _ in range(2):
                publish.cancel()
                await asyncio.sleep(0)
            joined = not publish.done()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await publish
        await asyncio.wait_for(completed.wait(), 2)
        thread = (await client.get(path)).json()
        async with work.sessions() as session:
            state = (await session.get(HermesCommentJob, bound.id)).state
        if fail_commit:
            assert state == "published" and thread["pin"]["status"] == "in_progress"
            assert len(thread["messages"]) == 1
            assert (await client.get(base)).headers["etag"] == tag
        else:
            assert state == "saved" and thread["pin"]["status"] == "done"
            assert len(thread["messages"]) == 2 and thread["messages"][-1]["is_solution"]
            events = [await asyncio.wait_for(subscriber.receive(), 1) for _ in range(2)]
            assert [event.entity for event in events] == ["comment", "message"]
            assert {event.comment_id for event in events} == {bound.pin_id}
            assert events[-1].message_id == thread["messages"][-1]["id"]
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(subscriber.receive(), 0.05)
        assert joined, "cancelled publication did not join the final DB commit"
    assert (await client.get(path + "/scene-diff")).json()["operations"] == operations
    assert (await client.get(base + "/scene-objects")).json() == [placement]
    if fail_commit:
        await work.recover_interrupted()
        assert (await client.get(path + "/scene-diff")).json()["operations"] == operations
        thread = (await client.get(path)).json()
        assert len(thread["messages"]) == 2 and not thread["messages"][-1]["is_solution"]
        async with work.sessions() as session:
            assert (await session.get(HermesCommentJob, bound.id)).state == "ambiguous"


@pytest.mark.parametrize("failure", ["transient", "finish", "persistent", "fatal"])
async def test_dispatcher_io_supervision_and_health(auth_app, monkeypatch, tmp_path, failure):
    settings = dispatcher_settings(
        tmp_path,
        jwt_secret=test_auth.SECRET,
        auth_second_factor="off",
        library_directory=tmp_path / "library",
    )
    app = create_app(settings, auth_app.state.project_repository)
    healthy_idle, fault = asyncio.Event(), asyncio.Event()
    claims, attempts, workers = 0, 0, []
    original_claim = HermesCommentWork.claim_next
    inject = False

    # aiosqlite's cursor is the path SQLAlchemy uses for a real claim statement.
    cursor_execute = aiosqlite.Cursor.execute

    async def cursor_with_fault(cursor, sql, *args, **kwargs):
        nonlocal attempts
        operation = sql.lstrip()
        target = "state=?, finished_at=" if failure == "finish" else "state=? WHERE"
        if inject and operation.startswith("UPDATE hermes_comment_jobs SET " + target):
            attempts += 1
            if failure not in {"transient", "finish"} or attempts == 1:
                error = (
                    sqlite3.DatabaseError("database disk image is malformed")
                    if failure == "fatal"
                    else sqlite3.OperationalError("fixture I/O failure")
                )
                error.sqlite_errorcode = (
                    sqlite3.SQLITE_CORRUPT if failure == "fatal" else sqlite3.SQLITE_IOERR_WRITE
                )
                fault.set()
                raise error
        return await cursor_execute(cursor, sql, *args, **kwargs)

    async def observe_claim(work):
        nonlocal claims
        claims += 1
        result = await original_claim(work)
        if result is None:
            healthy_idle.set()
        return result

    async def worker(dispatcher, bound):
        workers.append(bound.message_id)
        await dispatcher.work.read_thread(bound)
        return "unsupported"

    async def verified_runtime(_):
        pass

    async def await_health(client, expected):
        async with asyncio.timeout(4):
            while True:
                result = await client.get("/health")
                if result.json().get("hermes_comment_dispatcher", "ok") == expected:
                    return result
                await asyncio.sleep(0.01)

    monkeypatch.setattr(aiosqlite.Cursor, "execute", cursor_with_fault)
    monkeypatch.setattr(HermesCommentWork, "claim_next", observe_claim)
    monkeypatch.setattr(HermesCommentDispatcher, "verify_runtime", verified_runtime)
    monkeypatch.setattr(HermesCommentDispatcher, "run_worker", worker)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client,
    ):
        await asyncio.wait_for(healthy_idle.wait(), 2)
        assert (await await_health(client, "ok")).json() == {"status": "ok"}
        client.headers["Authorization"] = f"Bearer {await test_auth.sign_in(client)}"
        project = (await client.post("/api/v1/projects", json={"name": "Dispatcher"})).json()
        base = f"/api/v1/projects/{project['id']}"
        healthy_idle.clear()
        inject = True
        item = await client.post(
            base + "/comment-pins/thread",
            headers={"If-Match": (await client.get(base)).headers["etag"]},
            json=note(),
        )
        assert item.status_code == 201
        await asyncio.wait_for(fault.wait(), 1)
        if failure in {"transient", "finish"}:
            await asyncio.wait_for(healthy_idle.wait(), 2)
            assert (await await_health(client, "ok")).json() == {"status": "ok"}
            async with app.state.project_repository.session_factory() as session:
                job = await session.scalar(select(HermesCommentJob))
                assert job.state == ("failed" if failure == "finish" else "unsupported")
            assert workers == [item.json()["message"]["id"]]
        else:
            health = await await_health(client, "failed")
            assert health.status_code == 503
            if failure == "fatal":
                assert attempts == 1
            else:
                assert 2 <= attempts <= 6
            assert not workers
            assert (await client.get(base)).status_code == 200
            async with app.state.project_repository.session_factory() as session:
                assert (await session.scalar(select(HermesCommentJob))).state == "queued"
        drained = claims
        await asyncio.sleep(0.15)
        assert drained == claims


@pytest.mark.parametrize("failure", ["corrupt", "transient-io", "invalid-proposal", "constraint"])
async def test_dispatcher_supervises_scene_tool_faults_without_job_replay(
    auth_app, monkeypatch, tmp_path, failure
):
    settings = dispatcher_settings(
        tmp_path,
        jwt_secret=test_auth.SECRET,
        auth_second_factor="off",
        library_directory=tmp_path / "library",
    )
    repository = auth_app.state.project_repository
    app = create_app(settings, repository)
    first_claimed, queued, settled = asyncio.Event(), asyncio.Event(), asyncio.Event()
    workers, driver_errors, rejections = [], [], []
    recovery_passes = 0
    proposal_args = {}
    cursor_execute = aiosqlite.Cursor.execute
    claim_next = HermesCommentWork.claim_next
    recover_interrupted = HermesCommentWork.recover_interrupted
    run = HermesCommentDispatcher.run

    async def cursor_with_fault(cursor, sql, *args, **kwargs):
        if "FROM scene_objects LEFT OUTER JOIN" in sql:
            if failure == "corrupt":
                error = sqlite3.DatabaseError("database disk image is malformed")
                error.sqlite_errorcode = sqlite3.SQLITE_CORRUPT
                raise error
            if failure == "transient-io" and not driver_errors:
                error = sqlite3.OperationalError("disk I/O error")
                error.sqlite_errorcode = sqlite3.SQLITE_IOERR_READ
                raise error
        return await cursor_execute(cursor, sql, *args, **kwargs)

    def observe_driver_wrap(context):
        error = context.sqlalchemy_exception
        if error is not None and hasattr(error.orig, "sqlite_errorcode"):
            driver_errors.append((type(error), error.orig.sqlite_errorcode))

    async def observe_claim(work):
        bound = await claim_next(work)
        if bound is None and queued.is_set():
            settled.set()  # Drain became idle after processing the admitted jobs.
        return bound

    async def observe_recovery(work):
        nonlocal recovery_passes
        await recover_interrupted(work)
        recovery_passes += 1

    async def observe_run(dispatcher):
        await run(dispatcher)
        settled.set()  # A fatal storage error stopped the drain.

    async def verified_runtime(_):
        pass

    async def worker(dispatcher, bound):
        workers.append(bound.message_id)
        first_claimed.set()
        await queued.wait()
        # Replace only the external peer: exercise the real IPC router and SQL-backed tools.
        reader = asyncio.StreamReader()

        def send(frame):
            reader.feed_data((json.dumps(frame) + "\n").encode())

        class Peer:
            def write(self, payload):
                response = json.loads(payload)
                if receipt := response.get("graph_receipt"):
                    if failure in {"invalid-proposal", "constraint"} and len(workers) == 1:
                        send(
                            {
                                "tool": "create_proposal",
                                "args": proposal_args,
                                "graph_receipt": receipt,
                            }
                        )
                        reader.feed_eof()
                    else:
                        send({"done": "unsupported"})
                        reader.feed_eof()
                elif not response["ok"]:
                    rejections.append(response["error"])

            async def drain(self):
                pass

        send({"tool": "read_thread", "args": {}})
        send({"tool": "read_scene", "args": {}})
        return await dispatcher.serve(bound, reader, Peer())

    monkeypatch.setattr(aiosqlite.Cursor, "execute", cursor_with_fault)
    monkeypatch.setattr(HermesCommentWork, "claim_next", observe_claim)
    monkeypatch.setattr(HermesCommentWork, "recover_interrupted", observe_recovery)
    monkeypatch.setattr(HermesCommentDispatcher, "run", observe_run)
    monkeypatch.setattr(HermesCommentDispatcher, "verify_runtime", verified_runtime)
    monkeypatch.setattr(HermesCommentDispatcher, "run_worker", worker)
    event.listen(repository.engine.sync_engine, "handle_error", observe_driver_wrap)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client,
    ):
        client.headers["Authorization"] = f"Bearer {await test_auth.sign_in(client)}"
        project = (await client.post("/api/v1/projects", json={"name": "Dispatcher"})).json()
        base = f"/api/v1/projects/{project['id']}"
        if failure == "constraint":
            placement = await client.post(
                base + "/scene-objects",
                headers={"If-Match": (await client.get(base)).headers["etag"]},
                json={"primitive": '{"type":"cube"}'},
            )
            assert placement.status_code == 201
            proposal_args = {
                "operations": [
                    {
                        "op": "update_model",
                        "object_id": placement.json()["id"],
                        "changes": {"visible": False},
                    }
                ],
                "summary": "Hide cube",
            }
            async with repository.session_factory.begin() as session:
                await session.execute(
                    text("""CREATE TRIGGER reject_draft
                    BEFORE INSERT ON comment_scene_diffs
                    BEGIN SELECT RAISE(ABORT, 'fixture constraint'); END""")
                )
        messages = []
        for index in range(2):
            response = await client.post(
                base + "/comment-pins/thread",
                headers={"If-Match": (await client.get(base)).headers["etag"]},
                json=note(),
            )
            assert response.status_code == 201
            messages.append(response.json()["message"]["id"])
            if index == 0:
                await asyncio.wait_for(first_claimed.wait(), 2)
        queued.set()
        await asyncio.wait_for(settled.wait(), 4)
        health = await client.get("/health")
        ordinary = await client.get(base)
        assert ordinary.status_code == 200 and ordinary.json()["id"] == project["id"]
        async with repository.session_factory() as session:
            rows = (await session.scalars(select(HermesCommentJob))).all()
            jobs = {row.message_id: (row.state, row.started_at, row.finished_at) for row in rows}
        # Recovery runs once at startup and once more only after transient I/O.
        assert recovery_passes == (2 if failure == "transient-io" else 1)
        if failure == "corrupt":
            assert set(driver_errors) == {(DatabaseError, sqlite3.SQLITE_CORRUPT)}
            assert (health.status_code, health.json(), [jobs[m][0] for m in messages]) == (
                503,
                {"status": "degraded", "hermes_comment_dispatcher": "failed"},
                ["running", "queued"],
            )
            assert jobs[messages[1]] == ("queued", None, None)
            assert workers == messages[:1]
            assert driver_errors == [(DatabaseError, sqlite3.SQLITE_CORRUPT)]
        else:
            assert health.status_code == 200 and health.json() == {"status": "ok"}
            assert [jobs[m][0] for m in messages] == ["failed", "unsupported"]
            assert workers == messages
            if failure == "transient-io":
                assert driver_errors == [(OperationalError, sqlite3.SQLITE_IOERR_READ)]
            elif failure == "constraint":
                assert driver_errors == [(IntegrityError, sqlite3.SQLITE_CONSTRAINT_TRIGGER)]
            else:
                assert driver_errors == []
                assert rejections == ["Invalid proposal operations or summary"]


async def test_dispatcher_retries_a_real_sqlite_writer_lock_without_idle_polling(
    fixture, monkeypatch, tmp_path
):
    client, base, change, work, _ = fixture
    observed_error, idle = asyncio.Event(), asyncio.Event()
    claim = work.claim_next
    attempts = 0

    async def claim_with_short_busy_timeout():
        nonlocal attempts
        attempts += 1
        try:
            result = await claim()
        except OperationalError:
            observed_error.set()
            raise
        if result is None:
            idle.set()
        return result

    async def run_worker(bound):
        await work.read_thread(bound)
        return "unsupported"

    runtime = tmp_path / "runtime"
    runtime.mkdir()
    dispatcher = HermesCommentDispatcher(
        work,
        Settings(
            _env_file=None,
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'auth.sqlite3'}",
            hermes_comment_runtime_dir=runtime,
            hermes_comment_model="fixture",
            hermes_comment_base_url="http://127.0.0.1:8081/v1",
            hermes_comment_api_key="local-fixture",
        ),
    )
    monkeypatch.setattr(work, "claim_next", claim_with_short_busy_timeout)
    monkeypatch.setattr(dispatcher, "run_worker", run_worker)
    async with work.sessions() as session:
        await session.execute(text("PRAGMA busy_timeout=1"))
    task = asyncio.create_task(dispatcher.run())
    try:
        await asyncio.wait_for(idle.wait(), 2)
        initial = attempts
        await asyncio.sleep(0.15)
        assert attempts == initial
        idle.clear()
        response = await change("POST", "/comment-pins/thread", note())
        assert response.status_code == 201
        with closing(sqlite3.connect(dispatcher.database)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            dispatcher.notify()
            await asyncio.wait_for(observed_error.wait(), 7)
            writer.rollback()
        # No second wake is needed to recover outstanding drain work.
        await asyncio.wait_for(idle.wait(), 2)
        path = base + f"/comment-pins/{response.json()['pin']['id']}/thread"
        assert len((await client.get(path)).json()["messages"]) == 2
        async with work.sessions() as session:
            assert (await session.scalar(select(HermesCommentJob))).state == "unsupported"
        drained = attempts
        await asyncio.sleep(0.15)
        assert attempts == drained
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError, OperationalError):
            await task


async def test_same_millisecond_owner_revisions_are_not_reusable(fixture, monkeypatch):
    client, base, change, work, _ = fixture
    monkeypatch.setattr(comment_message_mutations, "comment_time", lambda: 123)
    item = (await change("POST", "/comment-pins/thread", note())).json()
    pin = item["pin"]["id"]
    path = f"/comment-pins/{pin}/thread/messages/{item['message']['id']}"
    first = await change("PATCH", path, {"text": "Temporary"})
    assert first.status_code == 200 and first.json()["message"]["edited_at"] == 123
    async with work.sessions.begin() as session:
        # Bind the job to this edit just for this unit fixture: actual admission is on submit only.
        job = await session.scalar(select(HermesCommentJob))
        job.message_version = 2
    bound = await work.claim_next()
    assert (await work.read_thread(bound))["message"]["version"] == 2
    second = await change("PATCH", path, {"text": "Different in same millisecond"})
    third = await change("PATCH", path, {"text": "Temporary"})
    assert second.json()["message"]["edited_at"] == third.json()["message"]["edited_at"] == 123
    assert third.json()["message"]["text"] == first.json()["message"]["text"]
    with pytest.raises(JobStale, match="bound comment is no longer current"):
        await work.read_scene(bound)
    assert await work.finish(bound, "stale") == "stale"
    thread = (await client.get(base + path.split("/messages/")[0])).json()
    assert thread["pin"]["status"] == "not_in_progress" and len(thread["messages"]) == 1


async def test_published_draft_reconciles_exactly_without_a_write_retry(fixture, monkeypatch):
    client, base, change, work, _ = fixture
    placement = (await change("POST", "/scene-objects", {"primitive": '{"type":"cube"}'})).json()
    item = (await change("POST", "/comment-pins/thread", note())).json()
    bound = await work.claim_next()
    assert bound.message_id == item["message"]["id"]
    await work.read_thread(bound)
    _, revision = await work.read_scene(bound)
    finish = work.finish
    competitor = {
        "op": "update_model",
        "object_id": placement["id"],
        "changes": {"scale": [2, 2, 2]},
    }

    async def intervening_draft(scope, outcome, **kwargs):
        assert outcome == "saved"
        async with work.sessions() as session:
            assert (await session.get(HermesCommentJob, scope.id)).state == "published"
        await work.proposals.replace(
            scope.project_id,
            scope.pin_id,
            ReplaceCommentSceneDiff(revision=1, operations=[competitor]),
        )
        return await finish(scope, outcome, **kwargs)

    monkeypatch.setattr(work, "finish", intervening_draft)
    with pytest.raises(ToolRejected, match="readback"):
        await work.publish(
            bound,
            revision,
            {
                "operations": [
                    {
                        "op": "update_model",
                        "object_id": placement["id"],
                        "changes": {"visible": False},
                    }
                ],
                "summary": "Hide cube",
            },
        )
    assert await finish(bound, "failed") is None
    thread = base + f"/comment-pins/{bound.pin_id}/thread"
    assert (await client.get(thread + "/scene-diff")).json() == {
        "state": "draft",
        "revision": 2,
        "operations": [competitor],
        "receipt": None,
    }
    assert (await client.get(base + "/scene-objects")).json() == [placement]
    result = (await client.get(thread)).json()
    assert result["pin"]["status"] == "not_in_progress"
    assert result["messages"][-1]["author_kind"] == "local_agent"
    assert not result["messages"][-1]["is_solution"]
    async with work.sessions() as session:
        assert (await session.get(HermesCommentJob, bound.id)).state == "ambiguous"
