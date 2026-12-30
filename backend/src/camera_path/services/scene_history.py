from __future__ import annotations

from collections.abc import Awaitable, Callable
from copy import deepcopy
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import OBJECT_EFFECT_FIELDS, StoredProjectTimeline
from camera_path.persistence.comment_scene_diff import SceneProposalRecord
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import (
    CommentPinRecord,
    ProjectRecord,
    ProjectTimelineRecord,
    SceneObjectRecord,
    ScenePointRecord,
)
from camera_path.persistence.scene_edit_history import SceneEditHistoryRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.exceptions import ProjectNotFoundError, RevisionConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.api_keys import AgentKeyPrincipal, require_destructive_permission
from camera_path.services.auth import EditorPrincipal
from camera_path.services.comment_events import CommentEvent
from camera_path.services.comment_scene_diffs import CommentSceneDiffs
from camera_path.services.revisions import (
    advance_project_revision,
    lock_project_revision,
    require_project_revision,
)
from camera_path.services.scene_history_operations import (
    RESOURCES,
    Row,
    SceneRowOperation,
    placement_basis,
    read_scene_rows,
    update_value,
    validate_replay_parents,
)
from camera_path.services.timeline_removals import removes_timeline_content
from camera_path.services.trajectory import (
    validate_seconds_point_references,
    validate_trajectory_references,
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
    def __init__(
        self, repository: ProjectRepository, comment_events, proposals: CommentSceneDiffs
    ) -> None:
        self.repository = repository
        self.comment_events = comment_events
        self.proposals = proposals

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
        authorize: Callable[[AsyncSession], Awaitable[AgentKeyPrincipal | EditorPrincipal]],
    ) -> SceneHistory:
        undo = direction == "undo"
        try:
            async with self.repository.session_factory.begin() as session:
                revision = await lock_project_revision(session, project_id)
                if revision is None:
                    raise ProjectNotFoundError(project_id)
                # This same database transaction holds the writer lock; a separate
                # auth session could see a different credential/grant snapshot.
                actor = await authorize(session)
                if actor.user_id != user_id:
                    raise HTTPException(401, "The editor session is no longer active")
                editor = isinstance(actor, EditorPrincipal)
                destructive = not isinstance(actor, AgentKeyPrincipal) or actor.allow_destructive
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
                if any(operation.values(undo)[1] is None for operation in operations):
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
                    await self._replay(
                        session, project_id, operations, undo, destructive=destructive
                    )
                )
                if undo and proposal_ids:
                    restored_scene = await session.run_sync(read_scene_rows, project_id)
                    for operation in operations:
                        if operation.table != SceneProposalRecord.__tablename__:
                            continue
                        row = await session.get(SceneProposalRecord, operation.key[0])
                        assert row is not None and operation.before is not None
                        if isinstance(row.operations, dict) and "projection" in row.operations:
                            await self.proposals.restore_history_projection(
                                session,
                                row,
                                same_placements=operation.placement_basis
                                == placement_basis(restored_scene),
                            )
                            # Redo compares against the exact draft made visible by Undo.
                            operation.before["operations"] = row.operations
                    entry.operations = [
                        operation.model_dump(mode="json") for operation in operations
                    ]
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
        *,
        destructive: bool,
    ) -> set[str]:
        scene = await session.run_sync(read_scene_rows, project_id)
        projected = deepcopy(scene)
        plans: dict[tuple[str, tuple], Row | None] = {}
        order_sizes: dict[str, tuple[int, int]] = {}
        affected_pins = set()
        for operation in operations:
            expected, desired = operation.values(undo)
            name, key = operation.table, operation.key
            rows = projected[name]
            current = rows.get(key)
            if name == CommentPinRecord.__tablename__:
                if current is None:
                    continue  # Detachment is reversible; independent thread deletion is not.
                affected_pins.add(key[0])
            if name == SceneObjectRecord.__tablename__ and (
                (current is not None and not current["incarnation"])
                or (expected is not None and not expected.get("incarnation"))
                or (desired is not None and not desired.get("incarnation"))
            ):
                raise RevisionConflictError("The placement lifetime is unknown")
            if operation.order_sizes is not None:
                order_sizes[name] = operation.order_sizes
            new_lifetime = (
                name == SceneObjectRecord.__tablename__
                and expected is not None
                and desired is not None
                and expected["incarnation"] != desired["incarnation"]
            )
            if expected is None or desired is None or new_lifetime:
                if current != expected:
                    raise RevisionConflictError("A scene entity in this edit has been changed")
                if desired is None:
                    del rows[key]
                else:
                    rows[key] = dict(desired)
                plans[name, key] = desired
            else:
                if current is None:
                    raise RevisionConflictError("A scene entity in this edit no longer exists")
                changes = {
                    field: update_value(current[field], value, desired[field])
                    for field, value in expected.items()
                }
                current.update(changes)
                plans[name, key] = changes

        validate_replay_parents(operations, scene, projected, undo=undo)

        for name, resource in RESOURCES.items():
            order = resource.order
            if order is None:
                continue
            if sizes := order_sizes.get(name):
                original, target = reversed(sizes) if undo else sizes
                # The original edit cannot own rows appended past its whole input.
                # Move that tail as a unit in either direction without changing order.
                for key, row in projected[name].items():
                    if (name, key) not in plans and row[order] >= original and target != original:
                        row[order] += target - original
                        plans[name, key] = {order: row[order]}
            values = sorted(row[order] for row in projected[name].values())
            if values != list(range(len(values))):
                raise RevisionConflictError("Another edit changed the order of scene entities")

        timeline_table = ProjectTimelineRecord.__tablename__
        timeline_key = (project_id,)
        before_timeline = scene[timeline_table].get(timeline_key)
        after_timeline = projected[timeline_table].get(timeline_key)
        if after_timeline and before_timeline != after_timeline:
            previous = (
                StoredProjectTimeline.from_storage(before_timeline["data"])
                if before_timeline is not None
                else None
            )
            updated = StoredProjectTimeline.from_storage(after_timeline["data"])
            if previous is not None and removes_timeline_content(previous, updated):
                require_destructive_permission(destructive)
            validate_seconds_point_references(
                previous,
                updated,
                {row["id"] for row in projected[ScenePointRecord.__tablename__].values()},
            )

        # Replays may restore a timeline key or remove one of its curves.
        before_curves = scene[ProjectRecord.__tablename__][timeline_key]["trajectory_objects"] or []
        after_curves = (
            projected[ProjectRecord.__tablename__][timeline_key]["trajectory_objects"] or []
        )
        before_ids = {curve["id"] for curve in before_curves}
        after_ids = {curve["id"] for curve in after_curves}
        if before_ids - after_ids:
            require_destructive_permission(destructive)
        if after_timeline:
            validate_trajectory_references(
                StoredProjectTimeline.from_storage(after_timeline["data"]), after_ids
            )

        # Park modified sort positions until every final slot is free. Parent rows
        # are inserted before dependents and deleted after their dependents.
        for (name, key), target in plans.items():
            resource = RESOURCES[name]
            order = resource.order
            old = scene[name].get(key)
            if order is not None and old is not None and (target is None or order in target):
                await session.execute(
                    resource.table.update()
                    .where(resource.identity(key))
                    .values({order: -old[order] - 1})
                )

        for (name, key), target in plans.items():
            if target is not None and key not in scene[name]:
                await session.execute(RESOURCES[name].table.insert().values(target))

        for (name, key), target in plans.items():
            if target is not None and key in scene[name]:
                resource = RESOURCES[name]
                await session.execute(
                    resource.table.update().where(resource.identity(key)).values(target)
                )

        for (name, key), target in reversed(plans.items()):
            if target is None:
                resource = RESOURCES[name]
                await session.execute(resource.table.delete().where(resource.identity(key)))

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
        return affected_pins
