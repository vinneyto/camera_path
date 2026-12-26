"""Per-pin thread reads and atomic, idempotent submissions."""

import hashlib
import json
from collections.abc import Callable
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator
from sqlalchemy import func, select, update

from camera_path.persistence.comment_annotations import CommentAnnotationRecord as Attachment
from camera_path.persistence.comment_annotations import (
    CommentMessageAttachmentRecord as MessageLink,
)
from camera_path.persistence.comment_proposals import (
    CommentProposalVersionRecord as ProposalVersion,
)
from camera_path.persistence.comment_proposals import CommentToolActivityRecord as ToolActivity
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.comment_threads import CommentProjectLinkRecord
from camera_path.persistence.comment_threads import CommentSubmissionRecord as Receipt
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import CommentPinRecord as Pin
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.api_keys import ApprovedLocalAgent
from camera_path.services.auth import EditorPrincipal
from camera_path.services.comment_annotations import (
    CommentAnnotation,
    CommentAnnotationCreate,
    CommentAnnotations,
    CommentAttachment,
    StagedAnnotation,
    decode_png,
    to_attachment,
)
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_files import (
    MAX_COMMENT_FILES,
    CommentFileAttachment,
    CommentFiles,
    CommentFileUpload,
    StagedFiles,
    decode_comment_files,
    descriptor_columns,
    file_descriptor,
    ready_comment_files,
)
from camera_path.services.comment_pins import (
    CommentPin,
    CommentPinCreate,
    CommentSceneObjectId,
    CommentText,
    append_reply,
    initial_message,
    initial_text_projection,
    insert_pin,
    scoped_pin,
    to_pin,
)
from camera_path.services.comment_project_links import (
    CommentProjectLink,
    comment_project_link,
    readable_comment_project_links,
    require_linkable_project,
)
from camera_path.services.comment_scene_view import CommentSceneView
from camera_path.services.io import blocking_io, finish_on_cancel
from camera_path.services.library_storage import LibraryStorageError
from camera_path.services.revisions import advance_project_revision, require_project_revision

CommentActor = EditorPrincipal | ApprovedLocalAgent


class CommentThreadMessageCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    client_message_id: UUID
    text: CommentText
    annotation: CommentAnnotationCreate | None = None
    scene_view: CommentSceneView | None = None
    attachments: list[CommentAnnotationCreate] = Field(
        default_factory=list, max_length=1, description="Optional private screenshot."
    )
    file_attachments: list[CommentFileUpload] = Field(
        default_factory=list,
        max_length=MAX_COMMENT_FILES,
        description="Private original raster/PDF files, independent of the optional screenshot. "
        "Maximum 12 MiB combined decoded size. Published only with the message.",
    )
    linked_project_id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")] | None = Field(
        default=None, description="ID of another readable project; no name or URL is accepted."
    )

    @model_validator(mode="after")
    def check_attachment(self):
        if self.annotation is not None and self.attachments:
            raise ValueError("Send either attachments or the legacy annotation field, not both")
        return self

    @property
    def screenshot(self) -> CommentAnnotationCreate | None:
        return self.attachments[0] if self.attachments else self.annotation


class CommentThreadCreate(CommentThreadMessageCreate):
    position: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    scene_object_id: CommentSceneObjectId = None


class CommentToolActivity(BaseModel):
    tool: Literal["read_scene", "create_proposal"]
    state: Literal["started", "succeeded", "failed"]
    finished_at: int | None
    proposal_version_id: str | None


class CommentThreadMessage(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    text: str
    created_at: int | None
    edited_at: int | None
    is_solution: bool
    author_id: str | None = Field(description="Verified user ID; null for unknown authors.")
    attachments: list[CommentAttachment] = Field(max_length=1)
    file_attachments: list[CommentFileAttachment] = Field(
        default_factory=list, max_length=MAX_COMMENT_FILES, exclude_if=lambda value: not value
    )
    linked_project: CommentProjectLink | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="The currently readable project reference, omitted if absent or unavailable.",
    )
    annotation: CommentAnnotation | None = None
    scene_view: CommentSceneView | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Rendered viewpoint, independent of the optional frozen annotation.",
    )
    author_kind: Literal["local_agent"] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Present for attributed agent messages; otherwise omitted.",
    )
    tool_activity: CommentToolActivity | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Server-authored tool activity. A proposal link appears only "
        "on committed publication.",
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


def to_message(
    message: Message,
    annotation: Attachment | None,
    files: list[CommentFileAttachment],
    linked_project: CommentProjectLink | None,
    activity: CommentToolActivity | None = None,
) -> CommentThreadMessage:
    attachment = to_attachment(annotation) if annotation is not None else None
    return CommentThreadMessage(
        id=message.id,
        text=message.text,
        created_at=message.created_at,
        edited_at=message.edited_at,
        is_solution=message.is_solution,
        author_id=message.author_id,
        author_kind=message.author_kind,
        scene_view=message.scene_view,
        attachments=[attachment] if attachment is not None else [],
        file_attachments=files,
        linked_project=linked_project,
        annotation=attachment,
        tool_activity=activity,
    )


def to_submission(
    pin: Pin,
    message: Message,
    annotation: Attachment | None,
    text: str,
    files: list[CommentFileAttachment],
    linked_project: CommentProjectLink | None,
) -> CommentThreadSubmission:
    return CommentThreadSubmission(
        pin=to_pin(pin, text), message=to_message(message, annotation, files, linked_project)
    )


def with_attachment(query):
    return query.outerjoin(MessageLink, MessageLink.message_id == Message.id).outerjoin(
        Attachment,
        (Attachment.asset_id == MessageLink.asset_id)
        & (Attachment.project_id == Pin.project_id)
        & (Attachment.pin_id == Pin.id)
        & (Attachment.message_id == Message.id),
    )


class CommentThreads:
    def __init__(
        self,
        repository: ProjectRepository,
        annotations: CommentAnnotations,
        events: CommentEventHub | None = None,
        on_hermes_input_committed: Callable[[], None] | None = None,
    ):
        self.sessions = repository.session_factory
        self.annotations = annotations
        self.events = events or CommentEventHub()
        self.on_hermes_input_committed = on_hermes_input_committed

    @property
    def files(self) -> CommentFiles:
        return CommentFiles(self.annotations.journal)

    async def get(
        self, project_id: str, pin_id: str, *, public: bool = False
    ) -> tuple[CommentThread, int]:
        originals = ready_comment_files()
        original = originals.c
        links = readable_comment_project_links().subquery()
        async with self.sessions() as session:
            # Keep the thread, pin and revision in one read snapshot.
            rows = (
                await session.execute(
                    with_attachment(
                        select(
                            ProjectRecord.revision,
                            Pin,
                            Message,
                            Attachment,
                            initial_text_projection(),
                            links.c.project_id,
                            links.c.name,
                            ToolActivity,
                            ProposalVersion.version_id,
                            *descriptor_columns(original),
                        )
                        .outerjoin(
                            Pin,
                            (Pin.project_id == ProjectRecord.id)
                            & (Pin.id == pin_id)
                            & Pin.suspended_by_anchor_id.is_(None),
                        )
                        .outerjoin(Message, Message.pin_id == Pin.id)
                    )
                    .outerjoin(links, links.c.message_id == Message.id)
                    .outerjoin(ToolActivity, ToolActivity.message_id == Message.id)
                    .outerjoin(
                        ProposalVersion,
                        (ProposalVersion.version_id == ToolActivity.message_id)
                        & (ProposalVersion.pin_id == Pin.id),
                    )
                    .outerjoin(
                        originals,
                        (original.project_id == Pin.project_id)
                        & (original.message_id == Message.id),
                    )
                    .where(ProjectRecord.id == project_id)
                    .where(
                        ProjectRecord.id.in_(ProjectRepository.publicly_readable_ids())
                        if public
                        else True
                    )
                    .order_by(
                        func.coalesce(Message.display_sequence, Message.sequence),
                        Message.sequence,
                        original.position,
                    )
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        revision, pin, _, _, text, *_ = rows[0]
        if pin is None:
            raise KeyError(pin_id)
        messages = {}
        for (
            _,
            _,
            message,
            screenshot,
            _,
            target_id,
            target_name,
            activity,
            version_id,
            *original_metadata,
        ) in rows:
            if message is None:
                continue
            if message.id not in messages:
                link = (
                    CommentProjectLink(project_id=target_id, name=target_name)
                    if target_id is not None
                    else None
                )
                tool = (
                    None
                    if activity is None
                    else CommentToolActivity(
                        tool=activity.tool,
                        state=activity.state,
                        finished_at=activity.finished_at,
                        proposal_version_id=version_id,
                    )
                )
                messages[message.id] = to_message(message, screenshot, [], link, tool)
            if original_metadata[0] is not None:
                messages[message.id].file_attachments.append(file_descriptor(*original_metadata))
        return CommentThread(pin=to_pin(pin, text), messages=list(messages.values())), revision

    async def set_workflow(
        self,
        project_id: str,
        pin_id: str,
        expected: int,
        data: CommentWorkflow,
        *,
        actor: CommentActor,
    ) -> tuple[CommentPin, int]:
        events = []
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin = await scoped_pin(session, project_id, pin_id)
            if pin.status == CommentThreadStatus.DONE:
                raise ReferenceConflictError("Add a new follow-up before updating a solved thread")
            if pin.status != data.status:
                events.append(CommentEvent.comment("updated", project_id, pin.id))
            if isinstance(data, CommentWorkflowComplete):
                message = append_reply(
                    session,
                    pin.id,
                    data.solution,
                    author_id=actor.user_id,
                    author_kind="local_agent" if isinstance(actor, ApprovedLocalAgent) else None,
                    is_solution=True,
                )
                events.append(CommentEvent.message("created", project_id, pin.id, message.id))
            pin.status = data.status
            text = (await initial_message(session, pin.id)).text
        if events:
            self.events.publish_committed(*events)
        return to_pin(pin, text), revision

    async def submit(
        self,
        project_id: str,
        pin_id: str | None,
        expected: int,
        data: CommentThreadMessageCreate | CommentThreadCreate,
        *,
        actor: CommentActor,
    ) -> tuple[CommentThreadSubmission, int]:
        fields = data.model_dump(
            mode="json", exclude={"annotation", "attachments", "file_attachments"}
        )
        # Omitted and explicit null both use the digest from before these optional fields.
        for optional in ("scene_object_id", "scene_view", "linked_project_id"):
            if fields.get(optional) is None:
                fields.pop(optional, None)
        annotation = data.screenshot
        if annotation is not None:
            raw, image_digest = await blocking_io(lambda: decode_png(annotation.png_base64))
            fields["annotation"] = annotation.model_dump(mode="json", exclude={"png_base64"})
            fields["annotation"]["png_sha256"] = image_digest
        decoded = []
        if data.file_attachments:
            decoded = await blocking_io(lambda: decode_comment_files(data.file_attachments))
            fields["file_attachments"] = [[file.filename, file.digest] for file in decoded]
        receipt_payload: list = [pin_id, fields]
        if isinstance(actor, ApprovedLocalAgent):
            # Keep all existing editor receipt hashes. A grant on a different key (or
            # an editor session) must never replay a receipt written by this agent.
            receipt_payload.append(["local_agent", actor.key_id, actor.uid])
        payload = json.dumps(receipt_payload, sort_keys=True)
        digest = hashlib.sha256(payload.encode()).hexdigest()

        if (annotation is None and not decoded) or await self._preflight(
            project_id, pin_id, expected, data
        ):
            return await self._commit_submission(
                project_id, pin_id, expected, data, digest, actor=actor
            )
        try:
            async with AsyncExitStack() as assets:
                screenshot = None
                if annotation is not None:
                    screenshot = await assets.enter_async_context(
                        self.annotations.stage(annotation, raw, image_digest)
                    )
                originals = (
                    await assets.enter_async_context(self.files.stage(decoded)) if decoded else None
                )
                return await self._commit_submission(
                    project_id,
                    pin_id,
                    expected,
                    data,
                    digest,
                    staged=screenshot,
                    originals=originals,
                    actor=actor,
                )
        except OSError as error:
            raise LibraryStorageError("Comment attachment storage unavailable") from error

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

    @asynccontextmanager
    async def _submission_transaction(self, after_commit):
        async with AsyncExitStack() as transaction:
            session = await transaction.enter_async_context(self.sessions.begin())
            yield session
            await session.flush()  # Keep preparation cancellable until the actual commit.

            async def commit_and_publish():
                await transaction.aclose()
                after_commit()

            # SQLAlchemy already shields transaction exit, but without an owner
            # the request can exit before the DB commits and lose its notifications.
            await finish_on_cancel(commit_and_publish())

    async def _commit_submission(
        self,
        project_id: str,
        pin_id: str | None,
        expected: int,
        data: CommentThreadMessageCreate | CommentThreadCreate,
        digest: str,
        *,
        staged: StagedAnnotation | None = None,
        originals: StagedFiles | None = None,
        actor: CommentActor,
    ) -> tuple[CommentThreadSubmission, int]:
        client_id = str(data.client_message_id)
        events = []
        notify = self.on_hermes_input_committed if isinstance(actor, EditorPrincipal) else None
        wake = False

        def after_commit():
            self.events.publish_committed(*events)
            if wake and notify is not None:
                notify()

        async with self._submission_transaction(after_commit) as session:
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
                            select(Pin, Message, Attachment, initial_text_projection()).join(
                                Message, Message.pin_id == Pin.id
                            )
                        ).where(
                            Pin.project_id == project_id,
                            Message.id == receipt.message_id,
                            Pin.suspended_by_anchor_id.is_(None),
                        )
                    )
                ).one_or_none()
                if saved is None:
                    raise KeyError(receipt.message_id)
                files = await self.files.for_message(session, project_id, receipt.message_id)
                link = await comment_project_link(session, receipt.message_id)
                # This can wake already eligible work, never re-mark a receipt as input.
                wake = saved[1].hermes_pending
                return to_submission(*saved, files, link), current

            revision = await advance_project_revision(session, project_id, expected)
            if (data.screenshot is not None and staged is None) or (
                data.file_attachments and originals is None
            ):
                raise ReferenceConflictError("Attachment submission must be retried in full")
            link = (
                await require_linkable_project(session, project_id, data.linked_project_id)
                if data.linked_project_id is not None
                else None
            )
            if isinstance(data, CommentThreadCreate):
                pin, message = await insert_pin(
                    session,
                    project_id,
                    CommentPinCreate(
                        text=data.text, position=data.position, scene_object_id=data.scene_object_id
                    ),
                    author_id=actor.user_id,
                )
                if isinstance(actor, ApprovedLocalAgent):
                    message.author_kind = "local_agent"
                events.append(CommentEvent.comment("created", project_id, pin.id))
                text = message.text
            else:
                assert pin_id is not None
                pin = await scoped_pin(session, project_id, pin_id)
                if pin.status == CommentThreadStatus.DONE:
                    pin.status = CommentThreadStatus.NOT_IN_PROGRESS
                    events.append(CommentEvent.comment("updated", project_id, pin.id))
                text = (await initial_message(session, pin.id)).text
                message = append_reply(
                    session,
                    pin.id,
                    data.text,
                    author_id=actor.user_id,
                    author_kind="local_agent" if isinstance(actor, ApprovedLocalAgent) else None,
                )
            owner = None
            if link is not None:
                # The FK points to readable metadata; the target row is never modified.
                await session.flush()  # The message has no ORM relationship to order inserts.
                session.add(
                    CommentProjectLinkRecord(message_id=message.id, project_id=link.project_id)
                )
            if data.scene_view is not None:
                message.scene_view = data.scene_view.model_dump(mode="json")
            if staged is not None:
                owner = await self.annotations.publish(
                    session, staged, project_id, pin.id, message.id
                )
            files = (
                await self.files.publish(session, originals, project_id, message.id)
                if originals is not None
                else []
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
            if notify is not None:
                wake = message.hermes_pending = True
            events.append(CommentEvent.message("created", project_id, pin.id, message.id))
        return to_submission(pin, message, owner, text, files, link), revision
