from __future__ import annotations

from math import hypot, isclose
from typing import Annotated, Literal

from fastapi import HTTPException, Request
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    ValidationInfo,
    model_validator,
)
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_annotations import is_comment_annotation
from camera_path.persistence.records import LibraryAssetRecord, SceneObjectRecord
from camera_path.repositories.library import LibraryRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.io import blocking_io
from camera_path.services.library_storage import LibraryStorage, LibraryStorageError
from camera_path.services.revisions import advance_project_revision
from camera_path.services.scene_lights import SceneLight
from camera_path.services.scene_primitives import PrimitiveJson, ScenePrimitive
from camera_path.services.scene_transforms import (
    normalize_quaternion,
    quaternion_from_euler_xyz,
    transformed_offset,
)
from camera_path.services.skybox_asset import skybox_file, validate_skybox_image

Vec3 = tuple[FiniteFloat, FiniteFloat, FiniteFloat]
SceneAssetFormat = Literal["ply", "sog", "glb", "png"]
Positive = Annotated[FiniteFloat, Field(gt=0)]
Scale3 = tuple[Positive, Positive, Positive]
QuaternionComponents = tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]


def require_normalized_quaternion(value: QuaternionComponents) -> QuaternionComponents:
    # Check that a stored value is still a unit rotation without perturbing its
    # components. Floating-point normalization is not bitwise idempotent.
    if not isclose(hypot(*value), 1.0, rel_tol=0.0, abs_tol=1e-15):
        raise ValueError("Stored quaternion must be normalized")
    return value


def _validate_quaternion(value: QuaternionComponents, info: ValidationInfo) -> QuaternionComponents:
    if info.context and info.context.get("stored_proposal_operations"):
        return require_normalized_quaternion(value)
    return normalize_quaternion(value)


Quaternion = Annotated[QuaternionComponents, AfterValidator(_validate_quaternion)]
StoredQuaternion = Annotated[QuaternionComponents, AfterValidator(require_normalized_quaternion)]


async def require_scene_model_file(session: AsyncSession, asset_id: str, file_id: str | None):
    asset = await session.get(LibraryAssetRecord, asset_id, with_for_update=True)
    if asset is None or is_comment_annotation(asset.object_key) or asset.status != "ready":
        raise KeyError("Library asset not found or not ready")
    file = next(
        (f for f in asset.files if (f.id == file_id if file_id is not None else f.is_primary)),
        None,
    )
    if file is None:
        raise KeyError("Library asset file not found in this asset")
    if file.format not in {"ply", "sog", "glb"}:
        raise ValueError("Only PLY, SOG and GLB assets can be placed in a scene")
    return asset, file


class SceneObject(BaseModel):
    id: str
    project_id: str
    parent_id: str | None
    library_asset_id: str | None
    library_asset_file_id: str | None
    primitive: PrimitiveJson | None = None
    sort_order: int
    light: SceneLight | None = None
    skybox: bool = Field(default=False, description="A background, not scene geometry.")
    visible: bool
    position: Vec3
    quaternion: StoredQuaternion
    scale: Scale3
    name: str
    format: SceneAssetFormat | None
    download_url: str | None


class SceneObjectCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    library_asset_id: str | None = None
    library_asset_file_id: str | None = None
    primitive: PrimitiveJson | None = None
    light: SceneLight | None = None
    parent_id: str | None = None
    skybox: bool = Field(default=False, description="Use the Library PNG as the skybox background.")
    # Omitted transforms snapshot library defaults. Explicit values are canonical local TRS.
    position: Vec3 | None = None
    quaternion: Quaternion | None = None
    scale: Scale3 | None = None

    @model_validator(mode="after")
    def require_source(self):
        if (
            sum(
                source is not None for source in (self.library_asset_id, self.primitive, self.light)
            )
            != 1
        ):
            raise ValueError("Specify exactly one of library_asset_id, primitive and light")
        if self.library_asset_id is None and self.library_asset_file_id is not None:
            raise ValueError("Only Library placements can reference a Library asset file")
        if self.light is not None and (
            self.parent_id is not None
            or self.quaternion is not None
            or self.scale is not None
            or (self.position is not None and self.light.type != "point")
        ):
            raise ValueError("Lights are root objects; only point lights have a position")
        if self.skybox and (
            self.library_asset_id is None
            or any(
                value is not None
                for value in (self.parent_id, self.position, self.quaternion, self.scale)
            )
        ):
            raise ValueError(
                "A skybox requires a Library asset and cannot have a parent or transform"
            )
        return self


class SceneObjectUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, min_length=1, max_length=200)
    parent_id: str | None = None
    sort_order: int | None = Field(default=None, ge=0)
    visible: bool | None = None
    position: Vec3 | None = None
    quaternion: Quaternion | None = None
    scale: Scale3 | None = None
    light: SceneLight | None = None
    library_asset_id: str | None = Field(
        default=None, description="Replace the Library asset of a skybox."
    )

    @model_validator(mode="after")
    def require_change(self):
        if not self.model_fields_set:
            raise ValueError("Specify a scene object field to change")
        for field in self.model_fields_set - {"parent_id"}:
            if getattr(self, field) is None:
                raise ValueError(f"{field} cannot be null")
        if self.name is not None:
            self.name = self.name.strip()
            if not self.name:
                raise ValueError("Scene object name cannot be blank")
        return self


class SceneObjectService:
    def __init__(
        self,
        repository: SceneObjectRepository,
        library: LibraryRepository,
        storage: LibraryStorage,
        *,
        events: CommentEventHub | None = None,
    ) -> None:
        self.repository, self.library, self.storage = repository, library, storage
        self.events = events or CommentEventHub()

    async def _model(
        self, record: SceneObjectRecord, request: Request, *, skybox: bool
    ) -> SceneObject:
        file_format, url = "png" if skybox else None, None
        if record.library_asset_id is not None:
            asset = await self.library.get(record.library_asset_id)
            if asset is not None:
                file = next((f for f in asset.files if f.id == record.library_asset_file_id), None)
                if file is not None:
                    file_format = file.format
                    if not skybox or (record.visible and asset.status == "ready"):
                        try:
                            url = await (
                                self.storage.download_url(asset.id, file.object_key, request)
                                if file.is_primary
                                else self.storage.file_download_url(
                                    asset.id, file.id, file.object_key, request
                                )
                            )
                        except LibraryStorageError:
                            if not skybox:
                                raise
            if file_format is None:
                raise HTTPException(404, "Library asset file not found")
        return SceneObject(
            id=record.id,
            project_id=record.project_id,
            parent_id=record.parent_id,
            library_asset_id=record.library_asset_id,
            library_asset_file_id=record.library_asset_file_id,
            primitive=record.primitive,
            light=record.light,
            skybox=skybox,
            name=record.name,
            format=file_format,
            sort_order=record.sort_order,
            visible=record.visible,
            download_url=url,
            position=tuple(getattr(record, f"position_{axis}") for axis in "xyz"),
            quaternion=tuple(getattr(record, f"quaternion_{axis}") for axis in "xyzw"),
            scale=tuple(getattr(record, f"scale_{axis}") for axis in "xyz"),
        )

    async def list(self, project_id: str, request: Request) -> tuple[list[SceneObject], int]:
        records, revision = await self.repository.list(project_id)
        return [
            await self._model(record, request, skybox=record.is_skybox) for record in records
        ], revision

    async def _validate_skybox(self, asset_id: str, file_id: str | None = None) -> tuple[str, str]:
        file = skybox_file(await self.library.get(asset_id), file_id)
        try:
            await blocking_io(lambda: validate_skybox_image(self.storage, file.object_key))
        except FileNotFoundError as error:
            raise KeyError("Skybox image is unavailable") from error
        except OSError as error:
            raise HTTPException(503, "Skybox image storage is unavailable") from error
        return file.id, file.object_key

    async def _recheck_skybox(self, session, asset_id: str, validated: tuple[str, str]) -> str:
        asset = await self.library.get_for_update(session, asset_id)
        file = skybox_file(asset, validated[0])
        if file.object_key != validated[1]:
            raise KeyError("Skybox file is no longer available")
        return file.id

    async def add(
        self,
        project_id: str,
        data: SceneObjectCreate,
        expected: int,
        request: Request,
        *,
        on_commit=None,
    ) -> tuple[SceneObject, int]:
        try:
            validated = (
                await self._validate_skybox(data.library_asset_id, data.library_asset_file_id)
                if data.skybox
                else None
            )
            async with self.repository.sessions.begin() as session:
                revision = await advance_project_revision(session, project_id, expected)
                if validated is not None:
                    asset_id = data.library_asset_id
                    file_id = await self._recheck_skybox(session, asset_id, validated)
                    name = "Skybox"
                    position, quaternion, scale = (0, 0, 0), (0, 0, 0, 1), (1, 1, 1)
                elif data.light is not None:
                    asset_id, file_id, name = None, None, f"{data.light.type.capitalize()} light"
                    position = data.position or (
                        (2, 3, 2) if data.light.type == "point" else (0, 0, 0)
                    )
                    quaternion, scale = (0, 0, 0, 1), (1, 1, 1)
                elif data.primitive is not None:
                    primitive = ScenePrimitive.model_validate_json(data.primitive)
                    asset_id, file_id, name = None, None, primitive.type.capitalize()
                    position = data.position or (0, 0, 0)
                    quaternion = data.quaternion or (0, 0, 0, 1)
                    scale = data.scale or (1, 1, 1)
                else:
                    asset, file = await require_scene_model_file(
                        session, data.library_asset_id, data.library_asset_file_id
                    )
                    quaternion = data.quaternion or quaternion_from_euler_xyz(
                        tuple(getattr(asset, f"default_rotation_{axis}_deg") for axis in "xyz")
                    )
                    scale = data.scale or (asset.default_scale,) * 3
                    position = (
                        data.position
                        if data.position is not None
                        else transformed_offset(
                            quaternion,
                            scale,
                            tuple(getattr(asset, f"default_offset_{axis}") for axis in "xyz"),
                        )
                    )
                    asset_id, file_id, name = asset.id, file.id, asset.name
                # Revalidate computed defaults too (overflow/non-finite defaults must roll back).
                transform = SceneObjectUpdate(position=position, quaternion=quaternion, scale=scale)
                record = await self.repository.add(
                    session,
                    project_id,
                    asset_id,
                    file_id,
                    name,
                    data.parent_id,
                    transform.model_dump(exclude_unset=True),
                    primitive=data.primitive,
                    light=data.light.model_dump(mode="json") if data.light is not None else None,
                    skybox=data.skybox,
                )
                if on_commit is not None:
                    await on_commit(session, record)
        except KeyError as error:
            raise HTTPException(404, str(error)) from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        return await self._model(record, request, skybox=data.skybox), revision

    async def update(
        self,
        project_id: str,
        object_id: str,
        data: SceneObjectUpdate,
        expected: int,
        request: Request,
        *,
        on_commit=None,
    ) -> tuple[SceneObject, int]:
        try:
            asset_id = data.library_asset_id
            validated = None
            if asset_id is not None:
                async with self.repository.sessions() as session:
                    current = await session.get(SceneObjectRecord, object_id)
                    if current is None or current.project_id != project_id:
                        raise KeyError("Scene object not found")
                    if not current.is_skybox:
                        raise ValueError("Only skyboxes can replace their Library asset")
                validated = await self._validate_skybox(asset_id)
            async with self.repository.sessions.begin() as session:
                revision = await advance_project_revision(session, project_id, expected)
                replacement = (
                    (asset_id, await self._recheck_skybox(session, asset_id, validated))
                    if validated is not None
                    else None
                )
                record = await self.repository.update(
                    session,
                    project_id,
                    object_id,
                    data.model_dump(mode="json", exclude_unset=True, exclude={"library_asset_id"}),
                    replacement=replacement,
                )
                if on_commit is not None:
                    await on_commit(session, record)
        except KeyError as error:
            raise HTTPException(404, str(error)) from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        return await self._model(record, request, skybox=record.is_skybox), revision

    async def remove(
        self, project_id: str, object_id: str, expected: int, *, on_commit=None
    ) -> int:
        try:
            async with self.repository.sessions.begin() as session:
                revision = await advance_project_revision(session, project_id, expected)
                pin_ids = await self.repository.remove(session, project_id, object_id)
                if on_commit is not None:
                    await on_commit(session, None)
            if pin_ids:
                self.events.publish_committed(
                    *(CommentEvent.comment("updated", project_id, pin_id) for pin_id in pin_ids)
                )
            return revision
        except KeyError as error:
            raise HTTPException(404, str(error)) from error
