"""Durable outbox and display projection for the private comment Gateway peer."""

import asyncio
import hmac
import json
from typing import Annotated, Literal
from uuid import uuid4

import httpx
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from camera_path.config import CommentEventSettings
from camera_path.persistence.comment_events import CommentEventRecord as Event
from camera_path.persistence.comment_events import CommentGatewayThreadRecord as Binding
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.comment_threads import comment_document
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord as Project
from camera_path.repositories import ProjectRepository
from camera_path.services.comment_events import (
    ACTIVE,
    BACKOFF_MS,
    MAX_ATTEMPTS,
    MAX_EVENT_AGE_MS,
    canonical_id,
    now_ms,
    read_json,
)
from camera_path.services.comment_pins import MAX_COMMENT_LENGTH
from camera_path.services.revisions import advance_project_revision, lock_project_revision

VERSION = 5
SUBMIT_PATH = {4: "/submit", 5: "/submit-v5"}
# Stable stock namespace for both versions, including bindings and transcript origins.
SUBMISSION_PREFIX = "camera-path.comment.v4:"
PEER_TIMEOUT = 15
POLL_MS = 1_000
PEER_REPLY_BYTES = 192 * 1024
MAX_MODEL_INPUT_BYTES = 13 * 1024
# Private projection wire budget, not the editor's authored-comment limit. See peer.py.
PROJECTED_TEXT_BYTES = 24 * 1024
INCOMPATIBLE_INPUT = "incompatible_gateway_input"
_ACTIVE_PIN = select(Pin.id).where(
    Pin.id == Binding.pin_id,
    Pin.project_id == Binding.project_id,
    Pin.suspended_by_anchor_id.is_(None),
)


def gateway_input_supported(text: str | None) -> bool:
    """The owner peer accepts only nonempty authored Unicode text, without embedded NUL."""
    if text is None or not 1 <= len(text) <= MAX_COMMENT_LENGTH or "\0" in text or not text.strip():
        return False
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def freeze_document(document: dict) -> str:
    # This is the v5 model-sidecar byte contract, frozen at commit. A future format
    # must be a new event version, not a reconstruction from the current message.
    return json.dumps(document, ensure_ascii=False, separators=(",", ":")).replace("@", "\\u0040")


def document_supported(wire: str | None, project_id: str, pin_id: str) -> bool:
    if not isinstance(wire, str) or not wire.startswith("{") or "@" in wire:
        return False
    try:
        if len(wire.encode("utf-8")) > MAX_MODEL_INPUT_BYTES:
            return False
        document = json.loads(wire)
    except (ValueError, RecursionError):
        return False
    original = document.get("text")
    return (
        isinstance(original, str)
        and gateway_input_supported(original)
        and type(document.get("version")) is int
        and document == comment_document(original, owner_scope=(project_id, pin_id))
    )


class ProjectedMessage(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    role: Literal["user", "assistant"]
    row_id: Annotated[int, Field(gt=0, lt=2**63)]
    origin: Annotated[str, Field(min_length=1, max_length=120, pattern=r"^[a-zA-Z0-9:_-]+$")]
    text: Annotated[str, Field(min_length=1, max_length=PROJECTED_TEXT_BYTES)]
    time_ms: Annotated[int, Field(gt=0, lt=2**63)]
    submissions: Annotated[list[Annotated[str, Field(max_length=128)]], Field(max_length=64)]
    executed: bool

    @field_validator("text")
    @classmethod
    def bounded_display_text(cls, value: str) -> str:
        if (
            not value.strip()
            or "\0" in value
            or len(json.dumps(value, ensure_ascii=False).encode()) > PROJECTED_TEXT_BYTES
        ):
            raise ValueError("Invalid Gateway display text")
        return value


class Projection(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    handle: str
    cursor: Annotated[str, Field(min_length=1, max_length=4096)] | None
    messages: Annotated[list[ProjectedMessage], Field(max_length=32)]


class CommentGateway:
    def __init__(self, repository: ProjectRepository, config: CommentEventSettings):
        assert config.gateway_socket is not None and config.gateway_peer_key is not None
        self.sessions = repository.session_factory
        self.owner = config.editor_username
        self.socket = str(config.gateway_socket)
        key = config.gateway_peer_key.get_secret_value()
        self.headers = {"Authorization": f"Bearer {key}", "Accept-Encoding": "identity"}
        self.destination = hmac.digest(
            key.encode("ascii"), f"camera-path.gateway\0{self.socket}".encode(), "sha256"
        ).hex()

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url="http://comment-gateway.invalid",
            headers=self.headers,
            transport=httpx.AsyncHTTPTransport(uds=self.socket, trust_env=False, retries=0),
            follow_redirects=False,
            trust_env=False,
            timeout=PEER_TIMEOUT,
        )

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
        if (
            editor != self.owner
            or message.is_solution
            or message.author_kind is not None
            or message.pin_id != pin_id
            or not all(canonical_id(value) for value in (project_id, pin_id, message.id))
            or not gateway_input_supported(message.text)
        ):
            return False
        frozen = freeze_document(message.document)
        if not document_supported(frozen, project_id, pin_id):
            return False
        assert message.created_at is not None
        await session.flush()
        binding = await session.get(Binding, pin_id)
        if binding is None:
            session.add(
                Binding(
                    pin_id=pin_id,
                    project_id=project_id,
                    publisher_username=editor,
                    destination=self.destination,
                    next_poll_ms=0,
                )
            )
        elif (binding.project_id, binding.publisher_username, binding.destination) != (
            project_id,
            editor,
            self.destination,
        ):
            # Never redirect an existing discussion on a credential/profile change.
            return False
        session.add(
            Event(
                event_id=str(uuid4()),
                pin_id=pin_id,
                project_id=project_id,
                publisher_username=editor,
                message_id=message.id,
                version=VERSION,
                project_revision=revision,
                has_annotation=has_annotation,
                created_at_ms=message.created_at,
                next_attempt_ms=message.created_at,
                attempts=0,
                hermes_destination=self.destination,
                hermes_input=frozen,
            )
        )
        return True

    def _owned(self):
        return (
            Binding.publisher_username == self.owner,
            Binding.destination == self.destination,
        )

    def _active(self, marker_epoch: int):
        return (*self._owned(), _ACTIVE_PIN.where(Pin.marker_epoch == marker_epoch).exists())

    def _unreconciled(self, event):
        return (
            event.version.in_(SUBMIT_PATH),
            event.publisher_username == self.owner,
            event.hermes_destination == self.destination,
            event.hermes_input.is_not(None),
            event.delivered_at_ms.is_(None),
        )

    def _sendable(self, now: int):
        preceding = aliased(Event)
        return (
            *self._unreconciled(Event),
            self._retryable(Event, now),
            Event.next_attempt_ms <= now,
            ACTIVE,
            ~select(preceding.event_id)
            .where(
                *self._unreconciled(preceding),
                preceding.pin_id == Event.pin_id,
                preceding.project_id == Event.project_id,
                preceding.project_revision < Event.project_revision,
                # Exhaustion and age are not evidence that a fenced RPC cannot still admit.
                preceding.gateway_submit_pending.is_(True) | self._retryable(preceding, now),
            )
            .correlate(Event)
            .exists(),
        )

    @staticmethod
    def _retryable(event, now: int):
        return (
            (event.attempts < MAX_ATTEMPTS)
            & (event.created_at_ms > now - MAX_EVENT_AGE_MS)
            & (
                event.hermes_observation.is_(None)
                | (event.hermes_observation != INCOMPATIBLE_INPUT)
            )
        )

    @staticmethod
    async def _request(peer, path: str, **body) -> dict | None:
        try:
            async with asyncio.timeout(PEER_TIMEOUT), peer.stream("POST", path, json=body) as reply:
                if reply.status_code == 200:
                    return await read_json(reply, PEER_REPLY_BYTES)
        except (httpx.ConnectError, httpx.ConnectTimeout):
            if path in SUBMIT_PATH.values():
                raise  # The private socket was never connected for this attempt.
        except (httpx.HTTPError, TimeoutError):
            pass
        return None

    async def dispatch_once(self, peer: httpx.AsyncClient) -> bool:
        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Event, Binding.handle, Pin.marker_epoch)
                    .join(
                        Binding,
                        (Binding.project_id == Event.project_id) & (Binding.pin_id == Event.pin_id),
                    )
                    .join(Pin, (Pin.project_id == Binding.project_id) & (Pin.id == Binding.pin_id))
                    .where(
                        *self._sendable(now_ms()),
                        *self._owned(),
                        Pin.suspended_by_anchor_id.is_(None),
                    )
                    .order_by(Event.next_attempt_ms, Event.event_id)
                    .limit(1)
                )
            ).one_or_none()
        if candidate is None:
            return False
        row, handle, marker_epoch = candidate
        event_id, attempts = row.event_id, row.attempts
        if not all(canonical_id(x) for x in (event_id, row.project_id, row.pin_id)):
            return False
        origin = {"project_id": row.project_id, "pin_id": row.pin_id}
        scope = select(Binding.pin_id).where(
            Binding.pin_id == row.pin_id,
            Binding.project_id == row.project_id,
        )
        legacy = row.version == 4
        supported = (
            gateway_input_supported(row.hermes_input) if legacy
            else document_supported(row.hermes_input, row.project_id, row.pin_id)
        )
        if not supported:
            # A pre-fix bad row must not start a submit or use up attempts. Preserve any
            # previously recorded uncertainty; this is not a negative stock admission proof.
            async with self.sessions.begin() as session:
                if await lock_project_revision(session, row.project_id) is None:
                    return False
                return (
                    await session.scalar(
                        update(Event)
                        .where(
                            Event.event_id == event_id,
                            *self._sendable(now_ms()),
                            scope.where(*self._active(marker_epoch)).exists(),
                        )
                        .values(hermes_observation=INCOMPATIBLE_INPUT)
                        .returning(Event.event_id)
                    )
                ) is not None
        if handle is None:
            reply = await self._request(peer, "/bind", **origin)
            handle = reply.get("handle") if reply else None
            if isinstance(handle, str) and 1 <= len(handle) <= 512:
                async with self.sessions.begin() as session:
                    if await lock_project_revision(session, row.project_id) is None:
                        return False
                    await session.execute(
                        update(Binding)
                        .where(
                            Binding.pin_id == row.pin_id,
                            Binding.project_id == row.project_id,
                            Binding.handle.is_(None),
                            *self._active(marker_epoch),
                        )
                        .values(handle=handle)
                    )
            else:
                handle = None
        # A bind failure spends the existing retry budget but cannot admit a prompt. A submit
        # spends that same budget and records the fence in the *same* commit, before any RPC.
        # Session creation above is itself idempotent and can never accept a comment input.
        bound = scope.where(Binding.handle == handle, *self._owned())
        with_handle = bound.where(*self._active(marker_epoch)).exists()
        async with self.sessions.begin() as session:
            if await lock_project_revision(session, row.project_id) is None:
                return False
            reserved = await session.scalar(
                update(Event)
                .where(
                    Event.event_id == event_id,
                    Event.attempts == attempts,
                    Event.gateway_submit_pending.is_(row.gateway_submit_pending),
                    *self._sendable(now_ms()),
                    with_handle,
                )
                .values(
                    attempts=attempts + 1,
                    next_attempt_ms=now_ms() + BACKOFF_MS[attempts],
                    gateway_submit_pending=True
                    if handle is not None
                    else Event.gateway_submit_pending,
                )
                .returning(Event.event_id)
            )
        if reserved is None:
            return False
        if handle is None:
            return True
        # A conversion may have superseded the reservation before we reached the Unix peer.
        async with self.sessions() as session:
            current = await session.scalar(
                select(Event.event_id).where(
                    Event.event_id == event_id,
                    Event.attempts == attempts + 1,
                    *self._unreconciled(Event),
                    ACTIVE,
                    with_handle,
                    Event.created_at_ms > now_ms() - MAX_EVENT_AGE_MS,
                )
            )
        unconnected = current is None
        reply = None
        if not unconnected:
            try:
                reply = await self._request(
                    peer,
                    SUBMIT_PATH[row.version],
                    **origin,
                    handle=handle,
                    event_id=event_id,
                    **{("text" if legacy else "document"): row.hermes_input},
                )
            except (httpx.ConnectError, httpx.ConnectTimeout):
                unconnected = True
        if reply is not None and reply.get("event_id") == event_id:
            async with self.sessions.begin() as session:
                await session.execute(
                    update(Event)
                    .where(
                        Event.event_id == event_id,
                        *self._unreconciled(Event),
                        # A real ACK may arrive while lifted; this updates the durable
                        # admission, not the public thread or its cursor.
                        bound.exists(),
                    )
                    .values(delivered_at_ms=now_ms(), gateway_submit_pending=False)
                )
        elif unconnected and not row.gateway_submit_pending:
            # Only positive evidence that *this* attempt never reached the private peer can
            # drop its fence, and never if an earlier attempt still might commit.
            async with self.sessions.begin() as session:
                await session.execute(
                    update(Event)
                    .where(
                        Event.event_id == event_id,
                        Event.attempts == attempts + 1,
                        *self._unreconciled(Event),
                        bound.exists(),
                    )
                    .values(gateway_submit_pending=False)
                )
        return True

    async def poll_once(self, peer: httpx.AsyncClient) -> bool:
        async with self.sessions() as session:
            candidate = (
                await session.execute(
                    select(Binding, Pin.marker_epoch)
                    .join(Pin, (Pin.project_id == Binding.project_id) & (Pin.id == Binding.pin_id))
                    .where(
                        *self._owned(),
                        Pin.suspended_by_anchor_id.is_(None),
                        Binding.handle.is_not(None),
                        Binding.next_poll_ms <= now_ms(),
                    )
                    .order_by(Binding.next_poll_ms, Binding.pin_id)
                    .limit(1)
                )
            ).one_or_none()
        if candidate is None:
            return False
        binding, marker_epoch = candidate
        payload = await self._request(
            peer,
            "/observe",
            project_id=binding.project_id,
            pin_id=binding.pin_id,
            handle=binding.handle,
            cursor=binding.cursor,
        )
        try:
            projection = Projection.model_validate(payload) if payload else None
        except ValidationError:
            projection = None
        if projection is not None and projection.handle != binding.handle:
            projection = None
        async with self.sessions.begin() as session:
            if await lock_project_revision(session, binding.project_id) is None:
                return False
            claimed = await session.scalar(
                update(Binding)
                .where(
                    Binding.pin_id == binding.pin_id,
                    Binding.project_id == binding.project_id,
                    Binding.handle == binding.handle,
                    Binding.next_poll_ms == binding.next_poll_ms,
                    Binding.cursor == binding.cursor,
                    *self._active(marker_epoch),
                )
                .values(
                    next_poll_ms=now_ms() + POLL_MS,
                    cursor=projection.cursor if projection else binding.cursor,
                )
                .returning(Binding.pin_id)
            )
            if claimed is not None and projection is not None:
                await self._project(session, binding, projection)
        return True

    async def _project(self, session: AsyncSession, binding: Binding, page: Projection) -> None:
        pin, revision = (
            await session.execute(
                select(Pin, Project.revision)
                .join(Project, Project.id == Pin.project_id)
                .where(Pin.id == binding.pin_id, Pin.project_id == binding.project_id)
            )
        ).one()
        changed = newly_started = False
        for row in page.messages:
            cp_ids = [
                s.removeprefix(SUBMISSION_PREFIX)
                for s in row.submissions
                if s.startswith(SUBMISSION_PREFIX)
            ]
            if cp_ids:
                # Bind only still-active CP originals, even if Hermes already accepted the turn.
                originals = (
                    await session.execute(
                        select(Event.event_id, Message)
                        .join(Event, Event.message_id == Message.id)
                        .where(
                            Event.event_id.in_(cp_ids),
                            Event.pin_id == pin.id,
                            Event.project_id == binding.project_id,
                            Event.version.in_(SUBMIT_PATH),
                            Event.publisher_username == binding.publisher_username,
                            Event.hermes_destination == self.destination,
                            ACTIVE,
                        )
                    )
                ).all()
                if row.role == "assistant" and len(originals) != len(set(cp_ids)):
                    continue
            if row.role == "user" and cp_ids:
                # CP originals already exist; map by their committed outbox identity, not text.
                if originals:
                    # The stock row/receipt itself is a positive admission ACK. Record it before
                    # advancing this cursor, even when a transport retry would still be allowed.
                    await session.execute(
                        update(Event)
                        .where(
                            Event.event_id.in_([event_id for event_id, _ in originals]),
                            *self._unreconciled(Event),
                            Event.attempts > 0,
                            ACTIVE,
                        )
                        .values(delivered_at_ms=now_ms(), gateway_submit_pending=False)
                    )
                for event_id, result in originals:
                    if result.gateway_origin is None:
                        result.gateway_origin = SUBMISSION_PREFIX + event_id
                        result.gateway_order = row.row_id
                        changed = True
                    if row.executed and not result.gateway_started:
                        result.gateway_started = True
                        newly_started = True
                continue
            existing = await session.scalar(
                select(Message).where(
                    Message.pin_id == pin.id,
                    Message.gateway_origin == row.origin,
                )
            )
            if existing is None:
                session.add(
                    Message(
                        id=str(uuid4()),
                        pin_id=pin.id,
                        document=comment_document(row.text),
                        created_at=row.time_ms,
                        is_solution=False,
                        author_kind="local_agent" if row.role == "assistant" else None,
                        gateway_origin=row.origin,
                        gateway_order=row.row_id,
                        gateway_started=row.executed,
                    )
                )
                changed = True
                newly_started |= row.executed
            elif row.executed and not existing.gateway_started:
                existing.gateway_started = True
                newly_started = True
        if newly_started and pin.status == CommentThreadStatus.NOT_IN_PROGRESS:
            pin.status = CommentThreadStatus.IN_PROGRESS
            changed = True
        if changed:
            await advance_project_revision(session, binding.project_id, revision)
