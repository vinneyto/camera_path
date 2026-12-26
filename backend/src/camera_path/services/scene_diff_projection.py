"""Server-resolved projection of an ordered structural proposal, without transport URLs."""

import json
from collections.abc import Iterable
from dataclasses import dataclass
from hashlib import sha256
from typing import Annotated, Literal

from pydantic import Field
from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import LibraryAssetFileRecord, ProjectRecord, SceneObjectRecord
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.scene_diff_operations import SceneDiffAsset, SceneDiffObject
from camera_path.services.scene_objects import SceneAssetFormat, SceneObject

MAX_PROJECTION_BYTES = 2 * 1024**2


class ProjectedSceneObject(SceneObject):
    # The canonical DTO has already normalized this quaternion. Do not normalize its
    # serialized values again when reading the persisted projection.
    quaternion: tuple[float, float, float, float]
    download_url: None = None


class ProjectedFile(SceneDiffAsset):
    format: SceneAssetFormat


class ProjectedSceneChanges(SceneDiffObject):
    upserts: list[ProjectedSceneObject]
    removed_object_ids: list[str]
    required_files: list[ProjectedFile]


class SceneDiffProjection(ProjectedSceneChanges):
    scene_revision: Annotated[int, Field(ge=0)]


class StoredSceneProjection(SceneDiffObject):
    version: Literal[1] = 1
    basis: str
    changes: ProjectedSceneChanges


def encoded(value) -> bytes:
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode()


@dataclass(frozen=True)
class SceneSnapshot:
    basis: str
    objects: dict[str, ProjectedSceneObject]

    def compare(self, after: "SceneSnapshot", files: list[ProjectedFile]) -> ProjectedSceneChanges:
        changes = ProjectedSceneChanges(
            upserts=[
                row
                for key, row in after.objects.items()
                if key not in self.objects
                or row.model_dump_json() != self.objects[key].model_dump_json()
            ],
            removed_object_ids=[obj for obj in self.objects if obj not in after.objects],
            required_files=files,
        )
        if len(changes.model_dump_json().encode()) > MAX_PROJECTION_BYTES:
            raise ReferenceConflictError("The resolved proposal changes too many scene objects")
        return changes


async def occupied_placement_ids(
    session: AsyncSession, project_id: str, candidates: Iterable[str]
) -> set[str]:
    """Check only candidate primary keys; never load foreign placement or project data."""
    unique = list(dict.fromkeys(candidates))
    occupied = set()
    for offset in range(0, len(unique), 200):
        occupied.update(
            await session.scalars(
                select(SceneObjectRecord.id).where(
                    SceneObjectRecord.id.in_(unique[offset : offset + 200]),
                    SceneObjectRecord.project_id != project_id,
                )
            )
        )
    return occupied


async def snapshot(session: AsyncSession, project_id: str) -> SceneSnapshot:
    await session.flush()
    sequence = await session.scalar(
        select(ProjectRecord.scene_object_sequence).where(ProjectRecord.id == project_id)
    )
    rows = await session.execute(
        select(SceneObjectRecord, LibraryAssetFileRecord.format)
        .outerjoin(
            LibraryAssetFileRecord,
            and_(
                LibraryAssetFileRecord.asset_id == SceneObjectRecord.library_asset_id,
                LibraryAssetFileRecord.id == SceneObjectRecord.library_asset_file_id,
            ),
        )
        .where(SceneObjectRecord.project_id == project_id)
        .order_by(SceneObjectRecord.sort_order)
        # Repository bulk reordering intentionally doesn't synchronize the identity map.
        .execution_options(populate_existing=True)
    )
    digest = sha256(encoded(sequence))
    objects = {}
    for row, format in rows:
        local = {
            key: tuple(getattr(row, f"{key}_{axis}") for axis in axes)
            for key, axes in (("position", "xyz"), ("quaternion", "xyzw"), ("scale", "xyz"))
        }
        canonical = SceneObject(
            id=row.id,
            project_id=row.project_id,
            parent_id=row.parent_id,
            library_asset_id=row.library_asset_id,
            library_asset_file_id=row.library_asset_file_id,
            primitive=row.primitive,
            sort_order=row.sort_order,
            light=row.light,
            skybox=row.is_skybox,
            group=row.is_group,
            visible=row.visible,
            local_matrix=row.local_matrix,
            name=row.name,
            format=format,
            download_url=None,
            **local,
        )
        dto = canonical.model_dump(mode="json")
        # Include the exact stored transform as well as the render DTO; sequence fences
        # delete/recreate of a byte-identical placement, including reuse of its public ID.
        digest.update(encoded([dto, local["quaternion"]]))
        objects[row.id] = ProjectedSceneObject.model_validate(dto)
    return SceneSnapshot(digest.hexdigest(), objects)
