import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, Request
from starlette.requests import ClientDisconnect

from camera_path.persistence.enums import JobStatus
from camera_path.routers.jobs import stream_job_status
from camera_path.services import job_events


async def test_job_watch_is_shared_and_stream_slots_are_released(monkeypatch):
    monkeypatch.setattr(job_events, "MAX_STREAMS", 2)
    status = AsyncMock(return_value=(JobStatus.QUEUED, None))
    events = job_events.JobEventStreams(status)
    first = await events.subscribe("job")
    second = await events.subscribe("job")
    try:
        assert first.watch is second.watch
        status.assert_awaited_once_with("job")
        with pytest.raises(HTTPException) as error:
            await events.subscribe("other")
        assert error.value.status_code == 429
    finally:
        await events.close(first)
        await events.close(second)
    freed = await events.subscribe("other")
    await events.close(freed)
    assert events.subscribers == 0 and not events.watches


async def test_stream_delivers_terminal_status_to_a_slow_subscriber(monkeypatch):
    monkeypatch.setattr(job_events, "POLL_SECONDS", 0)
    status = AsyncMock(side_effect=[(JobStatus.QUEUED, None), (JobStatus.SUCCEEDED, None)])
    events = job_events.JobEventStreams(status)
    stream = await events.subscribe("job")
    frames = events.events(stream)
    async with asyncio.timeout(1):
        assert '"queued"' in await anext(frames)
        await stream.watch.task
        assert '"succeeded"' in await anext(frames)
        with pytest.raises(StopAsyncIteration):
            await anext(frames)
    assert events.subscribers == 0 and not events.watches


@pytest.mark.parametrize("spec_version", ["2.3", "2.4"])
async def test_response_start_failure_releases_job_stream(monkeypatch, spec_version):
    monkeypatch.setattr(job_events, "MAX_STREAMS", 1)
    status = AsyncMock(return_value=(JobStatus.QUEUED, None))
    events = job_events.JobEventStreams(status)
    scope = {
        "type": "http",
        "asgi": {"spec_version": spec_version},
        "app": SimpleNamespace(state=SimpleNamespace(job_event_streams=events)),
    }
    response = await stream_job_status("job", Request(scope))
    task = events.watches["job"].task

    async def receive():
        await asyncio.Event().wait()

    async def send(message):
        assert message["type"] == "http.response.start"
        raise OSError("Could not send headers")

    with pytest.raises(OSError if spec_version == "2.3" else ClientDisconnect):
        await response(scope, receive, send)
    assert events.subscribers == 0 and not events.watches
    with pytest.raises(asyncio.CancelledError):
        await task
    next_stream = await events.subscribe("job")
    await events.close(next_stream)


async def test_pass_updates_are_streamed_while_job_status_remains_running(monkeypatch):
    monkeypatch.setattr(job_events, "POLL_SECONDS", 0.01)
    status = AsyncMock(return_value=(JobStatus.RUNNING, {"first": "running"}))
    events = job_events.JobEventStreams(status)
    stream = await events.subscribe("job")
    frames = events.events(stream)
    async with asyncio.timeout(1):
        assert '"running"' in await anext(frames)
        status.return_value = (JobStatus.RUNNING, {"first": "succeeded", "second": "pending"})
        assert '"running"' in await anext(frames)
        await frames.aclose()
