import time
from typing import Annotated

from pydantic import BaseModel, ConfigDict, FiniteFloat, StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import new_id
from camera_path.persistence.comment_threads import CommentFixRequestRecord, CommentMessageRecord
from camera_path.persistence.records import CommentPinRecord, ProjectRecord, Vector3
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.revisions import advance_project_revision

CommentText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)
]


class CommentPinUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: CommentText


class CommentPinCreate(CommentPinUpdate):
    position: tuple[FiniteFloat, FiniteFloat, FiniteFloat]


class CommentPin(CommentPinCreate):
    id: str


def to_pin(row: CommentPinRecord) -> CommentPin:
    return CommentPin(id=row.id, position=row.position.as_tuple(), text=row.text)


def comment_time() -> int:
    return time.time_ns() // 1_000_000


async def insert_pin(
    session: AsyncSession, project_id: str, data: CommentPinCreate
) -> tuple[CommentPinRecord, CommentMessageRecord]:
    pin_id = new_id()
    pin = CommentPinRecord(
        id=pin_id, project_id=project_id, position=Vector3(*data.position), text=data.text
    )
    session.add(pin)
    await session.flush()
    # Pin ID doubles as the stable initial message ID, including migrated pins.
    message = CommentMessageRecord(
        id=pin_id, pin_id=pin_id, text=data.text, kind="comment", created_at=comment_time()
    )
    session.add(message)
    return pin, message


async def scoped_pin(session: AsyncSession, project_id: str, pin_id: str) -> CommentPinRecord:
    row = await session.scalar(
        select(CommentPinRecord).where(
            CommentPinRecord.project_id == project_id, CommentPinRecord.id == pin_id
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
                    select(ProjectRecord.revision, CommentPinRecord)
                    .outerjoin(CommentPinRecord, CommentPinRecord.project_id == ProjectRecord.id)
                    .where(ProjectRecord.id == project_id)
                    .order_by(CommentPinRecord.id)
                )
            ).all()
            if not rows:
                raise ProjectNotFoundError(project_id)
            return [to_pin(pin) for _, pin in rows if pin is not None], rows[0][0]

    async def create(
        self, project_id: str, expected: int, data: CommentPinCreate
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row, _ = await insert_pin(session, project_id, data)
        return to_pin(row), revision

    async def update(
        self, project_id: str, pin_id: str, expected: int, data: CommentPinUpdate
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await scoped_pin(session, project_id, pin_id)
            if row.text != data.text:
                row.text = data.text
                message = await session.scalar(
                    select(CommentMessageRecord).where(CommentMessageRecord.id == pin_id)
                )
                assert message is not None, "Missing initial comment message"
                message.text = data.text
                message.edited_at = comment_time()
        return to_pin(row), revision

    async def delete(self, project_id: str, pin_id: str, expected: int) -> int:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await scoped_pin(session, project_id, pin_id)
            pending = await session.scalar(
                select(CommentFixRequestRecord.id)
                .join(
                    CommentMessageRecord,
                    CommentMessageRecord.id == CommentFixRequestRecord.message_id,
                )
                .where(
                    CommentMessageRecord.pin_id == pin_id,
                    CommentFixRequestRecord.status.in_(("queued", "claimed")),
                )
                .limit(1)
            )
            if pending is not None:
                raise ReferenceConflictError(
                    "Cannot delete a pin while a fix request is queued or claimed"
                )
            await session.delete(row)
        return revision
