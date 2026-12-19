import time
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import new_id
from camera_path.persistence.comment_threads import CommentMessageRecord, comment_document
from camera_path.persistence.enums import CommentThreadStatus
from camera_path.persistence.records import (
    CommentPinRecord,
    ProjectRecord,
    SceneObjectRecord,
    Vector3,
)
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.revisions import advance_project_revision

MAX_COMMENT_LENGTH = 2000
CommentText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=MAX_COMMENT_LENGTH)
]
CommentSceneObjectId = Annotated[
    str | None,
    Field(description="Hit scene object instance in this project, or null if not associated."),
]


class CommentPinUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: CommentText


class CommentPinCreate(CommentPinUpdate):
    position: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    scene_object_id: CommentSceneObjectId = None


class CommentPin(CommentPinCreate):
    id: str
    status: CommentThreadStatus
    scene_object_id: CommentSceneObjectId = Field(...)


def to_pin(row: CommentPinRecord, message: CommentMessageRecord) -> CommentPin:
    assert message.id == row.id and message.pin_id == row.id
    return CommentPin(
        id=row.id,
        position=row.position.as_tuple(),
        text=message.text,
        status=row.status,
        scene_object_id=row.scene_object_id,
    )


def comment_time() -> int:
    return time.time_ns() // 1_000_000


def append_reply(
    session: AsyncSession, pin_id: str, text: str, *,
    author_kind: Literal["local_agent"] | None, message_id: str | None = None,
    owner_project_id: str | None = None,
) -> CommentMessageRecord:
    message = CommentMessageRecord(
        id=message_id or new_id(), pin_id=pin_id,
        document=comment_document(
            text, owner_scope=(owner_project_id, pin_id) if owner_project_id is not None else None
        ),
        created_at=comment_time(), author_kind=author_kind,
    )
    session.add(message)
    return message


async def insert_pin(
    session: AsyncSession, project_id: str, data: CommentPinCreate, *, editor_authored: bool,
) -> tuple[CommentPinRecord, CommentMessageRecord]:
    if data.scene_object_id is not None:
        # Both callers already hold the project writer lock, so the object cannot
        # disappear between this project-scoped validation and the insert.
        object_id = await session.scalar(
            select(SceneObjectRecord.id).where(
                SceneObjectRecord.id == data.scene_object_id,
                SceneObjectRecord.project_id == project_id,
            )
        )
        if object_id is None:
            raise ReferenceConflictError("Comment scene object does not belong to this project")
    pin_id = new_id()
    pin = CommentPinRecord(
        id=pin_id,
        project_id=project_id,
        position=Vector3(*data.position),
        scene_object_id=data.scene_object_id,
    )
    session.add(pin)
    await session.flush()
    # Pin ID doubles as the stable initial message ID, including migrated pins.
    scope = (pin.project_id, pin.id) if editor_authored else None
    message = CommentMessageRecord(
        id=pin_id, pin_id=pin_id, created_at=comment_time(),
        document=comment_document(data.text, owner_scope=scope),
    )
    session.add(message)
    return pin, message


def initial_for(pin):
    return (CommentMessageRecord.id == pin.id) & (CommentMessageRecord.pin_id == pin.id)


async def initial_message(session: AsyncSession, pin: CommentPinRecord) -> CommentMessageRecord:
    message = await session.scalar(select(CommentMessageRecord).where(initial_for(pin)))
    assert message is not None, "Missing initial comment message"
    return message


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
    def __init__(self, repository: ProjectRepository):
        self.sessions = repository.session_factory

    async def list(self, project_id: str) -> tuple[list[CommentPin], int]:
        async with self.sessions() as session:
            # Join to read the pins and the matching project revision in one snapshot.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, CommentPinRecord, CommentMessageRecord)
                    .outerjoin(
                        CommentPinRecord,
                        (CommentPinRecord.project_id == ProjectRecord.id)
                        & CommentPinRecord.suspended_by_anchor_id.is_(None),
                    )
                    .outerjoin(CommentMessageRecord, initial_for(CommentPinRecord))
                    .where(ProjectRecord.id == project_id)
                    .order_by(CommentPinRecord.id)
                )
            ).all()
            if not rows:
                raise ProjectNotFoundError(project_id)
            return [to_pin(pin, note) for _, pin, note in rows if pin is not None], rows[0][0]

    async def create(
        self, project_id: str, expected: int, data: CommentPinCreate, *, editor_authored: bool,
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row, message = await insert_pin(
                session, project_id, data, editor_authored=editor_authored,
            )
        return to_pin(row, message), revision

    async def update(
        self, project_id: str, pin_id: str, expected: int, data: CommentPinUpdate
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await scoped_pin(session, project_id, pin_id)
            message = await initial_message(session, row)
            if message.text != data.text:
                message.replace_text(data.text)
                message.edited_at = comment_time()
        return to_pin(row, message), revision

    async def delete(self, project_id: str, pin_id: str, expected: int) -> int:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await scoped_pin(session, project_id, pin_id)
            await session.delete(row)
        return revision
