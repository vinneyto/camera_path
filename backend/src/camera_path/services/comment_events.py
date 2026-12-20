"""Process-local, best-effort invalidations for REST-authoritative comment state."""

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, model_validator

Action = Literal["created", "updated", "deleted"]


class CommentEvent(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    entity: Literal["comment", "message"]
    action: Action
    project_id: str
    comment_id: str
    message_id: str | None = None

    @classmethod
    def comment(cls, action: Action, project_id: str, comment_id: str) -> Self:
        return cls(entity="comment", action=action, project_id=project_id, comment_id=comment_id)

    @classmethod
    def message(cls, action: Action, project_id: str, comment_id: str, message_id: str) -> Self:
        return cls(
            entity="message",
            action=action,
            project_id=project_id,
            comment_id=comment_id,
            message_id=message_id,
        )

    @model_validator(mode="after")
    def message_requires_id(self) -> Self:
        if (self.entity == "message") != (self.message_id is not None):
            raise ValueError("message_id is required only for message events")
        return self


class SubscriptionClosed(Exception):
    """The subscriber lost its stream and must recover via REST."""


class CommentSubscription:
    def __init__(self, queue_size: int) -> None:
        self._queue: asyncio.Queue[CommentEvent | None] = asyncio.Queue(queue_size)
        self._closed = False

    @property
    def closed(self) -> bool:
        return self._closed

    async def receive(self) -> CommentEvent:
        if self._closed:
            raise SubscriptionClosed
        event = await self._queue.get()
        if event is None:
            raise SubscriptionClosed
        return event

    def _close(self) -> None:
        if self._closed:
            return
        self._closed = True
        while not self._queue.empty():
            self._queue.get_nowait()
        self._queue.put_nowait(None)


class CommentEventHub:
    """One hub per app, called only on its event loop. No replay or sender exclusion."""

    def __init__(self, *, queue_size: int = 64) -> None:
        if queue_size <= 0:
            raise ValueError("queue_size must be positive")
        self._queue_size = queue_size
        self._projects: dict[str, set[CommentSubscription]] = {}

    @contextmanager
    def subscribe(self, project_id: str) -> Iterator[CommentSubscription]:
        """Subscribe once authorized, with one receive task per subscription."""
        subscriber = CommentSubscription(self._queue_size)
        self._projects.setdefault(project_id, set()).add(subscriber)
        try:
            yield subscriber
        finally:
            self._detach(project_id, subscriber)

    def publish_committed(self, *events: CommentEvent) -> None:
        """Notify local subscribers only after commit; never wait for network I/O."""
        for event in events:
            for subscriber in tuple(self._projects.get(event.project_id, ())):
                try:
                    subscriber._queue.put_nowait(event)
                except asyncio.QueueFull:
                    # No silent gaps in a live stream. Isolate the slow subscriber.
                    self._detach(event.project_id, subscriber)

    def _detach(self, project_id: str, subscriber: CommentSubscription) -> None:
        subscriber._close()
        subscribers = self._projects.get(project_id)
        if subscribers is not None:
            subscribers.discard(subscriber)
            if not subscribers:
                self._projects.pop(project_id)
