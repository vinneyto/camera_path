"""Admit committed editor comments to the private Hermes Runs API."""

import asyncio
import hmac
import json
import logging
import re
import time
from contextlib import suppress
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

# Version 1 rows belong to the retired relay; never dispatch or read them as Runs events.
VERSION = 2
TASK_INSTRUCTION = "Use the Camera Path comment task handler for this committed comment.\n"
BACKOFF_MS = (5_000, 15_000, 45_000, 120_000, 300_000, 900_000)
MAX_ATTEMPTS = len(BACKOFF_MS)
# Bound retries even after downtime, well inside the pinned stock Runs 24-hour retention.
MAX_EVENT_AGE_MS = 60 * 60 * 1_000
SEND_TIMEOUT_SECONDS = 2.0
MAX_RECEIPT_BYTES = 2_048
RUN_ID = re.compile(r"run_[0-9a-f]{32}")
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


def run_request(row: Event) -> dict[str, str]:
    ids = {
        "event_id": row.event_id,
        "project_id": row.project_id,
        "pin_id": row.pin_id,
        "message_id": row.message_id,
    }
    return {
        "input": TASK_INSTRUCTION + json.dumps(ids, separators=(",", ":")),
        "session_id": "camera-path-comment-" + row.event_id,
    }


async def accepted_run_id(response: httpx.Response) -> str | None:
    if (
        response.status_code != 202
        or response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        != "application/json"
        or response.headers.get("content-encoding", "identity").lower() != "identity"
    ):
        return None
    body = bytearray()
    async for chunk in response.aiter_raw():
        if len(body) + len(chunk) > MAX_RECEIPT_BYTES:
            return None
        body.extend(chunk)
    try:
        receipt = json.loads(body)
    except (ValueError, RecursionError):
        return None
    run_id = receipt.get("run_id") if isinstance(receipt, dict) else None
    return run_id if isinstance(run_id, str) and RUN_ID.fullmatch(run_id) else None


# Individual foreign keys revoke rows on any delete. Also require the references to form
# one active project/pin/message chain, rather than trusting unrelated existing IDs.
PIN_MATCH = (Pin.id == Event.pin_id) & (Pin.project_id == Event.project_id)
MESSAGE_MATCH = (
    (Message.id == Event.message_id)
    & (Message.pin_id == Event.pin_id)
    & Message.is_solution.is_(False)
    & Message.author_kind.is_(None)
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
        self.owner_username = config.editor_username
        self._hermes_origin = config.hermes_origin
        self._hermes_key = config.hermes_api_key.get_secret_value()
        self._read_key = config.read_secret.get_secret_value().encode("ascii")
        self._commit_wakeup = asyncio.Event()
        # Stock idempotency is scoped to the authenticated destination. Never risk a second
        # run after an ambiguous send by retrying with a different origin or credential.
        destination = f"camera-path.runs\0{self._hermes_origin}\0{self._hermes_key}".encode("ascii")
        self._destination = hmac.digest(self._read_key, destination, "sha256").hex()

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
    ) -> bool:
        if editor != self.owner_username or message.is_solution or message.author_kind is not None:
            return False
        # A legacy imported anchor can have a non-UUID ID when collapsed to a pin.
        if not all(canonical_id(value) for value in (project_id, pin_id, message.id)):
            return False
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
        return True

    def signal_commit(self) -> None:
        self._commit_wakeup.set()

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
                        Event.publisher_username == self.owner_username,
                        Event.version == VERSION,
                        Event.attempts > 0,
                    )
                )
            ).one_or_none()
        return (row[0], row[1], row[2]) if row is not None else None

    def work_origin(self, event_id: str):
        """Authorize only the publisher and delivery namespace that reserved this attempt."""
        return (
            Event.event_id == event_id,
            Event.version == VERSION,
            Event.publisher_username == self.owner_username,
            Event.hermes_destination == self._destination,
            Event.attempts > 0,
            Event.created_at_ms > now_ms() - MAX_EVENT_AGE_MS,
        )

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            trust_env=False,
            follow_redirects=False,
            transport=httpx.AsyncHTTPTransport(retries=0, trust_env=False),
            timeout=SEND_TIMEOUT_SECONDS,
        )

    async def _claim(self) -> Event | None:
        def due(now: int):
            return (
                Event.publisher_username == self.owner_username,
                Event.version == VERSION,
                Event.delivered_at_ms.is_(None),
                Event.created_at_ms > now - MAX_EVENT_AGE_MS,
                Event.next_attempt_ms <= now,
                Event.attempts < MAX_ATTEMPTS,
                (Event.hermes_destination == self._destination)
                | (Event.hermes_destination.is_(None) & (Event.attempts == 0)),
            )

        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Event.event_id, Event.attempts)
                    .join(Pin, PIN_MATCH)
                    .join(Message, MESSAGE_MATCH)
                    .where(*due(now_ms()))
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
            now = now_ms()
            return await session.scalar(
                update(Event)
                .where(Event.event_id == event_id, Event.attempts == attempts, *due(now), active)
                .values(
                    attempts=attempts + 1,
                    next_attempt_ms=now + BACKOFF_MS[attempts],
                    hermes_destination=self._destination,
                )
                .returning(Event)
            )

    async def dispatch_once(self, hermes: httpx.AsyncClient) -> bool:
        row = await self._claim()
        if row is None:
            return False
        if not all(canonical_id(value) for value in (
            row.event_id, row.project_id, row.pin_id, row.message_id,
        )):
            return True
        try:
            # Deadline covers the whole attempt, even when headers or the receipt trickle.
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                hermes.stream(
                    "POST",
                    self._hermes_origin + "/v1/runs",
                    follow_redirects=False,
                    json=run_request(row),
                    headers={
                        "Authorization": f"Bearer {self._hermes_key}",
                        "Idempotency-Key": "camera-path.comment.v1:" + row.event_id,
                        "Accept-Encoding": "identity",
                    },
                ) as response,
            ):
                run_id = await accepted_run_id(response)
                if run_id is None:
                    return True
        except (httpx.HTTPError, TimeoutError):
            return True
        # This is admission, not completion or a Camera Path workflow transition.
        async with self.sessions.begin() as session:
            await session.execute(
                update(Event)
                .where(
                    Event.event_id == row.event_id,
                    Event.attempts == row.attempts,
                    Event.delivered_at_ms.is_(None),
                )
                .values(delivered_at_ms=now_ms(), hermes_run_id=run_id)
            )
        return True

    async def run(self) -> None:
        async with self.client() as hermes:
            while True:
                # Clear before querying so a commit racing the scan cannot lose its wakeup.
                self._commit_wakeup.clear()
                try:
                    if await self.dispatch_once(hermes):
                        continue
                except SQLAlchemyError:
                    # No exception representation or parameters at this privacy boundary.
                    logger.warning("Comment event outbox unavailable")
                # Revisit persisted rows for backoff and restart recovery even without commits.
                with suppress(TimeoutError):
                    await asyncio.wait_for(self._commit_wakeup.wait(), POLL_SECONDS)
