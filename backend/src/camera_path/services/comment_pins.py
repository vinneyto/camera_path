from typing import Annotated

from pydantic import BaseModel, ConfigDict, FiniteFloat, StringConstraints
from sqlalchemy import select

from camera_path.models import new_id
from camera_path.persistence.records import CommentPinRecord, ProjectRecord, Vector3
from camera_path.repositories import ProjectNotFoundError, ProjectRepository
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
        row = CommentPinRecord(
            id=new_id(), project_id=project_id, position=Vector3(*data.position), text=data.text
        )
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            session.add(row)
        return to_pin(row), revision

    async def update(
        self, project_id: str, pin_id: str, expected: int, data: CommentPinUpdate
    ) -> tuple[CommentPin, int]:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await session.scalar(
                select(CommentPinRecord).where(
                    CommentPinRecord.project_id == project_id, CommentPinRecord.id == pin_id
                )
            )
            if row is None:
                raise KeyError(pin_id)
            row.text = data.text
        return to_pin(row), revision

    async def delete(self, project_id: str, pin_id: str, expected: int) -> int:
        async with self.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            row = await session.scalar(
                select(CommentPinRecord).where(
                    CommentPinRecord.project_id == project_id, CommentPinRecord.id == pin_id
                )
            )
            if row is None:
                raise KeyError(pin_id)
            await session.delete(row)
        return revision
