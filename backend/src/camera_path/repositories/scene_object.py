from __future__ import annotations

from collections.abc import Sequence
from uuid import uuid4

from sqlalchemy import Select, delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm.attributes import flag_modified

from camera_path.models import OBJECT_EFFECT_FIELDS, StoredProjectTimeline, VisibilityTargetKind
from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import (
    AreaMeasurementRecord,
    CommentPinRecord,
    DistanceMeasurementRecord,
    LibraryAssetFileRecord,
    ProjectRecord,
    ProjectTimelineRecord,
    SceneObjectRecord,
    SceneTextLabelRecord,
)
from camera_path.repositories.exceptions import ProjectNotFoundError, ReferenceConflictError
from camera_path.scene_group_planner import (
    PlacementMove,
    SceneGroupNode,
    plan_group,
    plan_ungroup,
)
from camera_path.scene_transforms import affine_array

_TRS_FIELDS = {"position", "quaternion", "scale"}
_TRANSFORM_FIELDS = _TRS_FIELDS | {"local_matrix"}


class SceneObjectRepository:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    @staticmethod
    async def visibility_target_kinds(
        session: AsyncSession, project_id: str, target_ids: set[str]
    ) -> dict[str, VisibilityTargetKind]:
        if not target_ids:
            return {}
        rows = await session.execute(
            select(
                SceneObjectRecord.id,
                SceneObjectRecord.is_group,
                SceneObjectRecord.light,
                SceneObjectRecord.is_skybox,
            ).where(
                SceneObjectRecord.project_id == project_id,
                SceneObjectRecord.id.in_(target_ids),
            )
        )
        kinds: dict[str, VisibilityTargetKind] = {}
        for id_, group, light, skybox in rows:
            kinds[id_] = (
                "group" if group else "light" if light else "skybox" if skybox else "placement"
            )
        resources = (
            ("text_label", SceneTextLabelRecord),
            ("distance_measurement", DistanceMeasurementRecord),
            ("area_measurement", AreaMeasurementRecord),
        )
        for kind, record in resources:
            prefix = f"{kind}:"
            requested = {key[len(prefix) :] for key in target_ids if key.startswith(prefix)}
            if not requested:
                continue
            ids = await session.scalars(
                select(record.id).where(record.project_id == project_id, record.id.in_(requested))
            )
            for id_ in ids:
                kinds[prefix + id_] = kind
        return kinds

    @staticmethod
    async def effect_target_kinds(
        session: AsyncSession, project_id: str, target_ids: set[str]
    ) -> dict[str, str]:
        if not target_ids:
            return {}
        rows = await session.execute(
            select(
                SceneObjectRecord.id,
                SceneObjectRecord.is_group,
                SceneObjectRecord.primitive,
                LibraryAssetFileRecord.format,
            )
            .outerjoin(
                LibraryAssetFileRecord,
                (LibraryAssetFileRecord.asset_id == SceneObjectRecord.library_asset_id)
                & (LibraryAssetFileRecord.id == SceneObjectRecord.library_asset_file_id),
            )
            .where(
                SceneObjectRecord.project_id == project_id,
                SceneObjectRecord.id.in_(target_ids),
                SceneObjectRecord.light.is_(None),
                SceneObjectRecord.is_skybox.is_(False),
            )
        )
        effect_kinds = {
            id_: "group" if group else "mesh" if primitive or format_ == "glb" else "placement"
            for id_, group, primitive, format_ in rows
        }
        annotations = {key for key in target_ids if ":" in key}
        effect_kinds.update(
            await SceneObjectRepository.visibility_target_kinds(session, project_id, annotations)
        )
        return effect_kinds

    @staticmethod
    async def retire_timeline_targets(
        session: AsyncSession, project_id: str, removed_ids: set[str] | None = None
    ) -> None:
        # Retain exact authored keys for repair. Never bind a track for a removed
        # placement to a new placement that later takes the same public ID.
        record = await session.get(ProjectTimelineRecord, project_id)
        if record is None:
            return
        timeline = StoredProjectTimeline.model_validate(record.data)
        if timeline.model_extra:
            raise ReferenceConflictError(
                "This timeline requires a newer Camera Path API to remove scene targets"
            )
        retired = set(timeline.retired_visibility_target_ids)
        retired.update(
            track.target.key
            for track in timeline.visibility_tracks
            if removed_ids is None or track.target.key in removed_ids
        )
        changed = len(retired) != len(timeline.retired_visibility_target_ids)
        if changed:
            timeline.retired_visibility_target_ids = sorted(retired)
        for field in OBJECT_EFFECT_FIELDS:
            prior = set(timeline.retired_effect_target_ids.get(field, []))
            effect_retired = prior | {
                track.target.key
                for track in getattr(timeline, field)
                if removed_ids is None or track.target.key in removed_ids
            }
            if effect_retired != prior:
                timeline.retired_effect_target_ids[field] = sorted(effect_retired)
                changed = True
        if changed:
            record.data = timeline.model_dump(mode="json")

    async def list(self, project_id: str) -> tuple[list[SceneObjectRecord], int]:
        async with self.sessions() as session:
            # A single read keeps the scene and its revision in the same SQLite snapshot.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, SceneObjectRecord)
                    .outerjoin(SceneObjectRecord, SceneObjectRecord.project_id == ProjectRecord.id)
                    .where(ProjectRecord.id == project_id)
                    .order_by(SceneObjectRecord.sort_order)
                )
            ).all()
            if not rows:
                raise ProjectNotFoundError(project_id)
            return [record for _, record in rows if record is not None], rows[0][0]

    @staticmethod
    async def _list(session: AsyncSession, project_id: str) -> list[SceneObjectRecord]:
        return list(
            (
                await session.scalars(
                    select(SceneObjectRecord)
                    .where(SceneObjectRecord.project_id == project_id)
                    .order_by(SceneObjectRecord.sort_order)
                )
            ).all()
        )

    @staticmethod
    def _validate_parent(objects: list[SceneObjectRecord], object_id: str, parent_id: str | None):
        by_id = {item.id: item for item in objects}
        seen = {object_id}
        while parent_id is not None:
            if parent_id in seen:
                raise ValueError("Scene hierarchy cannot contain a cycle")
            parent = by_id.get(parent_id)
            if parent is None:
                raise KeyError("Parent scene object not found in this project")
            if parent.light is not None:
                raise ValueError("Lights cannot be parents of scene objects")
            if parent.is_skybox:
                raise ValueError("A skybox cannot have child objects")
            seen.add(parent_id)
            parent_id = parent.parent_id

    @staticmethod
    def _set_transform(record: SceneObjectRecord, values: dict):
        if "local_matrix" in values:
            if values.keys() & _TRS_FIELDS:
                raise ValueError("Specify local_matrix or legacy TRS fields, not both")
            matrix = values["local_matrix"]
            affine_array(matrix)
            record.local_matrix = list(matrix)
            flag_modified(record, "local_matrix")
            values = {"position": matrix[12:15]}
        elif record.local_matrix is not None and values.keys() & _TRS_FIELDS:
            raise ValueError("Use local_matrix to update a matrix-backed scene object")
        for field, axes in (("position", "xyz"), ("quaternion", "xyzw"), ("scale", "xyz")):
            if field in values:
                for axis, value in zip(axes, values[field], strict=True):
                    setattr(record, f"{field}_{axis}", value)

    @staticmethod
    def _validate_light_transform(objects, light, parent_id, values):
        if light["type"] != "point":
            if parent_id is not None or values.keys() & _TRANSFORM_FIELDS:
                raise ValueError("Ambient and directional lights are untransformed root objects")
        else:
            if values.keys() & {"quaternion", "scale"}:
                raise ValueError("Point lights use a position, not a legacy rotation or scale")
            if parent_id is not None:
                parent = next((item for item in objects if item.id == parent_id), None)
                if parent is None:
                    raise KeyError("Parent scene object not found in this project")
                if not parent.is_group:
                    raise ValueError("Point lights can only be parented directly to scene groups")

    @staticmethod
    def _group_nodes(objects: list[SceneObjectRecord]) -> list[SceneGroupNode]:
        return [
            SceneGroupNode(
                id=record.id,
                parent_id=record.parent_id,
                position=(record.position_x, record.position_y, record.position_z),
                quaternion=(
                    record.quaternion_x,
                    record.quaternion_y,
                    record.quaternion_z,
                    record.quaternion_w,
                ),
                scale=(record.scale_x, record.scale_y, record.scale_z),
                local_matrix=record.local_matrix,
                visible=record.visible,
                group=record.is_group,
                spatial=not record.is_skybox
                and (record.light is None or record.light["type"] == "point"),
                can_parent=not record.is_skybox and record.light is None,
            )
            for record in objects
        ]

    def _move_members(self, objects, moves: tuple[PlacementMove, ...], parent_id: str | None):
        by_id = {record.id: record for record in objects}
        for move in moves:
            record = by_id[move.object_id]
            record.parent_id = parent_id
            record.visible = move.visible
            self._set_transform(
                record,
                {"position": move.position}
                if move.local_matrix is None
                else {"local_matrix": move.local_matrix},
            )

    async def group(
        self,
        session: AsyncSession,
        project_id: str,
        object_ids: Sequence[str],
        *,
        group_id: str | None = None,
        name: str = "Group",
        refresh_bounds: bool = True,
    ) -> SceneObjectRecord:
        """Apply one plan inside the caller's project write transaction/revision fence."""
        objects = await self._list(session, project_id)
        plan = plan_group(self._group_nodes(objects), object_ids)
        if group_id is not None and await session.get(SceneObjectRecord, group_id) is not None:
            raise ReferenceConflictError("Scene object ID is already in use")
        record = await self._insert(
            session,
            project_id,
            "Group",
            len(objects),
            {"position": plan.position},
            id=group_id or str(uuid4()),
            name=name,
            parent_id=plan.parent_id,
            is_group=True,
            visible=True,
        )
        self._move_members(objects, plan.members, record.id)
        if refresh_bounds:
            await refresh_project_bbox(session, project_id)
        else:
            await session.flush()
        return record

    async def ungroup(
        self,
        session: AsyncSession,
        project_id: str,
        group_id: str,
        *,
        refresh_bounds: bool = True,
    ) -> list[str]:
        """Apply inside the caller's transaction; return active pins detached from the group."""
        objects = await self._list(session, project_id)
        plan = plan_ungroup(self._group_nodes(objects), group_id)
        self._move_members(objects, plan.members, plan.parent_id)
        await session.flush()
        return await self.remove(session, project_id, group_id, refresh_bounds=refresh_bounds)

    async def add(
        self,
        session: AsyncSession,
        project_id: str,
        asset_id: str | None,
        file_id: str | None,
        asset_name: str,
        parent_id: str | None,
        transform: dict,
        primitive: str | None = None,
        *,
        light: dict | None = None,
        skybox: bool = False,
        placement_id: str | None = None,
        name: str | None = None,
        visible: bool = True,
        refresh_bounds: bool = True,
    ) -> SceneObjectRecord:
        objects = await self._list(session, project_id)
        if skybox and any(item.is_skybox for item in objects):
            raise ReferenceConflictError("This project already has a skybox")
        object_id = placement_id or str(uuid4())
        self._validate_parent(objects, object_id, parent_id)
        if light is not None:
            if light["type"] != "point" and tuple(transform.get("position", ())) == (0, 0, 0):
                # Legacy proposal creation supplies the default origin for global lights.
                transform = {key: value for key, value in transform.items() if key != "position"}
            self._validate_light_transform(objects, light, parent_id, transform)
        record = await self._insert(
            session,
            project_id,
            asset_name,
            len(objects),
            transform,
            id=object_id,
            name=name,
            library_asset_id=asset_id,
            library_asset_file_id=file_id,
            primitive=primitive,
            light=light,
            parent_id=parent_id,
            visible=visible,
        )
        if refresh_bounds and light is None:
            await refresh_project_bbox(session, project_id)
        else:
            await session.flush()
        return record

    async def _insert(
        self,
        session: AsyncSession,
        project_id: str,
        default_name: str,
        sort_order: int,
        transform: dict,
        *,
        name: str | None,
        **fields,
    ) -> SceneObjectRecord:
        # Allocate in the same transaction as creation. Deletion/reordering never rewinds it.
        number = await session.scalar(
            update(ProjectRecord)
            .where(ProjectRecord.id == project_id)
            .values(scene_object_sequence=ProjectRecord.scene_object_sequence + 1)
            .returning(ProjectRecord.scene_object_sequence)
        )
        if number is None:
            raise ProjectNotFoundError(project_id)
        record = SceneObjectRecord(
            name=name if name is not None else f"{default_name} {number:02d}",
            project_id=project_id,
            sort_order=sort_order,
            **fields,
        )
        self._set_transform(record, transform)
        session.add(record)
        return record

    async def update(
        self,
        session: AsyncSession,
        project_id: str,
        object_id: str,
        values: dict,
        *,
        replacement: tuple[str, str] | None = None,
        replace_model_asset: bool = False,
        refresh_bounds: bool = True,
    ) -> SceneObjectRecord:
        objects = await self._list(session, project_id)
        record = next((item for item in objects if item.id == object_id), None)
        if record is None:
            raise KeyError("Scene object not found")
        if "light" in values and (
            record.light is None or record.light["type"] != values["light"]["type"]
        ):
            raise ValueError("Light settings must match the existing scene light type")
        if record.light is not None:
            parent = values.get("parent_id")
            self._validate_light_transform(
                objects, record.light, parent if parent != record.parent_id else None, values
            )
        if record.is_skybox and values.keys() & (_TRANSFORM_FIELDS | {"parent_id"}):
            raise ValueError("A skybox cannot have a parent or transform")
        if "parent_id" in values:
            self._validate_parent(objects, object_id, values["parent_id"])
            record.parent_id = values["parent_id"]
        if "sort_order" in values:
            order = values["sort_order"]
            if order >= len(objects):
                raise ValueError("Scene object sort_order is out of range")
            objects.remove(record)
            objects.insert(order, record)
            await self._reorder(session, project_id, objects)
            await session.refresh(record)
        if "visible" in values:
            record.visible = values["visible"]
        if "name" in values:
            record.name = values["name"]
        if "light" in values:
            record.light = values["light"]
        if replacement is not None:
            if record.library_asset_id is None:
                raise ValueError("Only Library placements can replace their Library asset")
            if bool(record.is_skybox) == replace_model_asset:
                raise ValueError("Replacement must match the existing Library placement kind")
            record.library_asset_id, record.library_asset_file_id = replacement
        self._set_transform(record, values)
        if (
            refresh_bounds
            and record.light is None
            and (
                values.keys() & (_TRANSFORM_FIELDS | {"parent_id"})
                or (replacement is not None and not record.is_skybox)
            )
        ):
            await refresh_project_bbox(session, project_id)
        return record

    @staticmethod
    async def _referencing_comments(
        session: AsyncSession, project_id: str, object_ids: set[str] | Select[tuple[str]]
    ) -> list[str]:
        return list(
            await session.scalars(
                select(CommentPinRecord.id)
                .where(
                    CommentPinRecord.project_id == project_id,
                    CommentPinRecord.scene_object_id.in_(object_ids),
                    CommentPinRecord.suspended_by_anchor_id.is_(None),
                )
                .order_by(CommentPinRecord.id)
            )
        )

    async def remove(
        self, session: AsyncSession, project_id: str, object_id: str, *, refresh_bounds: bool = True
    ) -> list[str]:
        objects = await self._list(session, project_id)
        record = next((item for item in objects if item.id == object_id), None)
        if record is None:
            raise KeyError("Scene object not found")
        if any(item.parent_id == object_id for item in objects):
            raise ReferenceConflictError("Move or remove the object's children before deleting it")
        # The FK clears this association on deletion; capture affected visible pins first.
        comments = await self._referencing_comments(session, project_id, {object_id})
        await self.retire_timeline_targets(session, project_id, {object_id})
        await session.delete(record)
        await session.flush()
        await self._reorder(session, project_id, [item for item in objects if item.id != object_id])
        if refresh_bounds and record.light is None:
            await refresh_project_bbox(session, project_id)
        return comments

    @staticmethod
    async def clear_project(session: AsyncSession, project_id: str) -> None:
        await SceneObjectRepository.retire_timeline_targets(session, project_id)
        await session.execute(
            delete(SceneObjectRecord).where(SceneObjectRecord.project_id == project_id)
        )
        await session.execute(
            update(ProjectRecord).where(ProjectRecord.id == project_id).values(bbox=None)
        )

    async def remove_library_assets(
        self, session: AsyncSession, asset_ids: list[str]
    ) -> list[tuple[str, str]]:
        # Validate all affected projects before storage staging/SQL commit can publish a deletion.
        targets = list(
            (
                await session.scalars(
                    select(SceneObjectRecord).where(
                        SceneObjectRecord.library_asset_id.in_(asset_ids)
                    )
                )
            ).all()
        )
        removed_by_project: dict[str, set[str]] = {}
        for item in targets:
            removed_by_project.setdefault(item.project_id, set()).add(item.id)
        project_ids = sorted(removed_by_project)
        for project_id in project_ids:
            objects = await self._list(session, project_id)
            removed_ids = removed_by_project[project_id]
            if any(
                item.parent_id in removed_ids and item.id not in removed_ids for item in objects
            ):
                raise ReferenceConflictError(
                    "A selected asset has scene objects with surviving children"
                )
        comments = []
        for project_id in project_ids:
            objects_to_remove = select(SceneObjectRecord.id).where(
                SceneObjectRecord.project_id == project_id,
                SceneObjectRecord.library_asset_id.in_(asset_ids),
            )
            comments.extend(
                (project_id, pin_id)
                for pin_id in await self._referencing_comments(
                    session, project_id, objects_to_remove
                )
            )
            await session.execute(
                update(ProjectRecord)
                .where(ProjectRecord.id == project_id)
                .values(revision=ProjectRecord.revision + 1)
            )
            await self.retire_timeline_targets(session, project_id, removed_by_project[project_id])
            # The deferred parent FK permits deleting an entire selected subtree in one statement.
            await session.execute(
                delete(SceneObjectRecord).where(
                    SceneObjectRecord.project_id == project_id,
                    SceneObjectRecord.library_asset_id.in_(asset_ids),
                )
            )
            await self._reorder(session, project_id, await self._list(session, project_id))
            await refresh_project_bbox(session, project_id)
        return comments

    @staticmethod
    async def _reorder(session: AsyncSession, project_id: str, objects: list[SceneObjectRecord]):
        await session.execute(
            update(SceneObjectRecord)
            .where(SceneObjectRecord.project_id == project_id)
            .values(sort_order=-SceneObjectRecord.sort_order - 1)
            .execution_options(synchronize_session=False)
        )
        for index, record in enumerate(objects):
            await session.execute(
                update(SceneObjectRecord)
                .where(SceneObjectRecord.id == record.id)
                .values(sort_order=index)
                .execution_options(synchronize_session=False)
            )
