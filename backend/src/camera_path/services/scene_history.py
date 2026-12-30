from __future__ import annotations

from copy import deepcopy
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import OBJECT_EFFECT_FIELDS
from camera_path.persistence.comment_scene_diff import SceneProposalRecord
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import CommentPinRecord, ProjectRecord
from camera_path.persistence.scene_edit_history import SceneEditHistoryRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.exceptions import ProjectNotFoundError, RevisionConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.api_keys import require_destructive_permission
from camera_path.services.comment_events import CommentEvent
from camera_path.services.revisions import (
    advance_project_revision,
    lock_project_revision,
    require_project_revision,
)
from camera_path.services.scene_history_operations import (
    RESOURCES,
    Row,
    SceneRowOperation,
    read_scene_rows,
    update_value,
)
from camera_path.trajectory import validate_project

Direction = Literal["undo", "redo"]


class SceneHistoryEntry(BaseModel):
    id: int
    label: str


class SceneHistory(BaseModel):
    revision: int
    undo: list[SceneHistoryEntry]
    redo: list[SceneHistoryEntry]


class SceneHistoryService:
    def __init__(self, repository: ProjectRepository, comment_events) -> None:
        self.repository = repository
        self.comment_events = comment_events

    @staticmethod
    def _entries(project_id: str, user_id: str):
        return select(SceneEditHistoryRecord).where(
            SceneEditHistoryRecord.project_id == project_id,
            SceneEditHistoryRecord.user_id == user_id,
        )

    @staticmethod
    async def _read(session: AsyncSession, project_id: str, user_id: str) -> SceneHistory:
        history = SceneEditHistoryRecord.__table__
        project = ProjectRecord.__table__
        rows = (
            await session.execute(
                select(project.c.revision, history.c.revision, history.c.label, history.c.undone)
                .select_from(
                    project.outerjoin(
                        history,
                        (history.c.project_id == project.c.id) & (history.c.user_id == user_id),
                    )
                )
                .where(project.c.id == project_id)
                .order_by(history.c.revision.desc())
            )
        ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        undo = []
        redo = []
        for _, entry_id, label, undone in rows:
            if entry_id is not None:
                (redo if undone else undo).append(SceneHistoryEntry(id=entry_id, label=label))
        return SceneHistory(revision=rows[0][0], undo=undo, redo=list(reversed(redo)))

    async def list(self, project_id: str, user_id: str) -> SceneHistory:
        async with self.repository.session_factory() as session:
            return await self._read(session, project_id, user_id)

    async def apply(
        self,
        project_id: str,
        user_id: str,
        expected_revision: int,
        entry_id: int,
        direction: Direction,
        *,
        destructive: bool,
        editor: bool,
    ) -> SceneHistory:
        undo = direction == "undo"
        try:
            async with self.repository.session_factory.begin() as session:
                revision = await lock_project_revision(session, project_id)
                if revision is None:
                    raise ProjectNotFoundError(project_id)
                require_project_revision(expected_revision, revision)
                order = SceneEditHistoryRecord.revision
                entry = await session.scalar(
                    self._entries(project_id, user_id)
                    .where(SceneEditHistoryRecord.undone.is_(not undo))
                    .order_by(order.desc() if undo else order.asc())
                    .limit(1)
                )
                if entry is None or entry.revision != entry_id:
                    raise RevisionConflictError("The history head has changed")
                operations = [
                    SceneRowOperation.model_validate(operation) for operation in entry.operations
                ]
                if any(
                    operation.values(undo)[1] is None or operation.table == "project_timelines"
                    for operation in operations
                ):
                    require_destructive_permission(destructive)
                proposal_ids = {
                    operation.key[0]
                    for operation in operations
                    if operation.table == SceneProposalRecord.__tablename__
                }
                if proposal_ids and not editor:
                    raise HTTPException(
                        403, "Replaying an applied proposal requires an editor session"
                    )
                affected_pins = (
                    set(
                        await session.scalars(
                            select(CommentPinRecord.id).where(
                                CommentPinRecord.project_id == project_id,
                                CommentPinRecord.suspended_by_anchor_id.is_(None),
                                CommentPinRecord.proposal_id.in_(proposal_ids),
                            )
                        )
                    )
                    if proposal_ids
                    else set()
                )
                if proposal_ids and not affected_pins:
                    raise RevisionConflictError(
                        "The applied proposal no longer has a linked comment"
                    )
                affected_pins.update(
                    operation.key[0]
                    for operation in operations
                    if operation.table == CommentPinRecord.__tablename__
                )
                await self._replay(session, project_id, operations, undo)
                entry.undone = undo
                await session.flush()
                await advance_project_revision(session, project_id, revision)
                result = await self._read(session, project_id, user_id)
            self.comment_events.publish_committed(
                *(
                    CommentEvent.comment("updated", project_id, pin_id)
                    for pin_id in sorted(affected_pins)
                )
            )
            return result
        except (IntegrityError, KeyError, ValueError) as error:
            raise RevisionConflictError(
                "This edit is no longer safe to replay against the current scene"
            ) from error

    async def _replay(
        self,
        session: AsyncSession,
        project_id: str,
        operations: list[SceneRowOperation],
        undo: bool,
    ) -> None:
        scene = await session.run_sync(read_scene_rows, project_id)
        projected = deepcopy(scene)
        plans: list[tuple[SceneRowOperation, Row | None]] = []
        for operation in operations:
            expected, desired = operation.values(undo)
            rows = projected[operation.table]
            current = rows.get(operation.key)
            if expected is None or desired is None:
                if current != expected:
                    raise RevisionConflictError("A scene entity in this edit has been changed")
                if desired is None:
                    del rows[operation.key]
                else:
                    rows[operation.key] = desired
                plans.append((operation, desired))
            else:
                if current is None:
                    raise RevisionConflictError("A scene entity in this edit no longer exists")
                changes = {
                    field: update_value(current[field], value, desired[field])
                    for field, value in expected.items()
                }
                current.update(changes)
                plans.append((operation, changes))

        for name, resource in RESOURCES.items():
            if resource.order is None:
                continue
            values = sorted(row[resource.order] for row in projected[name].values())
            if values != list(range(len(values))):
                raise RevisionConflictError("Another edit changed the order of scene entities")

        # Park modified sort positions until every final slot is free. Parent rows
        # are inserted before dependents and deleted after their dependents.
        for operation, target in plans:
            resource = RESOURCES[operation.table]
            order = resource.order
            old = scene[operation.table].get(operation.key)
            if order is not None and old is not None and (target is None or order in target):
                await session.execute(
                    resource.table.update()
                    .where(resource.identity(operation.key))
                    .values({order: -old[order] - 1})
                )

        for operation, target in plans:
            if target is not None and operation.values(undo)[0] is None:
                await session.execute(RESOURCES[operation.table].table.insert().values(target))

        for operation, target in plans:
            if target is not None and operation.values(undo)[0] is not None:
                resource = RESOURCES[operation.table]
                await session.execute(
                    resource.table.update().where(resource.identity(operation.key)).values(target)
                )

        for operation, target in reversed(plans):
            if target is None:
                resource = RESOURCES[operation.table]
                await session.execute(
                    resource.table.delete().where(resource.identity(operation.key))
                )

        if projected != await session.run_sync(read_scene_rows, project_id):
            raise RevisionConflictError(
                "Replay would change an unrelated scene entity or reference"
            )
        if any(operation.table == "scene_objects" for operation in operations):
            objects = await SceneObjectRepository._list(session, project_id)
            if sum(object_.is_skybox for object_ in objects) > 1:
                raise RevisionConflictError("The project already has a skybox")
            for object_ in objects:
                SceneObjectRepository._validate_parent(objects, object_.id, object_.parent_id)
                if object_.light is not None:
                    SceneObjectRepository._validate_light_transform(
                        objects, object_.light, object_.parent_id, {}
                    )
            await refresh_project_bbox(session, project_id)
        project = await self.repository._load(session, project_id, include_chat=False)
        validate_project(project)
        if project.timeline:
            timeline = project.timeline
            if timeline.stale_visibility_targets(project.visibility_target_kinds) - set(
                timeline.retired_visibility_target_ids
            ):
                raise RevisionConflictError("A visibility track has lost its scene target")
            for field in OBJECT_EFFECT_FIELDS:
                if timeline.stale_effect_targets(field, project.effect_target_kinds) - set(
                    timeline.retired_effect_target_ids.get(field, [])
                ):
                    raise RevisionConflictError("An effect track has lost its scene target")
