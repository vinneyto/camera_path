"""Comment outbox worker and compatibility for already-attempted v3 Runs."""

import asyncio
import hmac
import json
import logging
import re
import time
from contextlib import suppress
from uuid import UUID

import httpx
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.config import CommentEventSettings
from camera_path.persistence.comment_events import CommentEventRecord as Event
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord as Project
from camera_path.repositories import ProjectRepository
from camera_path.services.comment_pins import MAX_COMMENT_LENGTH, append_reply
from camera_path.services.revisions import advance_project_revision, lock_project_revision

# v1 relay and v2 identifier-only Runs events are never sent or polled by this worker.
VERSION = 3
BACKOFF_MS = (5_000, 15_000, 45_000, 120_000, 300_000, 900_000)
MAX_ATTEMPTS = len(BACKOFF_MS)
# Bound replay and polling even after downtime, inside stock's 24-hour ledger retention.
MAX_EVENT_AGE_MS = 60 * 60 * 1_000
SEND_TIMEOUT_SECONDS = 2.0
MAX_RECEIPT_BYTES = 2_048
MAX_STATUS_BYTES = 65_536
RUN_ID = re.compile(r"run_[0-9a-f]{32}")
POLL_SECONDS = 0.5
logger = logging.getLogger(__name__)

# Individual foreign keys revoke events on deletion; require the full active chain as well.
PIN_MATCH = (Pin.id == Event.pin_id) & (Pin.project_id == Event.project_id)
MESSAGE_MATCH = (
    (Message.id == Event.message_id)
    & (Message.pin_id == Event.pin_id)
    & Message.is_solution.is_(False)
    & Message.author_kind.is_(None)
)
ACTIVE = (
    select(1)
    .select_from(Pin)
    .join(Message, MESSAGE_MATCH)
    .where(PIN_MATCH, Pin.suspended_by_anchor_id.is_(None))
    .exists()
)


def at_marker_epoch(marker_epoch: int):
    return select(Pin.id).where(PIN_MATCH, Pin.marker_epoch == marker_epoch).exists()


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def canonical_id(value: str) -> bool:
    try:
        return value == str(UUID(value))
    except ValueError:
        return False


def run_key(row: Event) -> str:
    return "camera-path.comment.v3:" + row.event_id


async def read_json(response: httpx.Response, limit: int) -> dict | None:
    if (
        response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        != "application/json"
        or response.headers.get("content-encoding", "identity").lower() != "identity"
    ):
        return None
    body = bytearray()
    async for chunk in response.aiter_bytes():
        if len(body) + len(chunk) > limit:
            return None
        body.extend(chunk)
    try:
        value = json.loads(body)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


class LegacyCommentRuns:
    def __init__(self, repository: ProjectRepository, config: CommentEventSettings):
        self.sessions = repository.session_factory
        self.owner_username = config.editor_username
        assert config.hermes_origin is not None and config.hermes_api_key is not None
        self._hermes_origin = config.hermes_origin
        key = config.hermes_api_key.get_secret_value()
        self._headers = {"Authorization": f"Bearer {key}", "Accept-Encoding": "identity"}
        # Never replay an ambiguous POST (or read its result) against a different
        # configured origin/credential. Persist a tag, not the credential itself.
        self._destination = hmac.digest(
            key.encode("ascii"), f"camera-path.runs\0{self._hermes_origin}".encode("ascii"),
            "sha256",
        ).hex()

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            trust_env=False,
            follow_redirects=False,
            transport=httpx.AsyncHTTPTransport(retries=0, trust_env=False),
            timeout=SEND_TIMEOUT_SECONDS,
        )

    def _due(self, now: int):
        return (
            Event.publisher_username == self.owner_username,
            Event.version == VERSION,
            Event.created_at_ms > now - MAX_EVENT_AGE_MS,
            Event.next_attempt_ms <= now,
            ACTIVE,
        )

    def _sendable(self, now: int):
        return (
            *self._due(now),
            Event.delivered_at_ms.is_(None),
            Event.attempts > 0,
            Event.attempts < MAX_ATTEMPTS,
            Event.hermes_destination == self._destination,
            Event.hermes_input.is_not(None),
        )

    def _pollable(self, now: int):
        return (
            *self._due(now),
            Event.delivered_at_ms.is_not(None),
            Event.hermes_input.is_not(None),
            Event.hermes_run_id.is_not(None),
            Event.hermes_destination == self._destination,
            (Event.hermes_observation.is_(None)) | (Event.hermes_observation == "running"),
        )

    async def _claim(self) -> tuple[Event, int] | None:
        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Event.event_id, Event.attempts, Event.project_id, Pin.marker_epoch)
                    .join(Pin, PIN_MATCH)
                    .where(*self._sendable(now_ms()))
                    .order_by(Event.next_attempt_ms, Event.event_id)
                    .limit(1)
                )
            ).one_or_none()
        if candidate is None:
            return None
        event_id, attempts, project_id, marker_epoch = candidate
        # Never construct a new body for an event that never attempted Runs.
        async with self.sessions.begin() as session:
            if await lock_project_revision(session, project_id) is None:
                return None
            now = now_ms()
            row = await session.scalar(
                update(Event)
                .where(
                    Event.event_id == event_id,
                    Event.attempts == attempts,
                    *self._sendable(now),
                    at_marker_epoch(marker_epoch),
                )
                .values(
                    attempts=attempts + 1,
                    next_attempt_ms=now + BACKOFF_MS[attempts],
                    hermes_destination=self._destination,
                )
                .returning(Event)
            )
            return (row, marker_epoch) if row is not None else None

    async def dispatch_once(self, hermes: httpx.AsyncClient) -> bool:
        candidate = await self._claim()
        if candidate is None:
            return False
        row, marker_epoch = candidate
        if row.hermes_input is None or not all(
            canonical_id(value)
            for value in (
                row.event_id,
                row.project_id,
                row.pin_id,
                row.message_id,
            )
        ):
            return True
        async with self.sessions() as session:
            if (
                await session.scalar(
                    select(Event.event_id).where(
                        Event.event_id == row.event_id,
                        Event.attempts == row.attempts,
                        ACTIVE,
                        at_marker_epoch(marker_epoch),
                    )
                )
                is None
            ):
                return True
        try:
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                hermes.stream(
                    "POST", self._hermes_origin + "/v1/runs",
                    json={"input": row.hermes_input},
                    headers={**self._headers, "Idempotency-Key": run_key(row)},
                ) as response,
            ):
                receipt = (
                    await read_json(response, MAX_RECEIPT_BYTES) if response.status_code == 202
                    else None
                )
        except (httpx.HTTPError, TimeoutError):
            return True
        run_id = receipt.get("run_id") if receipt is not None else None
        if not isinstance(run_id, str) or not RUN_ID.fullmatch(run_id):
            return True
        # 202 (even a replay reporting 'completed') is admission only. GET separately.
        async with self.sessions.begin() as session:
            now = now_ms()
            await session.execute(
                update(Event)
                .where(
                    Event.event_id == row.event_id, Event.attempts == row.attempts,
                    Event.delivered_at_ms.is_(None),
                )
                .values(delivered_at_ms=now, hermes_run_id=run_id, next_attempt_ms=now)
            )
        return True

    async def poll_once(self, hermes: httpx.AsyncClient) -> bool:
        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Event, Pin.marker_epoch)
                    .join(Pin, PIN_MATCH)
                    .where(*self._pollable(now_ms()))
                    .order_by(Event.next_attempt_ms, Event.event_id)
                    .limit(1)
                )
            ).one_or_none()
        if candidate is None:
            return False
        row, marker_epoch = candidate
        # A stock POST with no session selector uses its run_id as its session_id.
        status, reply = await self._observe(hermes, row.hermes_run_id or "")
        await self._record_observation(row, marker_epoch, status, reply)
        return True

    async def _observe(self, hermes: httpx.AsyncClient, run_id: str) -> tuple[str, str | None]:
        if not RUN_ID.fullmatch(run_id):
            return "settled", None
        try:
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                hermes.stream(
                    "GET", self._hermes_origin + "/v1/runs/" + run_id, headers=self._headers,
                ) as response,
            ):
                if response.status_code >= 500 or response.status_code in (408, 429):
                    return "pending", None
                if response.status_code != 200:
                    return "settled", None
                result = await read_json(response, MAX_STATUS_BYTES)
        except (httpx.HTTPError, TimeoutError):
            return "pending", None
        if result is None or result.get("run_id") != run_id or result.get("session_id") != run_id:
            return "settled", None
        status = result.get("status")
        if status in ("queued", "waiting_for_approval", "stopping", "unknown"):
            return "pending", None
        if status == "running":
            return "running", None
        if status != "completed" or result.get("completed", True) is not True or any(
            result.get(flag) for flag in ("partial", "interrupted", "error")
        ):
            return "settled", None
        output = result.get("output")
        text = output.strip() if isinstance(output, str) else ""
        if not (0 < len(text) <= MAX_COMMENT_LENGTH) or "\0" in text:
            return "completed", None
        try:
            text.encode("utf-8")
        except UnicodeEncodeError:
            return "completed", None
        return "completed", text

    async def _record_observation(
        self,
        row: Event,
        marker_epoch: int,
        status: str,
        reply: str | None,
    ) -> None:
        async with self.sessions.begin() as session:
            if await lock_project_revision(session, row.project_id) is None:
                return
            now = now_ms()
            # A stale marker epoch, deleted origin or a different binding cannot write.
            observed = row.hermes_observation
            if status == "running":
                observed = "running"
            elif status != "pending":
                observed = "settled"
            claimed = await session.scalar(
                update(Event)
                .where(
                    Event.event_id == row.event_id,
                    Event.project_id == row.project_id,
                    Event.pin_id == row.pin_id,
                    Event.message_id == row.message_id,
                    Event.hermes_run_id == row.hermes_run_id,
                    Event.next_attempt_ms == row.next_attempt_ms,
                    *self._pollable(now),
                    at_marker_epoch(marker_epoch),
                )
                .values(hermes_observation=observed, next_attempt_ms=now + int(POLL_SECONDS * 1000))
                .returning(Event.event_id)
            )
            if claimed is None or status not in ("running", "completed"):
                return
            if row.hermes_observation == "running" and reply is None:
                return
            pin, revision = (
                await session.execute(
                    select(Pin, Project.revision)
                    .join(Event, PIN_MATCH)
                    .join(Project, Project.id == Pin.project_id)
                    .where(Event.event_id == row.event_id)
                )
            ).one()
            start = (
                row.hermes_observation is None and pin.status == CommentThreadStatus.NOT_IN_PROGRESS
            )
            if reply is not None:
                # The event ID is reserved as the reply ID. Recovery can never append twice.
                saved_id = await session.scalar(
                    select(Message.id).where(Message.id == row.event_id)
                )
                if saved_id is not None:
                    return
                append_reply(
                    session, pin.id, reply, author_kind="local_agent", message_id=row.event_id,
                )
            if start:
                pin.status = CommentThreadStatus.IN_PROGRESS
            if start or reply is not None:
                await advance_project_revision(session, row.project_id, revision)


class CommentEvents:
    def __init__(self, repository: ProjectRepository, config: CommentEventSettings):
        from camera_path.services.comment_gateway import CommentGateway

        self.gateway = CommentGateway(repository, config) if config.gateway_socket else None
        self.legacy = LegacyCommentRuns(repository, config) if config.hermes_origin else None
        self._wakeup = asyncio.Event()

    async def enqueue(
        self, session: AsyncSession, *, editor: str, project_id: str, pin_id: str,
        message: Message, revision: int, has_annotation: bool,
    ) -> bool:
        return self.gateway is not None and await self.gateway.enqueue(
            session, editor=editor, project_id=project_id, pin_id=pin_id, message=message,
            revision=revision, has_annotation=has_annotation,
        )

    def signal_commit(self) -> None:
        self._wakeup.set()

    async def run(self) -> None:
        async with asyncio.TaskGroup() as group:
            if self.gateway is not None:
                group.create_task(self._run_worker(self.gateway, self._wakeup))
            if self.legacy is not None:
                group.create_task(self._run_worker(self.legacy, asyncio.Event()))

    @staticmethod
    async def _run_worker(worker, wakeup: asyncio.Event) -> None:
        async with worker.client() as client:
            while True:
                wakeup.clear()
                try:
                    polled = await worker.poll_once(client)
                    sent = await worker.dispatch_once(client)
                    if polled or sent:
                        continue
                except SQLAlchemyError:
                    logger.warning("Comment event outbox unavailable")
                with suppress(TimeoutError):
                    await asyncio.wait_for(wakeup.wait(), POLL_SECONDS)
