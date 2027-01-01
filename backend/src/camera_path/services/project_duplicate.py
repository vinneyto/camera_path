"""Atomic duplication of a saved project, independent of source writes and history."""

from sqlalchemy import select, text

from camera_path.models.common import new_id
from camera_path.models.project import PROJECT_NAME_MAX_LENGTH, ProjectDuplicate, ProjectMetadata
from camera_path.persistence.records import ProjectDuplicateReceipt, ProjectRecord
from camera_path.repositories.exceptions import (
    ProjectNotFoundError,
    ReferenceConflictError,
    RevisionConflictError,
)
from camera_path.repositories.project import ProjectRepository
from camera_path.repositories.project_duplicate import copy_saved_project

COPY_SUFFIX = " (copy)"


async def duplicate_project(
    repository: ProjectRepository,
    source_id: str,
    expected_revision: int,
    actor_id: str,
    data: ProjectDuplicate,
) -> ProjectMetadata:
    await repository.initialize()
    async with repository.session_factory.begin() as session:
        # Serialize first attempts, replays, and other SQLite writers before any
        # reads. Unlike a normal project write this must not bump the source.
        await session.execute(text("BEGIN IMMEDIATE"))
        key = (source_id, actor_id, str(data.request_id))
        receipt = await session.get(ProjectDuplicateReceipt, key)
        if receipt is not None:
            if (receipt.source_revision, receipt.requested_name) != (expected_revision, data.name):
                raise ReferenceConflictError(
                    "This duplication request ID was used with different details"
                )
            if receipt.copy_id is None:
                raise ReferenceConflictError("The project created by this request was deleted")
            return await repository.read_metadata(session, receipt.copy_id)

        projects = ProjectRecord.__table__
        source = (
            (await session.execute(select(projects).where(projects.c.id == source_id)))
            .mappings()
            .one_or_none()
        )
        if source is None:
            raise ProjectNotFoundError(source_id)
        if source.revision != expected_revision:
            raise RevisionConflictError(
                f"expected revision {expected_revision}, current revision is {source.revision}"
            )
        name = data.name or source.name[: PROJECT_NAME_MAX_LENGTH - len(COPY_SUFFIX)] + COPY_SUFFIX
        copy_id = new_id()
        await copy_saved_project(session, source, copy_id, name)
        session.add(
            ProjectDuplicateReceipt(
                source_id=source_id,
                actor_id=actor_id,
                request_id=str(data.request_id),
                source_revision=expected_revision,
                requested_name=data.name,
                copy_id=copy_id,
            )
        )
        await session.flush()
        return await repository.read_metadata(session, copy_id)
