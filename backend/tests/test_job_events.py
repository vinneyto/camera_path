import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from camera_path.persistence.enums import JobStatus
from camera_path.services import job_events


async def test_job_watch_is_shared_and_stream_slots_are_released(monkeypatch):
    monkeypatch.setattr(job_events, "MAX_STREAMS", 2)
    status = AsyncMock(return_value=JobStatus.QUEUED)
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
    status = AsyncMock(side_effect=[JobStatus.QUEUED, JobStatus.SUCCEEDED])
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
