"""Per-pin thread reads and atomic, idempotent editor submissions."""

import hashlib
import json
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
from sqlalchemy import select, update

from camera_path.models import new_id
from camera_path.persistence.comment_threads import (
    CommentMessageRecord as Message,
)
from camera_path.persistence.comment_threads import (
    CommentSubmissionRecord as Receipt,
)
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_pins import (
    CommentPin,
    CommentPinCreate,
    CommentSceneObjectId,
    CommentText,
    comment_time,
    insert_pin,
    scoped_pin,
    to_pin,
)
from camera_path.services.revisions import advance_project_revision, require_project_revision


class CommentThreadMessageCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_message_id: UUID
    text: CommentText


class CommentThreadCreate(CommentThreadMessageCreate):
    position: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    scene_object_id: CommentSceneObjectId = None


class CommentThreadMessage(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    text: str
    created_at: int | None
    edited_at: int | None
    is_solution: bool


class CommentThread(BaseModel):
    pin: CommentPin
    messages: list[CommentThreadMessage]


class CommentThreadSubmission(BaseModel):
    pin: CommentPin
    message: CommentThreadMessage


class CommentWorkflowUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal[CommentThreadStatus.NOT_IN_PROGRESS, CommentThreadStatus.IN_PROGRESS]


class CommentWorkflowComplete(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal[CommentThreadStatus.DONE]
    solution: CommentText


CommentWorkflow = Annotated[
    CommentWorkflowUpdate | CommentWorkflowComplete, Field(discriminator="status")
]


def to_submission(pin: Pin, message: Message) -> CommentThreadSubmission:
    return CommentThreadSubmission(
        pin=to_pin(pin),
        message=CommentThreadMessage.model_validate(message),
    )


class CommentThreads:
    def __init__(self, repository: ProjectRepository):
        self.sessions = repository.session_factory

    async def get(self, project_id: str, pin_id: str) -> tuple[CommentThread, int]:
        async with self.sessions() as session:
            # Keep the thread, pin and revision in one read snapshot.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, Pin, Message)
                    .outerjoin(Pin, (Pin.project_id == ProjectRecord.id) & (Pin.id == pin_id))
                    .outerjoin(Message, Message.pin_id == Pin.id)
                    .where(ProjectRecord.id == project_id)
                    .order_by(Message.sequence)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        revision, pin, _ = rows[0]
        if pin is None:
            raise KeyError(pin_id)
        return CommentThread(
            pin=to_pin(pin),
            messages=[CommentThreadMessage.model_validate(m) for _, _, m in rows if m is not None],
        ), revision

    async def set_workflow(
        self, project_id: str, pin_id: str, expected: int, data: CommentWorkflow
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin = await scoped_pin(session, project_id, pin_id)
            if pin.status == CommentThreadStatus.DONE:
                raise ReferenceConflictError("Add a new follow-up before updating a solved thread")
            if isinstance(data, CommentWorkflowComplete):
                session.add(
                    Message(
                        id=new_id(),
                        pin_id=pin.id,
                        text=data.solution,
                        created_at=comment_time(),
                        is_solution=True,
                    )
                )
            pin.status = data.status
        return to_pin(pin), revision

    async def submit(
        self,
        project_id: str,
        pin_id: str | None,
        expected: int,
        data: CommentThreadMessageCreate | CommentThreadCreate,
    ) -> tuple[CommentThreadSubmission, int]:
        client_id = str(data.client_message_id)
        fields = data.model_dump(mode="json")
        # Omitted and explicit null both use the digest from before associations.
        if fields.get("scene_object_id") is None:
            fields.pop("scene_object_id", None)
        payload = json.dumps([pin_id, fields], sort_keys=True)
        digest = hashlib.sha256(payload.encode()).hexdigest()
        async with self.sessions.begin() as session:
            # Acquire the DB writer lock before reading receipts so concurrent retries
            # cannot both write. Only a new submission advances the revision.
            current = await session.scalar(
                update(ProjectRecord)
                .where(ProjectRecord.id == project_id)
                .values(revision=ProjectRecord.revision)
                .returning(ProjectRecord.revision)
            )
            if current is None:
                raise ProjectNotFoundError(project_id)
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
                        select(Pin, Message)
                        .join(Message, Message.pin_id == Pin.id)
                        .where(Pin.project_id == project_id, Message.id == receipt.message_id)
                    )
                ).one_or_none()
                if saved is None:
                    raise KeyError(receipt.message_id)
                return to_submission(*saved), current

            revision = await advance_project_revision(session, project_id, expected)
            if isinstance(data, CommentThreadCreate):
                pin, message = await insert_pin(
                    session,
                    project_id,
                    CommentPinCreate(
                        text=data.text, position=data.position, scene_object_id=data.scene_object_id
                    ),
                )
            else:
                assert pin_id is not None
                pin = await scoped_pin(session, project_id, pin_id)
                if pin.status == CommentThreadStatus.DONE:
                    pin.status = CommentThreadStatus.NOT_IN_PROGRESS
                message = Message(
                    id=new_id(),
                    pin_id=pin.id,
                    text=data.text,
                    created_at=comment_time(),
                )
                session.add(message)
            session.add(
                Receipt(
                    project_id=project_id,
                    client_message_id=client_id,
                    payload_hash=digest,
                    message_id=message.id,
                    expected_revision=expected,
                )
            )
        return to_submission(pin, message), revision
