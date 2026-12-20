from __future__ import annotations

from uuid import uuid4

from sqlalchemy import Select, delete, insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.project_bounds import refresh_project_bbox
from camera_path.persistence.records import (
    CommentPinRecord,
    ProjectRecord,
    SceneObjectIdentityRecord,
    SceneObjectRecord,
)
from camera_path.repositories.exceptions import ProjectNotFoundError, ReferenceConflictError


class SceneObjectRepository:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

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
        for field, axes in (("position", "xyz"), ("quaternion", "xyzw"), ("scale", "xyz")):
            if field in values:
                for axis, value in zip(axes, values[field], strict=True):
                    setattr(record, f"{field}_{axis}", value)

    @staticmethod
    async def _reserve_identity(
        session: AsyncSession, record: SceneObjectRecord, *, restore: bool = False
    ) -> None:
        if restore:
            identity = await session.get(SceneObjectIdentityRecord, record.id)
            if identity is None or identity.project_id != record.project_id:
                raise ReferenceConflictError("Scene object ID does not belong to this project")
            return

        # Claim in the placement's writer transaction. The primary key also arbitrates
        # concurrent claims from different projects; unrelated integrity failures still propagate.
        try:
            async with session.begin_nested():
                await session.execute(
                    insert(SceneObjectIdentityRecord).values(
                        id=record.id, project_id=record.project_id
                    )
                )
        except IntegrityError as error:
            if await session.get(SceneObjectIdentityRecord, record.id) is None:
                raise
            raise ReferenceConflictError("Scene object ID has already been used") from error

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
    ) -> SceneObjectRecord:
        objects = await self._list(session, project_id)
        if skybox and any(item.is_skybox for item in objects):
            raise ReferenceConflictError("This project already has a skybox")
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
            id=str(uuid4()),
            name=f"{asset_name} {number:02d}",
            project_id=project_id,
            library_asset_id=asset_id,
            library_asset_file_id=file_id,
            primitive=primitive,
            light=light,
            parent_id=parent_id,
            sort_order=len(objects),
            visible=True,
        )
        self._validate_parent(objects, record.id, parent_id)
        self._set_transform(record, transform)
        await self._reserve_identity(session, record)
        session.add(record)
        if light is None:
            await refresh_project_bbox(session, project_id)
        else:
            await session.flush()
        return record

    async def insert_exact(
        self,
        session: AsyncSession,
        record: SceneObjectRecord,
        order: int | None,
        *,
        restore: bool,
    ) -> int:
        """Insert a fully specified placement without allocating a name or changing its ID."""
        objects = await self._list(session, record.project_id)
        self._validate_parent(objects, record.id, record.parent_id)
        end = len(objects)
        if order is not None and order > end and not restore:
            raise ValueError("Scene object sort_order is out of range")
        index = end if order is None else min(order, end)
        record.sort_order = end
        await self._reserve_identity(session, record, restore=restore)
        session.add(record)
        await session.flush()
        if index != end:
            objects.insert(index, record)
            await self._reorder(session, record.project_id, objects)
        if record.light is None:
            await refresh_project_bbox(session, record.project_id)
        return index

    async def update(
        self,
        session: AsyncSession,
        project_id: str,
        object_id: str,
        values: dict,
        *,
        replacement: tuple[str, str] | None = None,
        model_asset: tuple[str, str] | None = None,
    ) -> SceneObjectRecord:
        objects = await self._list(session, project_id)
        record = next((item for item in objects if item.id == object_id), None)
        if record is None:
            raise KeyError("Scene object not found")
        if "light" in values and (
            record.light is None or record.light["type"] != values["light"]["type"]
        ):
            raise ValueError("Light settings must match the existing scene light type")
        if record.light is not None and (
            values.get("parent_id") is not None
            or values.keys() & {"quaternion", "scale"}
            or ("position" in values and record.light["type"] != "point")
        ):
            raise ValueError("Lights are root objects; only point lights have a position")
        if record.is_skybox and values.keys() & {"parent_id", "position", "quaternion", "scale"}:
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
            if not record.is_skybox:
                raise ValueError("Only skyboxes can replace their Library asset")
            record.library_asset_id, record.library_asset_file_id = replacement
        if model_asset is not None:
            if record.is_skybox or record.library_asset_id is None or replacement is not None:
                raise ValueError("Only placed models can replace their model reference")
            record.library_asset_id, record.library_asset_file_id = model_asset
        self._set_transform(record, values)
        if record.light is None and (
            model_asset is not None
            or values.keys() & {"parent_id", "position", "quaternion", "scale"}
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

    async def remove(self, session: AsyncSession, project_id: str, object_id: str) -> list[str]:
        objects = await self._list(session, project_id)
        record = next((item for item in objects if item.id == object_id), None)
        if record is None:
            raise KeyError("Scene object not found")
        if any(item.parent_id == object_id for item in objects):
            raise ReferenceConflictError("Move or remove the object's children before deleting it")
        # The FK clears this association on deletion; capture affected visible pins first.
        comments = await self._referencing_comments(session, project_id, {object_id})
        await session.delete(record)
        await session.flush()
        await self._reorder(session, project_id, [item for item in objects if item.id != object_id])
        if record.light is None:
            await refresh_project_bbox(session, project_id)
        return comments

    @staticmethod
    async def clear_project(session: AsyncSession, project_id: str) -> None:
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
        removed_ids = {item.id for item in targets}
        project_ids = sorted({item.project_id for item in targets})
        for project_id in project_ids:
            objects = await self._list(session, project_id)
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
