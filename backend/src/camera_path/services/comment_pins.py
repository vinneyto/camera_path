import time
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    PositiveInt,
    StringConstraints,
    with_config,
)
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from typing_extensions import TypedDict

from camera_path.models import new_id
from camera_path.persistence.comment_scene_diff import SceneProposalRecord
from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import (
    CommentPinRecord,
    ProjectRecord,
    SceneObjectRecord,
    Vector3,
)
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.revisions import advance_project_revision

MAX_COMMENT_LENGTH = 2000
CommentText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_COMMENT_LENGTH)
]
CommentSceneObjectId = Annotated[
    str | None,
    Field(description="Hit scene object instance in this project, or null if not associated."),
]


CommentPosition = tuple[FiniteFloat, FiniteFloat, FiniteFloat]
# Keep elapsed seconds within the range that can round to exact integer
# milliseconds in the browser (Number.MAX_SAFE_INTEGER / 1000).
MAX_COMMENT_ELAPSED_SECONDS = 9_007_199_254_740.99
CommentElapsedSeconds = Annotated[
    FiniteFloat, Field(ge=0, le=MAX_COMMENT_ELAPSED_SECONDS, strict=True)
]


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class CommentPinUpdate(TypedDict, total=False):
    text: CommentText
    position: CommentPosition
    scene_object_id: CommentSceneObjectId


class CommentPinCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: CommentText
    position: CommentPosition
    scene_object_id: CommentSceneObjectId = None
    elapsed_seconds: CommentElapsedSeconds | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Elapsed project seconds at placement, when a timeline frame was picked.",
    )


class CommentPin(CommentPinCreate):
    id: str
    status: CommentThreadStatus
    scene_object_id: CommentSceneObjectId = Field(...)
    preview_proposal_id: str | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
        description="Shared proposal whose After geometry was hit; omitted for ordinary pins, "
        "including ordinary pins linked to a proposal.",
    )


class CommentPreviewHit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    proposal_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    revision: PositiveInt


def initial_text_projection():
    # The initial note (including legacy pins) has the stable ID of its pin.
    return (
        select(CommentMessageRecord.text)
        .where(
            CommentMessageRecord.id == CommentPinRecord.id,
            CommentMessageRecord.pin_id == CommentPinRecord.id,
        )
        .correlate(CommentPinRecord)
        .scalar_subquery()
    )


async def initial_message(session: AsyncSession, pin_id: str) -> CommentMessageRecord:
    return (
        await session.scalars(
            select(CommentMessageRecord).where(
                CommentMessageRecord.id == pin_id, CommentMessageRecord.pin_id == pin_id
            )
        )
    ).one()


def to_pin(row: CommentPinRecord, text: str) -> CommentPin:
    return CommentPin(
        id=row.id,
        position=row.position.as_tuple(),
        text=text,
        status=row.status,
        scene_object_id=row.scene_object_id,
        elapsed_seconds=row.elapsed_seconds,
        preview_proposal_id=row.proposal_id if row.preview_origin else None,
    )


def comment_time() -> int:
    return time.time_ns() // 1_000_000


def append_reply(
    session: AsyncSession,
    pin_id: str,
    text: str,
    *,
    author_id: str,
    author_kind: Literal["local_agent"] | None = None,
    message_id: str | None = None,
    is_solution: bool = False,
) -> CommentMessageRecord:
    message = CommentMessageRecord(
        id=message_id or new_id(),
        pin_id=pin_id,
        text=text,
        created_at=comment_time(),
        author_id=author_id,
        author_kind=author_kind,
        is_solution=is_solution,
    )
    session.add(message)
    return message


async def require_comment_scene_object(
    session: AsyncSession, project_id: str, object_id: str | None
) -> None:
    if object_id is None:
        return
    # Call while holding the project writer lock so the object cannot disappear
    # between this project-scoped validation and the write.
    if (
        await session.scalar(
            select(SceneObjectRecord.id).where(
                SceneObjectRecord.id == object_id,
                SceneObjectRecord.project_id == project_id,
            )
        )
        is None
    ):
        raise ReferenceConflictError("Comment scene object does not belong to this project")


async def insert_pin(
    session: AsyncSession,
    project_id: str,
    data: CommentPinCreate,
    *,
    author_id: str,
    preview_hit: CommentPreviewHit | None = None,
) -> tuple[CommentPinRecord, CommentMessageRecord]:
    scene_object_id = data.scene_object_id
    if preview_hit is None:
        await require_comment_scene_object(session, project_id, scene_object_id)
    else:
        scene_object_id = await resolve_preview_original(session, project_id, preview_hit)
    pin_id = new_id()
    pin = CommentPinRecord(
        id=pin_id,
        project_id=project_id,
        position=Vector3(*data.position),
        elapsed_seconds=data.elapsed_seconds,
        scene_object_id=scene_object_id,
        proposal_id=preview_hit.proposal_id if preview_hit is not None else None,
        preview_origin=preview_hit is not None,
    )
    session.add(pin)
    await session.flush()
    # Pin ID doubles as the stable initial message ID, including migrated pins.
    message = append_reply(session, pin_id, data.text, author_id=author_id, message_id=pin_id)
    return pin, message


async def resolve_preview_original(
    session: AsyncSession, project_id: str, hit: CommentPreviewHit
) -> str | None:
    # The thread submission holds the same writer lock as proposal edits and Apply.
    active_peer = (
        select(CommentPinRecord.id)
        .where(
            CommentPinRecord.project_id == project_id,
            CommentPinRecord.proposal_id == SceneProposalRecord.id,
            CommentPinRecord.suspended_by_anchor_id.is_(None),
        )
        .exists()
    )
    proposal_id = await session.scalar(
        select(SceneProposalRecord.id).where(
            SceneProposalRecord.id == hit.proposal_id,
            SceneProposalRecord.project_id == project_id,
            SceneProposalRecord.revision == hit.revision,
            SceneProposalRecord.applied_scene_revision.is_(None),
            active_peer,
        )
    )
    if proposal_id is None:
        raise ReferenceConflictError("The preview proposal is no longer available at this revision")
    # Later preview comments are peers, not new evidence about the proposal's origin.
    # A null pin provides no candidate, and a suspended source still retains its link.
    originals = list(
        await session.scalars(
            select(SceneObjectRecord.id)
            .join(CommentPinRecord, CommentPinRecord.scene_object_id == SceneObjectRecord.id)
            .where(
                CommentPinRecord.project_id == project_id,
                CommentPinRecord.proposal_id == proposal_id,
                CommentPinRecord.preview_origin.is_(False),
                SceneObjectRecord.project_id == project_id,
            )
            .distinct()
            .limit(2)
        )
    )
    return originals[0] if len(originals) == 1 else None


async def scoped_pin(session: AsyncSession, project_id: str, pin_id: str) -> CommentPinRecord:
    row = await session.scalar(
        select(CommentPinRecord).where(
            CommentPinRecord.project_id == project_id,
            CommentPinRecord.id == pin_id,
            CommentPinRecord.suspended_by_anchor_id.is_(None),
        )
    )
    if row is None:
        raise KeyError(pin_id)
    return row


class CommentPins:
    def __init__(self, repository: ProjectRepository, events: CommentEventHub | None = None):
        self.sessions = repository.session_factory
        self.events = events or CommentEventHub()

    async def list(self, project_id: str) -> tuple[list[CommentPin], int]:
        async with self.sessions() as session:
            # Join to read the pins and the matching project revision in one snapshot.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, CommentPinRecord, initial_text_projection())
                    .outerjoin(
                        CommentPinRecord,
                        (CommentPinRecord.project_id == ProjectRecord.id)
                        & CommentPinRecord.suspended_by_anchor_id.is_(None)
                        & ~select(SceneProposalRecord.id)
                        .where(
                            SceneProposalRecord.id == CommentPinRecord.proposal_id,
                            SceneProposalRecord.project_id == CommentPinRecord.project_id,
                            SceneProposalRecord.applied_scene_revision.is_not(None),
                        )
                        .exists(),
                    )
                    .where(ProjectRecord.id == project_id)
                    .order_by(CommentPinRecord.id)
                )
            ).all()
            if not rows:
                raise ProjectNotFoundError(project_id)
            return [to_pin(pin, text) for _, pin, text in rows if pin is not None], rows[0][0]

    async def create(
        self, project_id: str, expected: int, data: CommentPinCreate, *, author_id: str
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            pin, message = await insert_pin(session, project_id, data, author_id=author_id)
        self.events.publish_committed(
            CommentEvent.comment("created", project_id, pin.id),
            CommentEvent.message("created", project_id, pin.id, message.id),
        )
        return to_pin(pin, message.text), revision

    async def update(
        self, project_id: str, pin_id: str, expected: int, data: CommentPinUpdate
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await scoped_pin(session, project_id, pin_id)
            before = (row.scene_object_id, row.position.as_tuple())
            if "scene_object_id" in data:
                await require_comment_scene_object(session, project_id, data["scene_object_id"])
                row.scene_object_id = data["scene_object_id"]
            if "position" in data:
                row.position = Vector3(*data["position"])
            message = await initial_message(session, pin_id)
            text_changed = "text" in data and message.text != data["text"]
            if text_changed:
                message.text = data["text"]
                message.edited_at = comment_time()
            pin_changed = text_changed or before != (row.scene_object_id, row.position.as_tuple())
        events = []
        if pin_changed:
            events.append(CommentEvent.comment("updated", project_id, row.id))
        if text_changed:
            events.append(CommentEvent.message("updated", project_id, row.id, message.id))
        if events:
            self.events.publish_committed(*events)
        return to_pin(row, message.text), revision

    async def delete(self, project_id: str, pin_id: str, expected: int) -> int:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await scoped_pin(session, project_id, pin_id)
            await session.delete(row)
        self.events.publish_committed(CommentEvent.comment("deleted", project_id, row.id))
        return revision
