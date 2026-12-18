"""Admit committed editor comments and settle scoped private Hermes Runs."""

import asyncio
import hmac
import json
import logging
import re
import time
from contextlib import suppress
from typing import TYPE_CHECKING, Literal, TypedDict
from uuid import UUID, uuid4

import httpx
from pydantic import ValidationError
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.config import CommentEventSettings
from camera_path.persistence.comment_annotations import CommentAnnotationRecord as Annotation
from camera_path.persistence.comment_events import CommentEventRecord as Event
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.repositories import ProjectRepository

if TYPE_CHECKING:
    from camera_path.services.comment_event_work import CommentEventWork

# Version 1 rows belong to the retired relay; never dispatch or read them as Runs events.
VERSION = 2
PRIVATE_VERSION = 3
TASK_KIND = "camera-path.comment.v1"
TASK_INSTRUCTION = "Use the Camera Path comment task handler for this committed comment."
BACKOFF_MS = (5_000, 15_000, 45_000, 120_000, 300_000, 900_000)
MAX_ATTEMPTS = len(BACKOFF_MS)
# Bound retries even after downtime, well inside the pinned stock Runs 24-hour retention.
MAX_EVENT_AGE_MS = 60 * 60 * 1_000
SEND_TIMEOUT_SECONDS = 2.0
MAX_RECEIPT_BYTES = 2_048
MAX_STATUS_BYTES = 65_536
MAX_PROPOSAL_BYTES = 32_768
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


def task_ids(row: Event) -> dict[str, str]:
    return {
        "event_id": row.event_id,
        "project_id": row.project_id,
        "pin_id": row.pin_id,
        "message_id": row.message_id,
    }


def run_request(row: Event) -> dict:
    ids = task_ids(row)
    if row.version == PRIVATE_VERSION:
        return {"task": ids, "input": TASK_INSTRUCTION}
    return {
        "input": TASK_INSTRUCTION + "\n" + json.dumps(ids, separators=(",", ":")),
        "session_id": "camera-path-comment-" + row.event_id,
    }


def _unique_pairs(pairs: list[tuple[str, object]]) -> dict:
    result: dict = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON key")
        result[key] = value
    return result


def _reject_constant(_: str) -> None:
    raise ValueError("Non-JSON constant")


def strict_object(body: str) -> dict | None:
    value = json.loads(body, object_pairs_hook=_unique_pairs, parse_constant=_reject_constant)
    return value if isinstance(value, dict) else None


async def response_object(response: httpx.Response, limit: int, *, strict: bool) -> dict | None:
    if (
        response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        != "application/json"
        or response.headers.get("content-encoding", "identity").lower() != "identity"
    ):
        return None
    body = bytearray()
    async for chunk in response.aiter_raw():
        if len(body) + len(chunk) > limit:
            return None
        body.extend(chunk)
    try:
        value = strict_object(body.decode("utf-8")) if strict else json.loads(body)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


async def accepted_run_id(response: httpx.Response, *, strict: bool = False) -> str | None:
    if response.status_code != 202:
        return None
    receipt = await response_object(response, MAX_RECEIPT_BYTES, strict=strict)
    run_id = receipt.get("run_id") if receipt is not None else None
    return run_id if isinstance(run_id, str) and RUN_ID.fullmatch(run_id) else None


def _retryable_http_status(status: int) -> bool:
    return status in (408, 425, 429) or 500 <= status < 600


# Individual foreign keys revoke rows on any delete. Also require the references to form
# one active project/pin/message chain, rather than trusting unrelated existing IDs.
PIN_MATCH = (Pin.id == Event.pin_id) & (Pin.project_id == Event.project_id)
MESSAGE_MATCH = (
    (Message.id == Event.message_id)
    & (Message.pin_id == Event.pin_id)
    & Message.is_solution.is_(False)
    & Message.author_kind.is_(None)
)
ACTIVE_CHAIN = select(1).select_from(Pin).join(Message, MESSAGE_MATCH).where(PIN_MATCH).exists()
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
        self._reply_route = config.private_replies
        self._version = PRIVATE_VERSION if self._reply_route is not None else VERSION
        self._commit_wakeup = asyncio.Event()
        # Stock idempotency is scoped to the authenticated destination. Never risk a second
        # run after an ambiguous send by retrying with a different origin or credential.
        destination = f"camera-path.runs\0{self._hermes_origin}\0{self._hermes_key}".encode("ascii")
        if self._reply_route is not None:
            assert config.work_secret is not None
            destination = json.dumps([
                TASK_KIND, self._hermes_origin, self._hermes_key,
                config.work_secret.get_secret_value(), self._reply_route.provider,
                self._reply_route.model,
            ]).encode("ascii")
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
                version=self._version,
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
                        Event.version == self._version,
                        Event.attempts > 0,
                    )
                )
            ).one_or_none()
        return (row[0], row[1], row[2]) if row is not None else None

    def work_origin(self, event_id: str, *, fresh: bool = True):
        """Authorize only the publisher and delivery namespace that reserved this attempt."""
        scoped = (
            Event.event_id == event_id,
            Event.version == self._version,
            Event.publisher_username == self.owner_username,
            Event.hermes_destination == self._destination,
            Event.attempts > 0,
            Event.hermes_settlement.is_(None) | (Event.hermes_settlement == "settled"),
        )
        return (*scoped, Event.created_at_ms > now_ms() - MAX_EVENT_AGE_MS) if fresh else scoped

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
                Event.version == self._version,
                Event.delivered_at_ms.is_(None),
                Event.hermes_settlement.is_(None),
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
        async with self.sessions.begin() as session:
            now = now_ms()
            return await session.scalar(
                update(Event)
                .where(
                    Event.event_id == event_id, Event.attempts == attempts, *due(now), ACTIVE_CHAIN
                )
                .values(
                    attempts=attempts + 1,
                    next_attempt_ms=now + BACKOFF_MS[attempts],
                    hermes_destination=self._destination,
                )
                .returning(Event)
            )

    def _post_run(self, hermes: httpx.AsyncClient, row: Event):
        return hermes.stream(
            "POST",
            self._hermes_origin + "/v1/runs",
            follow_redirects=False,
            json=run_request(row),
            headers={
                "Authorization": f"Bearer {self._hermes_key}",
                "Idempotency-Key": TASK_KIND + ":" + row.event_id,
                "Accept-Encoding": "identity",
            },
        )

    async def dispatch_once(self, hermes: httpx.AsyncClient) -> bool:
        row = await self._claim()
        if row is None:
            return False
        if not all(map(canonical_id, task_ids(row).values())):
            return True
        private = row.version == PRIVATE_VERSION
        failure = None
        try:
            # Deadline covers the whole attempt, even when headers or the receipt trickle.
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                self._post_run(hermes, row) as response,
            ):
                run_id = await accepted_run_id(response, strict=private)
                if run_id is None:
                    if not private or _retryable_http_status(response.status_code):
                        return True
                    failure = "invalid_admission" if response.status_code == 202 else "rejected"
        except (httpx.HTTPError, TimeoutError):
            return True
        # This is admission, not completion or a Camera Path workflow transition.
        now = now_ms()
        if failure is not None:
            values = {"hermes_settlement": failure}
        else:
            values = {"delivered_at_ms": now, "hermes_run_id": run_id}
            if private:
                values["next_attempt_ms"] = now
        async with self.sessions.begin() as session:
            await session.execute(
                update(Event)
                .where(
                    Event.event_id == row.event_id,
                    Event.attempts == row.attempts,
                    Event.delivered_at_ms.is_(None),
                    Event.hermes_settlement.is_(None),
                )
                .values(**values)
            )
        return True

    async def _claim_settlement(self) -> Event | None:
        due = (
            Event.publisher_username == self.owner_username,
            Event.version == PRIVATE_VERSION,
            Event.hermes_destination == self._destination,
            Event.delivered_at_ms.is_not(None),
            Event.hermes_settlement.is_(None),
        )
        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Event.event_id, Event.next_attempt_ms, Event.delivered_at_ms)
                    .where(*due, Event.next_attempt_ms <= now_ms(), ACTIVE_CHAIN)
                    .order_by(Event.next_attempt_ms, Event.event_id)
                    .limit(1)
                )
            ).one_or_none()
        if candidate is None:
            return None
        event_id, next_attempt, admitted_at = candidate
        now = now_ms()
        elapsed = now - admitted_at
        # Reserve before I/O, even across a crash. Back off as the run ages, always
        # longer than the HTTP deadline; never need a second queue or retry counter.
        delay = 5_000 if elapsed < 30_000 else 15_000 if elapsed < 300_000 else 60_000
        async with self.sessions.begin() as session:
            return await session.scalar(
                update(Event)
                .where(Event.event_id == event_id, Event.next_attempt_ms == next_attempt,
                       *due, ACTIVE_CHAIN)
                .values(next_attempt_ms=now + delay)
                .returning(Event)
            )

    async def _reserve_confirmation(self, row: Event, run_id: str) -> Event | None:
        # Share the original admission's attempt budget; polling itself costs no attempts.
        if row.work_started_at_ms is not None or not 0 < row.attempts < MAX_ATTEMPTS:
            return None
        async with self.sessions.begin() as session:
            now = now_ms()
            return await session.scalar(
                update(Event)
                .where(
                    *self.work_origin(row.event_id, fresh=False),
                    Event.created_at_ms > now - MAX_EVENT_AGE_MS,
                    Event.attempts == row.attempts,
                    Event.next_attempt_ms == row.next_attempt_ms,
                    Event.next_attempt_ms > now,
                    Event.hermes_run_id == run_id,
                    Event.delivered_at_ms == row.delivered_at_ms,
                    Event.hermes_settlement.is_(None),
                    Event.work_started_at_ms.is_(None),
                    Event.work_reply_kind.is_(None),
                    ACTIVE_CHAIN,
                )
                .values(
                    attempts=row.attempts + 1,
                    next_attempt_ms=max(row.next_attempt_ms, now + BACKOFF_MS[row.attempts]),
                )
                .returning(Event)
            )

    async def _confirm_run(self, hermes: httpx.AsyncClient, row: Event, run_id: str) -> str | None:
        if row.created_at_ms <= now_ms() - MAX_EVENT_AGE_MS:
            return "expired"
        try:
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                self._post_run(hermes, row) as response,
            ):
                if _retryable_http_status(response.status_code):
                    return None
                if response.status_code != 202:
                    return "confirmation_rejected"
                receipt = await response_object(response, MAX_RECEIPT_BYTES, strict=True)
                if (receipt is None or receipt.get("run_id") != run_id
                        or receipt.get("replayed") is not True):
                    return "invalid_confirmation"
        except (httpx.HTTPError, TimeoutError):
            pass
        # A confirmation is not a new admission or a work receipt. Poll the same run
        # again, even after an uncertain send or after spending the last attempt.
        return None

    async def _poll_run(
        self, hermes: httpx.AsyncClient, row: Event, run_id: str
    ) -> tuple[str | None, dict | None]:
        """Return a rejection, a parked marker, a ready proposal, or a poll retry."""
        route = self._reply_route
        assert route is not None
        ids = task_ids(row)
        try:
            async with (
                asyncio.timeout(SEND_TIMEOUT_SECONDS),
                hermes.stream(
                    "GET", self._hermes_origin + "/v1/runs/" + run_id,
                    follow_redirects=False,
                    headers={"Authorization": f"Bearer {self._hermes_key}",
                             "Accept-Encoding": "identity"},
                ) as response,
            ):
                status = response.status_code
                if _retryable_http_status(status):
                    return None, None
                if status != 200:
                    return "run_unavailable" if status in (404, 410) else "status_rejected", None
                state = await response_object(response, MAX_STATUS_BYTES, strict=True)
        except (httpx.HTTPError, TimeoutError):
            return None, None
        if state is None:
            return "invalid_status", None
        if (
            state.get("run_id") != run_id or "session_id" not in state
            or state["session_id"] is not None or state.get("task") != {"kind": TASK_KIND, **ids}
        ):
            return "identity_mismatch", None
        status = state.get("status")
        if status == "queued" and state.get("pre_inference_pending") is True:
            return "parked", None
        if status in ("queued", "running"):
            return None, None
        if status in ("failed", "cancelled", "interrupted"):
            return f"run_{status}", None
        if (
            status != "completed" or state.get("completed") is not True
            or state.get("partial") is not False or state.get("interrupted") is not False
        ):
            return "invalid_status", None
        runtime = state.get("runtime")
        if (not isinstance(runtime, dict) or runtime.get("provider") != route.provider
                or runtime.get("model") != route.model):
            return "runtime_mismatch", None
        output = state.get("output")
        try:
            if isinstance(output, str) and len(output.encode("utf-8")) <= MAX_PROPOSAL_BYTES:
                proposal = strict_object(output)
                if proposal is not None and proposal.keys() == {"kind", "text"}:
                    text = proposal["text"]
                    if isinstance(text, str) and not re.search(
                        r"[\x00-\x08\x0b\x0c\x0e-\x1f]", text
                    ):
                        text.encode("utf-8")  # JSON escapes must not hide unpaired surrogates.
                        return None, proposal
        except (ValueError, RecursionError):
            pass
        return "invalid_proposal", None

    async def settle_once(self, hermes: httpx.AsyncClient, work: "CommentEventWork") -> bool:
        from camera_path.services.comment_event_work import WorkError, WorkReply, WorkRequest

        row = await self._claim_settlement()
        if row is None:
            return False
        run_id = row.hermes_run_id
        try:
            if not run_id or not RUN_ID.fullmatch(run_id) or not all(
                map(canonical_id, task_ids(row).values())
            ):
                outcome = "invalid_identity"
            elif row.work_reply_kind is not None:
                # After a crash, verify the local receipt even if the run has since expired.
                await work.read_reply(row.event_id, WorkRequest(run_id=run_id))
                outcome = "settled"
            elif row.created_at_ms <= now_ms() - MAX_EVENT_AGE_MS:
                outcome = "expired"
            else:
                outcome, proposal = await self._poll_run(hermes, row, run_id)
                if outcome == "parked":
                    outcome = None
                    reserved = await self._reserve_confirmation(row, run_id)
                    if reserved is not None:
                        row = reserved  # Use the new retry timestamp for settlement's CAS.
                        outcome = await self._confirm_run(hermes, row, run_id)
                elif proposal is not None:
                    data = WorkReply(run_id=run_id, **proposal)
                    written = await work.perform(row.event_id, data, from_runs=True)
                    if await work.read_reply(row.event_id, data) != written:
                        raise WorkError(409, "reply_conflict")
                    outcome = "settled"
        except ValidationError:
            outcome = "invalid_proposal"
        except WorkError as error:
            outcome = error.code
        if outcome is not None:
            async with self.sessions.begin() as session:
                await session.execute(
                    update(Event).where(
                        Event.event_id == row.event_id,
                        Event.hermes_run_id == row.hermes_run_id,
                        Event.next_attempt_ms == row.next_attempt_ms,
                        Event.hermes_settlement.is_(None),
                    ).values(hermes_settlement=outcome)
                )
        return True

    async def run(self, work: "CommentEventWork | None" = None) -> None:
        if self._reply_route is not None and work is None:
            raise RuntimeError("Private comment replies require the event work service")
        async with self.client() as hermes:
            while True:
                # Clear before querying so a commit racing the scan cannot lose its wakeup.
                self._commit_wakeup.clear()
                try:
                    dispatched = await self.dispatch_once(hermes)
                    settled = (
                        self._reply_route is not None and work is not None
                        and await self.settle_once(hermes, work)
                    )
                    if dispatched or settled:
                        continue
                except SQLAlchemyError:
                    # No exception representation or parameters at this privacy boundary.
                    logger.warning("Comment event outbox unavailable")
                # Revisit persisted rows for backoff and restart recovery even without commits.
                with suppress(TimeoutError):
                    await asyncio.wait_for(self._commit_wakeup.wait(), POLL_SECONDS)
