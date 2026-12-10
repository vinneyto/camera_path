"""Bound public update streams and share one database watcher per resource."""

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Generic, TypeVar

from fastapi import HTTPException

from camera_path.persistence.enums import JobStatus

logger = logging.getLogger(__name__)
ACTIVE_STATUSES = {JobStatus.QUEUED, JobStatus.RUNNING, JobStatus.STOPPING}
POLL_SECONDS = 1
MAX_STREAMS = 64
MAX_STREAMS_PER_RESOURCE = 16

Snapshot = TypeVar("Snapshot")


@dataclass
class ResourceWatch(Generic[Snapshot]):
    snapshot: Snapshot | None = None
    ready: asyncio.Event = field(default_factory=asyncio.Event)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    subscribers: int = 0
    task: asyncio.Task[None] | None = None
    stopped: bool = False

    def notify(self) -> None:
        self.changed.set()
        self.changed = asyncio.Event()


@dataclass
class ResourceStream(Generic[Snapshot]):
    resource_id: str
    watch: ResourceWatch[Snapshot]
    closed: bool = False


class ResourceEventStreams(Generic[Snapshot]):
    def __init__(
        self,
        read: Callable[[str], Awaitable[Snapshot | None]],
        event: str,
        payload: Callable[[Snapshot], dict],
        active: Callable[[Snapshot], bool],
    ) -> None:
        self.read = read
        self.event = event
        self.payload = payload
        self.active = active
        self.watches: dict[str, ResourceWatch[Snapshot]] = {}
        self.subscribers = 0

    async def subscribe(self, resource_id: str) -> ResourceStream[Snapshot]:
        watch = self.watches.get(resource_id)
        if self.subscribers >= MAX_STREAMS or (
            watch is not None and watch.subscribers >= MAX_STREAMS_PER_RESOURCE
        ):
            raise HTTPException(429, "Too many update streams", headers={"Retry-After": "5"})
        if watch is None:
            watch = self.watches[resource_id] = ResourceWatch[Snapshot]()
            watch.task = asyncio.create_task(self._watch(resource_id, watch))
        self.subscribers += 1
        watch.subscribers += 1
        stream = ResourceStream[Snapshot](resource_id, watch)
        try:
            await watch.ready.wait()
            if watch.snapshot is None:
                raise HTTPException(404, "Resource not found")
            return stream
        except BaseException:
            await self.close(stream)
            raise

    async def _watch(self, resource_id: str, watch: ResourceWatch[Snapshot]) -> None:
        try:
            while True:
                snapshot = await self.read(resource_id)
                if snapshot != watch.snapshot:
                    watch.snapshot = snapshot
                    watch.notify()
                watch.ready.set()
                if snapshot is None or not self.active(snapshot):
                    return
                await asyncio.sleep(POLL_SECONDS)
        except Exception:
            logger.exception("Could not read resource state for public stream")
        finally:
            watch.ready.set()
            watch.stopped = True
            watch.notify()

    async def close(self, stream: ResourceStream[Snapshot]) -> None:
        if stream.closed:
            return
        stream.closed = True
        watch = stream.watch
        watch.subscribers -= 1
        self.subscribers -= 1
        if not watch.subscribers:
            del self.watches[stream.resource_id]
            if watch.task is not None and not watch.task.done():
                watch.task.cancel()

    async def events(self, stream: ResourceStream[Snapshot]) -> AsyncIterator[str]:
        watch = stream.watch
        previous = None
        try:
            while watch.snapshot is not None:
                snapshot, changed = watch.snapshot, watch.changed
                if snapshot != previous:
                    yield f"event: {self.event}\ndata: {json.dumps(self.payload(snapshot))}\n\n"
                    previous = snapshot
                if changed.is_set():
                    continue
                if watch.stopped or not self.active(snapshot):
                    return
                try:
                    await asyncio.wait_for(changed.wait(), timeout=15)
                except TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            await self.close(stream)


JobSnapshot = tuple[JobStatus, dict | None]


class JobEventStreams(ResourceEventStreams[JobSnapshot]):
    def __init__(self, read: Callable[[str], Awaitable[JobSnapshot | None]]) -> None:
        super().__init__(
            read,
            "job-status",
            lambda state: {"status": state[0]},
            lambda state: state[0] in ACTIVE_STATUSES,
        )
