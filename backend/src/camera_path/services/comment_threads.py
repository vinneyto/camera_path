"""Per-pin thread reads and atomic, idempotent editor submissions."""

import hashlib
import json
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, FiniteFloat
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import new_id
from camera_path.persistence.comment_threads import (
    CommentFixRequestRecord as Fix,
)
from camera_path.persistence.comment_threads import (
    CommentMessageRecord as Message,
)
from camera_path.persistence.comment_threads import (
    CommentSubmissionRecord as Receipt,
)
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_pins import (
    CommentPin,
    CommentPinCreate,
    CommentText,
    comment_time,
    insert_pin,
    scoped_pin,
    to_pin,
)
from camera_path.services.revisions import advance_project_revision, require_project_revision

CommentFixStatus = Literal["queued", "claimed", "succeeded", "failed"]


class CommentThreadMessageCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_message_id: UUID
    text: CommentText
    mode: Literal["add_message", "start_fixing_now"] = "add_message"


class CommentThreadCreate(CommentThreadMessageCreate):
    position: tuple[FiniteFloat, FiniteFloat, FiniteFloat]


class CommentThreadMessage(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    text: str
    kind: Literal["comment", "progress", "result"]
    created_at: int | None
    edited_at: int | None
    reply_to_message_id: str | None


class CommentFixRequest(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    message_id: str
    status: CommentFixStatus
    created_at: int


class CommentThread(BaseModel):
    pin: CommentPin
    messages: list[CommentThreadMessage]
    requests: list[CommentFixRequest]


class CommentThreadSubmission(BaseModel):
    pin: CommentPin
    message: CommentThreadMessage
    request: CommentFixRequest | None


async def lock_comment_project(session: AsyncSession, project_id: str) -> int:
    # Acquire the DB writer lock before any reads. An in-process lock would not
    # protect concurrent receiver or submit retries on different API processes.
    current = await session.scalar(
        update(ProjectRecord)
        .where(ProjectRecord.id == project_id)
        .values(revision=ProjectRecord.revision)
        .returning(ProjectRecord.revision)
    )
    if current is None:
        raise ProjectNotFoundError(project_id)
    return current


def to_submission(pin: Pin, message: Message, fix: Fix | None) -> CommentThreadSubmission:
    return CommentThreadSubmission(
        pin=to_pin(pin),
        message=CommentThreadMessage.model_validate(message),
        request=CommentFixRequest.model_validate(fix) if fix is not None else None,
    )


class CommentThreads:
    def __init__(self, repository: ProjectRepository):
        self.sessions = repository.session_factory

    async def get(self, project_id: str, pin_id: str) -> tuple[CommentThread, int]:
        async with self.sessions() as session:
            # Keep thread rows, fix states, pin and revision in one read snapshot.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, Pin, Message, Fix)
                    .outerjoin(Pin, (Pin.project_id == ProjectRecord.id) & (Pin.id == pin_id))
                    .outerjoin(Message, Message.pin_id == Pin.id)
                    .outerjoin(Fix, Fix.message_id == Message.id)
                    .where(ProjectRecord.id == project_id)
                    .order_by(Message.sequence)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        revision, pin, _, _ = rows[0]
        if pin is None:
            raise KeyError(pin_id)
        return CommentThread(
            pin=to_pin(pin),
            messages=[CommentThreadMessage.model_validate(m) for _, _, m, _ in rows if m],
            requests=[CommentFixRequest.model_validate(f) for _, _, _, f in rows if f],
        ), revision

    async def submit(
        self,
        project_id: str,
        pin_id: str | None,
        expected: int,
        data: CommentThreadMessageCreate | CommentThreadCreate,
    ) -> tuple[CommentThreadSubmission, int]:
        client_id = str(data.client_message_id)
        payload = json.dumps([pin_id, data.model_dump(mode="json")], sort_keys=True)
        digest = hashlib.sha256(payload.encode()).hexdigest()
        async with self.sessions.begin() as session:
            current = await lock_comment_project(session, project_id)
            receipt = await session.get(Receipt, (project_id, client_id))
            if receipt is not None:
                if receipt.payload_hash != digest:
                    raise ReferenceConflictError(
                        "Client message ID already used for a different submission"
                    )
                if expected != receipt.expected_revision:
                    require_project_revision(expected, current)
                saved = (
                    await session.execute(
                        select(Pin, Message, Fix)
                        .join(Message, Message.pin_id == Pin.id)
                        .outerjoin(Fix, Fix.message_id == Message.id)
                        .where(Pin.project_id == project_id, Message.id == receipt.message_id)
                    )
                ).one_or_none()
                if saved is None:
                    raise KeyError(receipt.message_id)
                return to_submission(*saved), current

            revision = await advance_project_revision(session, project_id, expected)
            if isinstance(data, CommentThreadCreate):
                pin, message = await insert_pin(
                    session, project_id, CommentPinCreate(text=data.text, position=data.position)
                )
            else:
                assert pin_id is not None
                pin = await scoped_pin(session, project_id, pin_id)
                message = Message(
                    id=new_id(),
                    pin_id=pin.id,
                    text=data.text,
                    kind="comment",
                    created_at=comment_time(),
                )
                session.add(message)
            fix = None
            if data.mode == "start_fixing_now":
                await session.flush()  # The request FK targets the new message.
                fix = Fix(
                    id=new_id(),
                    message_id=message.id,
                    submitted_text=data.text,
                    status="queued",
                    created_at=comment_time(),
                )
                session.add(fix)
            session.add(
                Receipt(
                    project_id=project_id,
                    client_message_id=client_id,
                    payload_hash=digest,
                    message_id=message.id,
                    expected_revision=expected,
                )
            )
        return to_submission(pin, message, fix), revision
