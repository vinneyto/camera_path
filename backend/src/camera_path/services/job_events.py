"""Bound public status streams and poll once per active job."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field

from fastapi import HTTPException

from camera_path.persistence.enums import JobStatus

logger = logging.getLogger(__name__)
ACTIVE_STATUSES = {JobStatus.QUEUED, JobStatus.RUNNING, JobStatus.STOPPING}
POLL_SECONDS = 1
MAX_STREAMS = 64
MAX_STREAMS_PER_JOB = 16


@dataclass
class JobWatch:
    status: JobStatus | None = None
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: int = 0
    task: asyncio.Task[None] | None = None
    stopped: bool = False

    def notify(self) -> None:
        self.changed.set()
        self.changed = asyncio.Event()


@dataclass
class JobStream:
    job_id: str
    watch: JobWatch
    closed: bool = False


class JobEventStreams:
    def __init__(self, status: Callable[[str], Awaitable[JobStatus | None]]) -> None:
        self.status = status
        self.watches: dict[str, JobWatch] = {}
        self.subscribers = 0

    async def subscribe(self, job_id: str) -> JobStream:
        watch = self.watches.get(job_id)
        if self.subscribers >= MAX_STREAMS or (
            watch is not None and watch.subscribers >= MAX_STREAMS_PER_JOB
        ):
            raise HTTPException(429, "Too many job status streams", headers={"Retry-After": "5"})
        if watch is None:
            watch = self.watches[job_id] = JobWatch()
            watch.task = asyncio.create_task(self._watch(job_id, watch))
        self.subscribers += 1
        watch.subscribers += 1
        stream = JobStream(job_id, watch)
        try:
            await watch.ready.wait()
            if watch.status is None:
                raise HTTPException(404, "Job not found")
            return stream
        except BaseException:
            await self.close(stream)
            raise

    async def _watch(self, job_id: str, watch: JobWatch) -> None:
        try:
            while True:
                status = await self.status(job_id)
                if status != watch.status:
                    watch.status = status
                    watch.notify()
                watch.ready.set()
                if status not in ACTIVE_STATUSES:
                    return
                await asyncio.sleep(POLL_SECONDS)
        except Exception:
            logger.exception("Could not read job status for public stream")
        finally:
            watch.ready.set()
            watch.stopped = True
            watch.notify()

    async def close(self, stream: JobStream) -> None:
        if stream.closed:
            return
        stream.closed = True
        watch = stream.watch
        watch.subscribers -= 1
        self.subscribers -= 1
        if not watch.subscribers:
            del self.watches[stream.job_id]
            if watch.task is not None and not watch.task.done():
                watch.task.cancel()

    async def events(self, stream: JobStream) -> AsyncIterator[str]:
        watch = stream.watch
        previous = None
        try:
            while watch.status is not None:
                status, changed = watch.status, watch.changed
                if status != previous:
                    yield f"event: job-status\ndata: {json.dumps({'status': status})}\n\n"
                    previous = status
                if changed.is_set():
                    continue
                if watch.stopped or status not in ACTIVE_STATUSES:
                    return
                try:
                    await asyncio.wait_for(changed.wait(), timeout=15)
                except TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            await self.close(stream)
