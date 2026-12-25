import asyncio
import sqlite3
import sys
from contextlib import closing, suppress
from pathlib import Path
from uuid import uuid4

import aiosqlite
import pytest
import test_auth
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError

from camera_path.config import Settings
from camera_path.persistence.hermes_comment_jobs import HermesCommentJob
from camera_path.services import comment_message_mutations
from camera_path.services.comment_scene_diffs import ReplaceCommentSceneDiff
from camera_path.services.hermes_comment_dispatch import HermesCommentDispatcher
from camera_path.services.hermes_comment_work import HermesCommentWork, JobStale, ToolRejected

auth_app = test_auth.auth_app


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
