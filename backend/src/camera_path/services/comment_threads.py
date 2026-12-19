"""Per-pin thread reads and atomic, idempotent submissions."""

import hashlib
import json
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
from sqlalchemy import select, update

from camera_path.models import new_id
from camera_path.persistence.comment_annotations import CommentAnnotationRecord as Attachment
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.comment_threads import CommentSubmissionRecord as Receipt
from camera_path.persistence.comment_threads import comment_document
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
    append_reply,
    comment_time,
    initial_message,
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
    pin: Pin, message: Message, annotation: Attachment | None, initial: Message
) -> CommentThreadSubmission:
    return CommentThreadSubmission(
        pin=to_pin(pin, initial), message=to_message(message, annotation),
    )


def with_attachment(query):
    return query.outerjoin(
        Attachment,
        (Attachment.project_id == Pin.project_id)
        & (Attachment.pin_id == Pin.id)
        & (Attachment.message_id == Message.id),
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
                        .outerjoin(
                            Pin,
                            (Pin.project_id == ProjectRecord.id)
                            & (Pin.id == pin_id)
                            & Pin.suspended_by_anchor_id.is_(None),
                        )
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
        # Async projection can arrive after a later CP commit. Sort mapped messages by
        # Hermes order without moving legacy notes, manual solutions, or pending rows.
        pairs = [(m, attachment) for _, _, m, attachment in rows if m is not None]
        canonical = iter(sorted(
            (pair for pair in pairs if pair[0].gateway_order is not None),
            key=lambda pair: (pair[0].gateway_order, pair[0].sequence),
        ))
        ordered = [next(canonical) if pair[0].gateway_order is not None else pair for pair in pairs]
        initial = next(m for m, _ in pairs if m.id == pin.id)
        return CommentThread(
            pin=to_pin(pin, initial),
            messages=[to_message(m, attachment) for m, attachment in ordered],
        ), revision

    async def set_workflow(
        self, project_id: str, pin_id: str, expected: int, data: CommentWorkflow,
        *, actor: str | ApprovedLocalAgent,
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin = await scoped_pin(session, project_id, pin_id)
            if pin.status == CommentThreadStatus.DONE:
                raise ReferenceConflictError("Add a new follow-up before updating a solved thread")
            if isinstance(data, CommentWorkflowComplete):
                scope = (pin.project_id, pin.id) if isinstance(actor, str) else None
                session.add(
                    Message(
                        id=new_id(),
                        pin_id=pin.id,
                        document=comment_document(data.solution, owner_scope=scope),
                        created_at=comment_time(),
                        is_solution=True,
                        author_kind=(
                            "local_agent" if isinstance(actor, ApprovedLocalAgent) else None
                        ),
                    )
                )
            pin.status = data.status
            initial = await initial_message(session, pin)
        return to_pin(pin, initial), revision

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
                        with_attachment(
                            select(Pin, Message, Attachment).join(Message, Message.pin_id == Pin.id)
                        ).where(
                            Pin.project_id == project_id,
                            Message.id == receipt.message_id,
                            Pin.suspended_by_anchor_id.is_(None),
                        )
                    )
                ).one_or_none()
                if saved is None:
                    raise KeyError(receipt.message_id)
                return to_submission(*saved, await initial_message(session, saved[0])), current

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
                    editor_authored=isinstance(actor, str),
                )
                initial = message
            else:
                assert pin_id is not None
                pin = await scoped_pin(session, project_id, pin_id)
                initial = await initial_message(session, pin)
                if pin.status == CommentThreadStatus.DONE:
                    pin.status = CommentThreadStatus.NOT_IN_PROGRESS
                message = append_reply(
                    session, pin.id, data.text,
                    author_kind="local_agent" if isinstance(actor, ApprovedLocalAgent) else None,
                    owner_project_id=pin.project_id if isinstance(actor, str) else None,
                )
            owner = None
            if data.scene_view is not None:
                message.scene_view = data.scene_view.model_dump(mode="json")
            if staged is not None:
                owner = await self.annotations.publish(
                    session, staged, project_id, pin.id, message.id
                )
            session.add(
                Receipt(
                    project_id=project_id,
                    client_message_id=client_id,
                    payload_hash=digest,
                    message_id=message.id,
                    expected_revision=expected,
                )
            )
            enqueued = False
            if self.events is not None and isinstance(actor, str):
                enqueued = await self.events.enqueue(
                    session, editor=actor, project_id=pin.project_id, pin_id=pin.id,
                    message=message, revision=revision, has_annotation=owner is not None,
                )
        if enqueued and self.events is not None:
            self.events.signal_commit()
        return to_submission(pin, message, owner, initial), revision
