"""Per-pin thread reads and atomic, idempotent submissions."""

import hashlib
import json
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.selectable import ScalarSelect

from camera_path.models import new_id
from camera_path.persistence.comment_annotations import CommentAnnotationRecord as Attachment
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.comment_threads import CommentSubmissionRecord as Receipt
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.api_keys import ApprovedLocalAgent
from camera_path.services.comment_annotations import (
    CommentAnnotation,
    CommentAnnotationCreate,
    CommentAnnotations,
    StagedAnnotation,
    decode_png,
    to_annotation,
)
from camera_path.services.comment_events import CommentEvents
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
from camera_path.services.comment_scene_view import CommentSceneView
from camera_path.services.io import blocking_io
from camera_path.services.library_storage import LibraryStorageError
from camera_path.services.revisions import advance_project_revision, require_project_revision


class CommentThreadMessageCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_message_id: UUID
    text: CommentText
    annotation: CommentAnnotationCreate | None = None
    scene_view: CommentSceneView | None = None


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
    annotation: CommentAnnotation | None = None
    scene_view: CommentSceneView | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Rendered viewpoint, independent of the optional frozen annotation.",
    )
    author_kind: Literal["local_agent"] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Present for approved local-agent messages; otherwise omitted.",
    )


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


def to_message(message: Message, annotation: Attachment | None) -> CommentThreadMessage:
    return CommentThreadMessage.model_validate(message).model_copy(
        update={"annotation": to_annotation(annotation)}
    )


def to_submission(
    pin: Pin, message: Message, annotation: Attachment | None
) -> CommentThreadSubmission:
    return CommentThreadSubmission(pin=to_pin(pin), message=to_message(message, annotation))


def with_attachment(query):
    return query.outerjoin(
        Attachment,
        (Attachment.project_id == Pin.project_id)
        & (Attachment.pin_id == Pin.id)
        & (Attachment.message_id == Message.id),
    )


async def lock_comment_project(session: AsyncSession, project_id: str | ScalarSelect) -> int | None:
    # Acquire the writer lock before inspecting receipts or workflow. Only an
    # actual change advances the revision. The private worker supplies a scoped subquery.
    return await session.scalar(
        update(ProjectRecord)
        .where(ProjectRecord.id == project_id)
        .values(revision=ProjectRecord.revision)
        .returning(ProjectRecord.revision)
    )


def require_active_workflow(pin: Pin) -> None:
    if pin.status == CommentThreadStatus.DONE:
        raise ReferenceConflictError("Add a new follow-up before updating a solved thread")


def append_thread_message(session: AsyncSession, pin: Pin, text: str) -> Message:
    if pin.status == CommentThreadStatus.DONE:
        pin.status = CommentThreadStatus.NOT_IN_PROGRESS
    message = Message(id=new_id(), pin_id=pin.id, text=text, created_at=comment_time())
    session.add(message)
    return message


def save_submission_receipt(
    session: AsyncSession, project_id: str, client_id: str, digest: str,
    message: Message, expected: int,
) -> None:
    session.add(
        Receipt(
            project_id=project_id, client_message_id=client_id, payload_hash=digest,
            message_id=message.id, expected_revision=expected,
        )
    )


class CommentThreads:
    def __init__(
        self, repository: ProjectRepository, annotations: CommentAnnotations,
        events: CommentEvents | None = None,
    ):
        self.sessions = repository.session_factory
        self.annotations = annotations
        self.events = events

    async def get(self, project_id: str, pin_id: str) -> tuple[CommentThread, int]:
        async with self.sessions() as session:
            # Keep the thread, pin and revision in one read snapshot.
            rows = (
                await session.execute(
                    with_attachment(
                        select(ProjectRecord.revision, Pin, Message, Attachment)
                        .outerjoin(Pin, (Pin.project_id == ProjectRecord.id) & (Pin.id == pin_id))
                        .outerjoin(Message, Message.pin_id == Pin.id)
                    )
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
            messages=[to_message(m, owner) for _, _, m, owner in rows if m is not None],
        ), revision

    async def set_workflow(
        self, project_id: str, pin_id: str, expected: int, data: CommentWorkflow,
        *, actor: str | ApprovedLocalAgent,
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin = await scoped_pin(session, project_id, pin_id)
            require_active_workflow(pin)
            if isinstance(data, CommentWorkflowComplete):
                session.add(
                    Message(
                        id=new_id(),
                        pin_id=pin.id,
                        text=data.solution,
                        created_at=comment_time(),
                        is_solution=True,
                        author_kind=(
                            "local_agent" if isinstance(actor, ApprovedLocalAgent) else None
                        ),
                    )
                )
            pin.status = data.status
        return to_pin(pin), revision

    async def start_event_work(self, session: AsyncSession, pin: Pin, current: int) -> int:
        """Transition only the origin already authorized under the writer lock."""
        require_active_workflow(pin)
        if pin.status == CommentThreadStatus.IN_PROGRESS:
            return current
        revision = await advance_project_revision(session, pin.project_id, current)
        pin.status = CommentThreadStatus.IN_PROGRESS
        return revision

    async def submit_event_reply(
        self, session: AsyncSession, pin: Pin, current: int, client_id: str, text: str, digest: str,
    ) -> tuple[Message, int]:
        """Append an ordinary attributed reply; its event settlement shares this transaction."""
        if pin.status != CommentThreadStatus.IN_PROGRESS:
            raise ReferenceConflictError("Comment work is no longer in progress")
        if await session.get(Receipt, (pin.project_id, client_id)) is not None:
            raise ReferenceConflictError("Comment work reply receipt already exists")
        revision = await advance_project_revision(session, pin.project_id, current)
        message = append_thread_message(session, pin, text)
        message.author_kind = "local_agent"
        save_submission_receipt(session, pin.project_id, client_id, digest, message, current)
        return message, revision

    async def submit(
        self,
        project_id: str,
        pin_id: str | None,
        expected: int,
        data: CommentThreadMessageCreate | CommentThreadCreate,
        *,
        actor: str | ApprovedLocalAgent,
    ) -> tuple[CommentThreadSubmission, int]:
        fields = data.model_dump(mode="json", exclude={"annotation"})
        # Omitted and explicit null both use the digest from before these optional fields.
        for optional in ("scene_object_id", "scene_view"):
            if fields.get(optional) is None:
                fields.pop(optional, None)
        annotation = data.annotation
        if annotation is not None:
            raw, image_digest = await blocking_io(lambda: decode_png(annotation.png_base64))
            fields["annotation"] = annotation.model_dump(mode="json", exclude={"png_base64"})
            fields["annotation"]["png_sha256"] = image_digest
        receipt_payload: list = [pin_id, fields]
        if isinstance(actor, ApprovedLocalAgent):
            # Keep all existing editor receipt hashes. A grant on a different key (or
            # an editor session) must never replay a receipt written by this agent.
            receipt_payload.append(["local_agent", actor.key_id, actor.uid])
        payload = json.dumps(receipt_payload, sort_keys=True)
        digest = hashlib.sha256(payload.encode()).hexdigest()

        if annotation is None or await self._preflight(project_id, pin_id, expected, data):
            return await self._commit_submission(
                project_id, pin_id, expected, data, digest, actor=actor
            )
        try:
            async with self.annotations.stage(annotation, raw, image_digest) as staged:
                return await self._commit_submission(
                    project_id, pin_id, expected, data, digest, staged, actor=actor
                )
        except OSError as error:
            raise LibraryStorageError("Comment annotation storage unavailable") from error

    async def _preflight(self, project_id, pin_id, expected, data) -> bool:
        # Avoid storage for a known replay/stale revision. The writer transaction
        # still re-checks receipts, ownership and revision after storage staging.
        async with self.sessions() as session:
            current, receipt_id = (
                await session.execute(
                    select(ProjectRecord.revision, Receipt.client_message_id)
                    .outerjoin(
                        Receipt,
                        (Receipt.project_id == ProjectRecord.id)
                        & (Receipt.client_message_id == str(data.client_message_id)),
                    )
                    .where(ProjectRecord.id == project_id)
                )
            ).one_or_none() or (None, None)
            if current is None:
                raise ProjectNotFoundError(project_id)
            if receipt_id is not None:
                return True
            require_project_revision(expected, current)
            if pin_id is not None:
                await scoped_pin(session, project_id, pin_id)
            return False

    async def _commit_submission(
        self,
        project_id: str,
        pin_id: str | None,
        expected: int,
        data: CommentThreadMessageCreate | CommentThreadCreate,
        digest: str,
        staged: StagedAnnotation | None = None,
        *,
        actor: str | ApprovedLocalAgent,
    ) -> tuple[CommentThreadSubmission, int]:
        client_id = str(data.client_message_id)
        async with self.sessions.begin() as session:
            current = await lock_comment_project(session, project_id)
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
                        with_attachment(
                            select(Pin, Message, Attachment).join(Message, Message.pin_id == Pin.id)
                        ).where(Pin.project_id == project_id, Message.id == receipt.message_id)
                    )
                ).one_or_none()
                if saved is None:
                    raise KeyError(receipt.message_id)
                return to_submission(*saved), current

            revision = await advance_project_revision(session, project_id, expected)
            if data.annotation is not None and staged is None:
                raise ReferenceConflictError("Annotation submission must be retried in full")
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
                message = append_thread_message(session, pin, data.text)
            owner = None
            if data.scene_view is not None:
                message.scene_view = data.scene_view.model_dump(mode="json")
            if isinstance(actor, ApprovedLocalAgent):
                message.author_kind = "local_agent"
            if staged is not None:
                owner = await self.annotations.publish(
                    session, staged, project_id, pin.id, message.id
                )
            save_submission_receipt(session, project_id, client_id, digest, message, expected)
            enqueued = False
            if self.events is not None and isinstance(actor, str):
                enqueued = await self.events.enqueue(
                    session, editor=actor, project_id=project_id, pin_id=pin.id,
                    message=message, revision=revision, has_annotation=owner is not None,
                )
        if enqueued and self.events is not None:
            self.events.signal_commit()
        return to_submission(pin, message, owner), revision
