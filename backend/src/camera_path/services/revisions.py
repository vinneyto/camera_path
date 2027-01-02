from collections.abc import Awaitable, Callable

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import ProjectRecord
from camera_path.repositories.exceptions import ProjectNotFoundError, RevisionConflictError
from camera_path.services.undo_manager import current_undo_manager

WriteAuthorization = Callable[[AsyncSession], Awaitable[None]]


async def lock_project_revision(session: AsyncSession, project_id: str) -> int | None:
    """Serialize short local writes without publishing a revision or holding a lock across I/O."""
    return await session.scalar(
        update(ProjectRecord)
        .where(ProjectRecord.id == project_id)
        .values(revision=ProjectRecord.revision)
        .returning(ProjectRecord.revision)
    )


def require_project_revision(expected: int | None, current: int) -> None:
    if expected is None:
        raise RevisionConflictError("expected project revision is required")
    if type(expected) is not int or expected < 0:
        raise RevisionConflictError("expected project revision must be a non-negative integer")
    if expected != current:
        raise RevisionConflictError(f"expected revision {expected}, current revision is {current}")


async def check_project_revision(session: AsyncSession, project_id: str, expected: int) -> None:
    current = await session.scalar(
        select(ProjectRecord.revision).where(ProjectRecord.id == project_id)
    )
    if current is None:
        raise ProjectNotFoundError(project_id)
    require_project_revision(expected, current)


async def advance_project_revision(session: AsyncSession, project_id: str, expected: int) -> int:
    changed = await session.execute(
        update(ProjectRecord)
        .where(ProjectRecord.id == project_id, ProjectRecord.revision == expected)
        .values(revision=expected + 1)
    )
    if changed.rowcount != 1:
        current = await session.scalar(
            select(ProjectRecord.revision).where(ProjectRecord.id == project_id)
        )
        if current is None:
            raise ProjectNotFoundError(project_id)
        raise RevisionConflictError(f"expected revision {expected}, current revision is {current}")
    revision = expected + 1
    if manager := current_undo_manager.get():
        await manager.begin(session, project_id, revision)
    return revision
