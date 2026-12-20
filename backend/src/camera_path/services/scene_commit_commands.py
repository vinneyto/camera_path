"""Validated, database-only scene commands for reversible comment edits."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, TypeAdapter, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.marker_conversions import ArchivedCommentThreadRecord
from camera_path.persistence.project_bounds import ProjectBoundsBatch
from camera_path.persistence.records import CommentPinRecord, SceneObjectRecord
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.scene_lights import SceneLight
from camera_path.services.scene_objects import Scale3, Vec3, require_scene_model_file
from camera_path.services.scene_primitives import ScenePrimitive
from camera_path.services.scene_transforms import normalize_quaternion

SceneId = Annotated[str, Field(min_length=1, max_length=128)]
Name = Annotated[str, Field(max_length=256, pattern=r"\S")]
QuaternionValue = tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]
ORIGIN = (0.0, 0.0, 0.0)
IDENTITY = (0.0, 0.0, 0.0, 1.0)
UNIT = (1.0, 1.0, 1.0)
TRANSFORMS = {"position": "xyz", "quaternion": "xyzw", "scale": "xyz"}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SceneCommitAsset(StrictModel):
    asset_id: SceneId
    file_id: SceneId


class SceneCommitObjectData(StrictModel):
    name: Name
    asset: SceneCommitAsset | None = None
    primitive: ScenePrimitive | None = None
    light: SceneLight | None = None
    parent_id: SceneId | None = None
    sort_order: int | None = Field(default=None, ge=0)
    visible: bool = True
    position: Vec3 = ORIGIN
    quaternion: QuaternionValue = IDENTITY
    scale: Scale3 = UNIT

    @model_validator(mode="after")
    def valid_source_and_pose(self):
        if sum(value is not None for value in (self.asset, self.primitive, self.light)) != 1:
            raise ValueError("Specify exactly one of asset, primitive and light")
        if self.light is not None and (
            self.parent_id is not None
            or self.quaternion != IDENTITY
            or self.scale != UNIT
            or (self.light.type != "point" and self.position != ORIGIN)
        ):
            raise ValueError("Lights are root objects; only point lights have a position")
        if not any(self.quaternion):
            raise ValueError("Quaternion must be nonzero")
        return self


class SceneCommitObjectChanges(StrictModel):
    name: Name | None = None
    asset: SceneCommitAsset | None = None
    light: SceneLight | None = None
    parent_id: SceneId | None = None
    visible: bool | None = None
    position: Vec3 | None = None
    quaternion: QuaternionValue | None = None
    scale: Scale3 | None = None

    @model_validator(mode="after")
    def validate_changes(self):
        if not self.model_fields_set:
            raise ValueError("Specify at least one scene object field to change")
        for field in self.model_fields_set - {"parent_id"}:
            if getattr(self, field) is None:
                raise ValueError(f"{field} cannot be null")
        if self.quaternion is not None and not any(self.quaternion):
            raise ValueError("Quaternion must be nonzero")
        return self


class SceneCommitCreate(StrictModel):
    op: Literal["create"]
    object_id: SceneId
    data: SceneCommitObjectData


class SceneCommitUpdate(StrictModel):
    op: Literal["update"]
    object_id: SceneId
    changes: SceneCommitObjectChanges


class SceneCommitDelete(StrictModel):
    op: Literal["delete"]
    object_id: SceneId


SceneCommitCommand = Annotated[
    SceneCommitCreate | SceneCommitUpdate | SceneCommitDelete, Field(discriminator="op")
]
command_list = TypeAdapter(list[SceneCommitCommand])


def _asset(record: SceneObjectRecord) -> SceneCommitAsset | None:
    if record.library_asset_id is None:
        return None
    return SceneCommitAsset(asset_id=record.library_asset_id, file_id=record.library_asset_file_id)


def _before(record: SceneObjectRecord, field: str):
    if field in TRANSFORMS:
        return tuple(getattr(record, f"{field}_{axis}") for axis in TRANSFORMS[field])
    return _asset(record) if field == "asset" else getattr(record, field)


def _forward_create_id(object_id: str) -> None:
    try:
        if str(UUID(object_id, version=4)) == object_id:
            return
    except ValueError:
        pass
    raise ValueError("A new scene object ID must be a canonical UUIDv4")


async def _require_asset(session: AsyncSession, asset: SceneCommitAsset) -> None:
    try:
        await require_scene_model_file(session, asset.asset_id, asset.file_id)
    except (KeyError, ValueError) as error:
        raise ReferenceConflictError(
            f"Library model {asset.asset_id} file {asset.file_id}: {error.args[0]}"
        ) from error


class SceneCommitExecutor:
    def __init__(self, repository: SceneObjectRepository):
        self.repository = repository

    async def execute(
        self,
        session: AsyncSession,
        project_id: str,
        op: SceneCommitCommand,
        *,
        bounds: ProjectBoundsBatch,
        undo: bool = False,
    ) -> tuple[SceneCommitCommand, SceneCommitCommand | None]:
        """Use the caller's writer transaction; return canonical forward and optional inverse."""
        target = await session.get(SceneObjectRecord, op.object_id, populate_existing=True)
        if isinstance(op, SceneCommitCreate):
            if target is not None:
                raise ReferenceConflictError("Scene object ID is already in use")
            return await self._create(session, project_id, op, bounds=bounds, undo=undo)
        if target is None or target.project_id != project_id:
            raise ReferenceConflictError("Scene object not found in this project")
        if target.is_skybox:
            raise ReferenceConflictError("Skybox changes are not supported by scene commits")
        asset = _asset(target)
        if asset is not None:
            await _require_asset(session, asset)
        if isinstance(op, SceneCommitUpdate):
            return await self._update(session, project_id, target, op, bounds=bounds, undo=undo)
        return await self._remove(session, project_id, target, op, bounds=bounds, undo=undo)

    async def _create(self, session, project_id, op: SceneCommitCreate, *, bounds, undo: bool):
        data = op.data
        if not undo:
            _forward_create_id(op.object_id)
        if data.asset is not None:
            await _require_asset(session, data.asset)
        record = SceneObjectRecord(
            id=op.object_id,
            project_id=project_id,
            name=data.name,
            parent_id=data.parent_id,
            visible=data.visible,
            library_asset_id=data.asset.asset_id if data.asset else None,
            library_asset_file_id=data.asset.file_id if data.asset else None,
            primitive=data.primitive.model_dump_json() if data.primitive else None,
            light=data.light.model_dump(mode="json") if data.light else None,
        )
        values = {field: getattr(data, field) for field in TRANSFORMS}
        if not undo:
            values["quaternion"] = normalize_quaternion(data.quaternion)
        self.repository._set_transform(record, values)
        order = await self.repository.insert_exact(
            session, record, data.sort_order, restore=undo, bounds=bounds
        )
        applied = op.model_copy(
            update={
                "data": data.model_copy(
                    update={
                        **values,
                        "sort_order": order,
                        "visible": data.visible,
                        "parent_id": data.parent_id,
                        **(
                            {
                                "primitive": ScenePrimitive.model_validate(
                                    data.primitive.model_dump()
                                )
                            }
                            if data.primitive is not None
                            else {}
                        ),
                    }
                )
            }
        )
        inverse = None if undo else SceneCommitDelete(op="delete", object_id=op.object_id)
        return applied, inverse

    async def _update(
        self, session, project_id, target, op: SceneCommitUpdate, *, bounds, undo: bool
    ):
        changes = op.changes.model_dump(mode="json", exclude_unset=True, exclude={"asset"})
        if not undo and op.changes.quaternion is not None:
            changes["quaternion"] = normalize_quaternion(op.changes.quaternion)
        asset = op.changes.asset
        replacement = None
        if asset is not None:
            if target.library_asset_id is None:
                raise ReferenceConflictError("Only placed models can replace their model reference")
            await _require_asset(session, asset)
            replacement = (asset.asset_id, asset.file_id)
        inverse = None
        if not undo:
            inverse = SceneCommitUpdate(
                op="update",
                object_id=op.object_id,
                changes=SceneCommitObjectChanges.model_validate(
                    {field: _before(target, field) for field in op.changes.model_fields_set}
                ),
            )
        await self.repository.update(
            session, project_id, target.id, changes, model_asset=replacement, bounds=bounds
        )
        applied = op
        if "quaternion" in changes:
            applied = op.model_copy(
                update={
                    "changes": op.changes.model_copy(update={"quaternion": changes["quaternion"]})
                }
            )
        return applied, inverse

    async def _remove(
        self, session, project_id, target, op: SceneCommitDelete, *, bounds, undo: bool
    ):
        # Ordinary detach clears pin and archive links via FK. Never do so here.
        if (
            await session.scalar(
                select(CommentPinRecord.id)
                .where(CommentPinRecord.scene_object_id == target.id)
                .limit(1)
            )
            is not None
        ):
            raise ReferenceConflictError("Scene object is referenced by a comment pin")
        if (
            await session.scalar(
                select(ArchivedCommentThreadRecord.anchor_id)
                .where(ArchivedCommentThreadRecord.scene_object_id == target.id)
                .limit(1)
            )
            is not None
        ):
            raise ReferenceConflictError("Scene object is referenced by an archived comment thread")
        inverse = None
        if not undo:
            inverse = SceneCommitCreate(
                op="create",
                object_id=target.id,
                data=SceneCommitObjectData(
                    name=target.name,
                    asset=_asset(target),
                    light=target.light,
                    primitive=ScenePrimitive.model_validate_json(target.primitive)
                    if target.primitive is not None
                    else None,
                    parent_id=target.parent_id,
                    sort_order=target.sort_order,
                    visible=target.visible,
                    **{field: _before(target, field) for field in TRANSFORMS},
                ),
            )
        await self.repository.remove(session, project_id, target.id, bounds=bounds)
        return op, inverse
