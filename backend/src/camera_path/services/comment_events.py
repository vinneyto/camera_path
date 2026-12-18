"""Durable, ID-only delivery to a single opted-in relay over a Unix socket."""

import asyncio
import hmac
import json
import logging
import time
from typing import Literal, TypedDict
from uuid import UUID, uuid4

import httpx
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.config import CommentEventSettings
from camera_path.persistence.comment_annotations import CommentAnnotationRecord as Annotation
from camera_path.persistence.comment_events import CommentEventRecord as Event
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.repositories import ProjectRepository

VERSION = 1
BACKOFF_MS = (5_000, 15_000, 45_000, 120_000, 300_000, 900_000)
MAX_ATTEMPTS = len(BACKOFF_MS)
SEND_TIMEOUT_SECONDS = 2.0
POLL_SECONDS = 0.5
logger = logging.getLogger(__name__)


class WireEvent(TypedDict):
    type: Literal["comment.message.created"]
    version: int
    event_id: str
    project_id: str
    pin_id: str
    message_id: str
    project_revision: int
    has_annotation: bool


def wire_event(row: Event) -> WireEvent:
    return {
        "type": "comment.message.created",
        "version": row.version,
        "event_id": row.event_id,
        "project_id": row.project_id,
        "pin_id": row.pin_id,
        "message_id": row.message_id,
        "project_revision": row.project_revision,
        "has_annotation": row.has_annotation,
    }


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def canonical_id(value: str) -> bool:
    try:
        return value == str(UUID(value))
    except ValueError:
        return False


# Individual foreign keys revoke rows on any delete. Also require the references to form
# one active project/pin/message chain, rather than trusting unrelated existing IDs.
PIN_MATCH = (Pin.id == Event.pin_id) & (Pin.project_id == Event.project_id)
MESSAGE_MATCH = (
    (Message.id == Event.message_id)
    & (Message.pin_id == Event.pin_id)
    & Message.is_solution.is_(False)
)
ANNOTATION_MATCH = (
    (Annotation.project_id == Event.project_id)
    & (Annotation.pin_id == Event.pin_id)
    & (Annotation.message_id == Event.message_id)
)
ReadableEvent = tuple[Event, Message, Annotation | None]


class CommentEvents:
    def __init__(self, repository: ProjectRepository, config: CommentEventSettings):
        self.sessions = repository.session_factory
        self.project_id = str(config.project_id)
        self.owner_username = config.editor_username
        self.socket_path = str(config.receiver_socket)
        self._signing_key = config.signing_secret.get_secret_value().encode("ascii")
        self._read_key = config.read_secret.get_secret_value().encode("ascii")

    async def enqueue(
        self,
        session: AsyncSession,
        *,
        editor: str,
        project_id: str,
        pin_id: str,
        message: Message,
        revision: int,
        has_annotation: bool,
    ) -> None:
        if project_id != self.project_id or editor != self.owner_username:
            return
        # A legacy imported anchor can have a non-UUID ID when collapsed to a pin.
        if not canonical_id(pin_id):
            return
        assert message.created_at is not None
        # First flush the new message, pin and annotation so the outbox FKs can resolve.
        await session.flush()
        session.add(
            Event(
                event_id=str(uuid4()),
                project_id=project_id,
                pin_id=pin_id,
                message_id=message.id,
                version=VERSION,
                project_revision=revision,
                has_annotation=has_annotation,
                created_at_ms=message.created_at,
                attempts=0,
                next_attempt_ms=message.created_at,
                delivered_at_ms=None,
                publisher_username=editor,
            )
        )

    def authorizes(self, credentials: list[str]) -> bool:
        if len(credentials) != 1:
            return False
        scheme, _, secret = credentials[0].partition(" ")
        return scheme.lower() == "bearer" and hmac.compare_digest(
            self._read_key, secret.encode("utf-8")
        )

    async def resolve(self, event_id: str) -> ReadableEvent | None:
        if not canonical_id(event_id):
            return None
        async with self.sessions() as session:
            row = (
                await session.execute(
                    select(Event, Message, Annotation)
                    .join(Pin, PIN_MATCH)
                    .join(Message, MESSAGE_MATCH)
                    .outerjoin(Annotation, ANNOTATION_MATCH & Event.has_annotation.is_(True))
                    .where(
                        Event.event_id == event_id,
                        Event.project_id == self.project_id,
                        Event.version == VERSION,
                        Event.attempts > 0,
                    )
                )
            ).one_or_none()
        return (row[0], row[1], row[2]) if row is not None else None

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url="http://camera-path-relay",
            trust_env=False,
            follow_redirects=False,
            transport=httpx.AsyncHTTPTransport(uds=self.socket_path, retries=0, trust_env=False),
            timeout=SEND_TIMEOUT_SECONDS,
        )

    async def _claim(self) -> Event | None:
        due = (
            Event.project_id == self.project_id,
            Event.version == VERSION,
            Event.delivered_at_ms.is_(None),
            Event.next_attempt_ms <= now_ms(),
            Event.attempts < MAX_ATTEMPTS,
        )
        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Event.event_id, Event.attempts)
                    .join(Pin, PIN_MATCH)
                    .join(Message, MESSAGE_MATCH)
                    .where(*due)
                    .order_by(Event.next_attempt_ms, Event.event_id)
                    .limit(1)
                )
            ).one_or_none()
        if candidate is None:
            return None
        event_id, attempts = candidate
        # Reserve one attempt and its next eligible time before network I/O, even if the
        # process dies mid-send. The backoff always exceeds the network deadline.
        active = select(1).select_from(Pin).join(Message, MESSAGE_MATCH).where(PIN_MATCH).exists()
        async with self.sessions.begin() as session:
            return await session.scalar(
                update(Event)
                .where(Event.event_id == event_id, Event.attempts == attempts, *due, active)
                .values(attempts=attempts + 1, next_attempt_ms=now_ms() + BACKOFF_MS[attempts])
                .returning(Event)
            )

    async def dispatch_once(self, relay: httpx.AsyncClient) -> bool:
        row = await self._claim()
        if row is None:
            return False
        body = json.dumps(wire_event(row), separators=(",", ":")).encode("ascii")
        timestamp = now_ms() // 1000
        prefix = f"{timestamp}.{row.created_at_ms}.".encode("ascii")
        signature = hmac.digest(self._signing_key, prefix + body, "sha256").hex()
        try:
            # Deadline covers the whole attempt, even if the peer slowly trickles headers.
            # No redirects or response-body buffering, even on an unexpected status.
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                relay.stream(
                    "POST",
                    "/camera-path/events",
                    content=body,
                    headers={
                        "Content-Type": "application/json",
                        "X-Camera-Path-Timestamp": str(timestamp),
                        "X-Camera-Path-Event-Created-Ms": str(row.created_at_ms),
                        "X-Camera-Path-Signature": f"v1={signature}",
                    },
                ) as response,
            ):
                if response.status_code != 204:
                    return True
        except (httpx.HTTPError, TimeoutError):
            return True
        async with self.sessions.begin() as session:
            await session.execute(
                update(Event)
                .where(
                    Event.event_id == row.event_id,
                    Event.attempts == row.attempts,
                    Event.delivered_at_ms.is_(None),
                )
                .values(delivered_at_ms=now_ms())
            )
        return True

    async def run(self) -> None:
        async with self.client() as relay:
            while True:
                try:
                    if await self.dispatch_once(relay):
                        continue
                except SQLAlchemyError:
                    # No exception representation or parameters at this privacy boundary.
                    logger.warning("Comment event outbox unavailable")
                await asyncio.sleep(POLL_SECONDS)
