"""The write scope is one admitted run's original comment thread, not an editor grant."""

import hashlib
import hmac
import json
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, uuid5

from pydantic import BaseModel, ConfigDict, StringConstraints, TypeAdapter
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_events import CommentEventRecord as Event
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.comment_threads import CommentSubmissionRecord as Receipt
from camera_path.persistence.enums import CommentThreadStatus as Status
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import SceneObjectRecord as SceneObject
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_events import (
    MESSAGE_MATCH,
    PIN_MATCH,
    PRIVATE_VERSION,
    CommentEvents,
    canonical_id,
    now_ms,
    wire_event,
)
from camera_path.services.comment_pins import CommentText
from camera_path.services.comment_threads import CommentThreads, lock_comment_project, to_message
from camera_path.services.scene_lights import SceneLight
from camera_path.services.scene_primitives import ScenePrimitive

HISTORY_COUNT = 12
HISTORY_TEXT = 1000
SCENE_COUNT = 32
Outcome = Literal["result", "clarification"]
LIGHT = TypeAdapter(SceneLight)
# This is Camera Path's scope, not something inferred from the model's wording.
# Store it in the plain-text reply so every reader, including later context, sees it.
# This exact text is part of the v3 receipt; keep it stable across retries.
TEXT_ONLY_NOTICE = (
    "Camera Path: No scene changes were made by this run.\n"
    "Unverified model text:\n\n"
)


class WorkRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    run_id: Annotated[
        str, StringConstraints(pattern=r"^run_[0-9a-f]{32}$", min_length=36, max_length=36)
    ]


class WorkStart(WorkRequest):
    include_scene: bool = False


class WorkReply(WorkRequest):
    kind: Outcome
    text: CommentText


class WorkError(Exception):
    def __init__(self, status: int, code: str):
        self.status = status
        self.code = code


class CommentEventWork:
    def __init__(self, events: CommentEvents, threads: CommentThreads, secret: str):
        self.events = events
        self.threads = threads
        self._key = secret.encode("ascii")

    def authorizes(self, credentials: list[str]) -> bool:
        if len(credentials) != 1:
            return False
        scheme, _, secret = credentials[0].partition(" ")
        return scheme.lower() == "bearer" and hmac.compare_digest(self._key, secret.encode("utf-8"))

    async def perform(
        self, event_id: str, data: WorkStart | WorkReply, *, from_runs: bool = False
    ) -> dict:
        if not canonical_id(event_id):
            raise WorkError(404, "event_not_found")
        try:
            async with self.threads.sessions.begin() as session:
                origin = self.events.work_origin(event_id)
                revision = await lock_comment_project(
                    session, select(Event.project_id).where(*origin).scalar_subquery()
                )
                if revision is None:
                    raise WorkError(404, "event_not_found")
                active = (
                    await session.execute(
                        select(Event, Pin, Message)
                        .join(Pin, PIN_MATCH)
                        .join(Message, MESSAGE_MATCH)
                        .where(*self.events.work_origin(event_id))
                    )
                ).one_or_none()
                if active is None:
                    raise WorkError(404, "event_not_found")
                event, pin, trigger = active
                if trigger.edited_at is not None or trigger.created_at != event.created_at_ms:
                    raise WorkError(409, "stale_event")
                if event.delivered_at_ms is None or event.hermes_run_id is None:
                    # No trust-on-first-use, even from the worker. Stock Hermes can
                    # start before Camera Path receives its 202; retry the claim later.
                    raise WorkError(425, "admission_pending")
                if event.hermes_run_id != data.run_id:
                    raise WorkError(409, "run_mismatch")
                # The v3 runtime can claim work, not bypass the backend's terminal checks.
                if isinstance(data, WorkReply) and (event.version == PRIVATE_VERSION) != from_runs:
                    raise WorkError(403, "reply_requires_runs_settlement")
                client_id = self._client_id(event_id, data.run_id)
                if event.work_reply_kind is not None:
                    return await self._settled(session, event, client_id, data)
                await self._require_active(session, pin, trigger)
                if isinstance(data, WorkReply):
                    if event.work_started_at_ms is None:
                        raise WorkError(409, "work_not_started")
                    text = self._reply_text(event.version, data)
                    message, revision = await self.threads.submit_event_reply(
                        session, pin, revision, client_id, text, self._digest(data.kind, text),
                    )
                    event.work_reply_kind = data.kind
                    await session.flush()
                    return self._reply(data.kind, message, revision)
                if event.work_started_at_ms is None:
                    revision = await self.threads.start_event_work(session, pin, revision)
                    event.work_started_at_ms = now_ms()
                elif pin.status != Status.IN_PROGRESS:
                    raise WorkError(409, "stale_event")
                context = await self._context(session, event, pin, trigger, revision)
                if data.include_scene:
                    context["scene"] = await self._scene(session, pin)
                return context
        except ReferenceConflictError as error:
            raise WorkError(409, "work_conflict") from error

    async def read_reply(self, event_id: str, data: WorkRequest) -> dict:
        """Re-read a committed, attributed same-thread receipt; cannot start or write work."""
        async with self.threads.sessions() as session:
            event = await session.scalar(
                select(Event).join(Pin, PIN_MATCH).join(Message, MESSAGE_MATCH).where(
                    *self.events.work_origin(event_id, fresh=False),
                    Event.hermes_run_id == data.run_id,
                    Event.delivered_at_ms.is_not(None),
                    Event.work_started_at_ms.is_not(None),
                    Event.work_reply_kind.is_not(None),
                )
            )
            if event is None:
                raise WorkError(404, "reply_not_found")
            return await self._settled(session, event, self._client_id(event_id, data.run_id), data)

    @staticmethod
    def _client_id(event_id: str, run_id: str) -> str:
        return str(uuid5(NAMESPACE_URL, f"camera-path:comment-work:{event_id}:{run_id}"))

    @staticmethod
    async def _require_active(session: AsyncSession, pin: Pin, trigger: Message) -> None:
        # Completing and subsequently reopening a pin does not revive older unfinished work.
        if (
            pin.status == Status.DONE
            or await session.scalar(
                select(Message.sequence)
                .where(
                    Message.pin_id == pin.id,
                    Message.sequence > trigger.sequence,
                    Message.is_solution.is_(True),
                )
                .limit(1)
            )
            is not None
        ):
            raise WorkError(409, "stale_event")

    @staticmethod
    async def _context(
        session: AsyncSession, event: Event, pin: Pin, trigger: Message, revision: int
    ) -> dict:
        rows = (
            await session.execute(
                select(
                    Message.id,
                    func.substr(Message.text, 1, HISTORY_TEXT + 1).label("text"),
                    Message.created_at,
                    Message.author_kind,
                    Message.is_solution,
                )
                .where(Message.pin_id == pin.id, Message.sequence < trigger.sequence)
                .order_by(Message.sequence.desc())
                .limit(HISTORY_COUNT + 1)
            )
        ).all()
        history = [
            dict(row._mapping)
            | {"text": row.text[:HISTORY_TEXT], "text_truncated": len(row.text) > HISTORY_TEXT}
            for row in reversed(rows[:HISTORY_COUNT])
        ]
        return {
            "state": "started",
            "revision": revision,
            "event": wire_event(event),
            "pin": {
                "id": pin.id,
                "position": pin.position.as_tuple(),
                "status": pin.status,
                "scene_object_id": pin.scene_object_id,
            },
            "message": to_message(trigger, None).model_dump(mode="json", exclude={"annotation"}),
            "history": history,
            "history_truncated": len(rows) > HISTORY_COUNT,
        }

    @staticmethod
    def _reply_text(version: int, data: WorkReply) -> str:
        return TEXT_ONLY_NOTICE + data.text if version == PRIVATE_VERSION else data.text

    @staticmethod
    def _digest(kind: str, text: str) -> str:
        # Domain-separated from ordinary editor and local-agent-key receipts.
        payload = json.dumps(["comment-event-work", kind, text], separators=(",", ":"))
        return hashlib.sha256(payload.encode()).hexdigest()

    async def _settled(
        self,
        session: AsyncSession,
        event: Event,
        client_id: str,
        data: WorkRequest,
    ) -> dict:
        row = (
            await session.execute(
                select(Receipt, Message)
                .join(
                    Message, (Message.id == Receipt.message_id) & (Message.pin_id == event.pin_id)
                )
                .where(
                    Receipt.project_id == event.project_id,
                    Receipt.client_message_id == client_id,
                    Message.author_kind == "local_agent",
                    Message.is_solution.is_(False),
                )
            )
        ).one_or_none()
        kind = event.work_reply_kind
        if row is None or kind is None:
            raise WorkError(404, "reply_not_found")
        receipt, message = row
        if isinstance(data, WorkReply) and (
            kind != data.kind or receipt.payload_hash != self._digest(
                data.kind, self._reply_text(event.version, data)
            )
        ):
            raise WorkError(409, "reply_conflict")
        if event.version == PRIVATE_VERSION and (
            not message.text.startswith(TEXT_ONLY_NOTICE)
            or receipt.payload_hash != self._digest(kind, message.text)
        ):
            raise WorkError(409, "reply_conflict")
        return self._reply(kind, message, receipt.expected_revision + 1)

    @staticmethod
    def _reply(kind: str, message: Message, revision: int) -> dict:
        return {
            "state": "settled",
            "kind": kind,
            "revision": revision,
            "message": to_message(message, None),
        }

    @staticmethod
    async def _scene(session: AsyncSession, pin: Pin) -> dict:
        order = [SceneObject.sort_order]
        if pin.scene_object_id is not None:
            order.insert(0, SceneObject.id != pin.scene_object_id)
        rows = (
            await session.scalars(
                select(SceneObject)
                .where(SceneObject.project_id == pin.project_id)
                .order_by(*order)
                .limit(SCENE_COUNT + 1)
            )
        ).all()
        objects = []
        for obj in rows[:SCENE_COUNT]:
            if obj.light is not None:
                source = {"kind": "light", "light": LIGHT.validate_python(obj.light).model_dump()}
            elif obj.primitive is not None:
                source = {
                    "kind": "primitive",
                    "primitive": ScenePrimitive.model_validate_json(obj.primitive).model_dump(),
                }
            else:
                source = {"kind": "skybox" if obj.is_skybox else "asset"}
            objects.append(
                {
                    **source,
                    "id": obj.id,
                    "name": obj.name[:200],
                    "parent_id": obj.parent_id,
                    "visible": obj.visible,
                    "position": [obj.position_x, obj.position_y, obj.position_z],
                    "quaternion": [
                        obj.quaternion_x,
                        obj.quaternion_y,
                        obj.quaternion_z,
                        obj.quaternion_w,
                    ],
                    "scale": [obj.scale_x, obj.scale_y, obj.scale_z],
                }
            )
        return {"objects": objects, "truncated": len(rows) > SCENE_COUNT}
