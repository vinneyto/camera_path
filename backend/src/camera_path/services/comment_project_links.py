"""Resolve message links through the normal project metadata read scope."""

from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_threads import CommentProjectLinkRecord
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.exceptions import ReferenceConflictError


class CommentProjectLink(BaseModel):
    project_id: str
    name: str


def readable_comment_project_links():
    readable = ProjectRepository.readable_project_names().subquery()
    return select(
        CommentProjectLinkRecord.message_id,
        readable.c.id.label("project_id"),
        readable.c.name,
    ).join(readable, readable.c.id == CommentProjectLinkRecord.project_id)


async def comment_project_link(session: AsyncSession, message_id: str) -> CommentProjectLink | None:
    row = (
        await session.execute(
            readable_comment_project_links().where(
                CommentProjectLinkRecord.message_id == message_id
            )
        )
    ).one_or_none()
    return CommentProjectLink(project_id=row.project_id, name=row.name) if row else None


async def require_linkable_project(
    session: AsyncSession, source_id: str, target_id: str
) -> CommentProjectLink:
    row = (
        await session.execute(
            ProjectRepository.readable_project_names().where(
                ProjectRecord.id == target_id, ProjectRecord.id != source_id
            )
        )
    ).one_or_none()
    if row is None:
        raise ReferenceConflictError("Linked project is unavailable")
    return CommentProjectLink(project_id=row.id, name=row.name)
