"""Exact file references usable by a public pending scene preview, not Library DTOs."""

from collections.abc import Iterable
from urllib.parse import quote

from pydantic import BaseModel
from sqlalchemy import select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_annotations import COMMENT_ANNOTATION_PREFIX
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import LibraryAssetFileRecord, LibraryAssetRecord
from camera_path.services.library import MAX_IMAGE_BYTES
from camera_path.services.scene_diff_operations import (
    SceneDiffCreateModel,
    SceneDiffOperation,
    SceneDiffSetSkybox,
    SceneDiffUpdateModel,
)
from camera_path.services.scene_objects import SceneAssetFormat

PUBLIC_PREVIEW_PATH = "/public-comment-scene-diffs"
PUBLIC_PREVIEW_FILE_PATH = PUBLIC_PREVIEW_PATH + "/{pin_id}/{revision}/files/{asset_id}/{file_id}"


class PublicScenePreviewAsset(BaseModel):
    asset_id: str
    file_id: str
    format: SceneAssetFormat
    size_bytes: int
    download_url: str


def preview_asset(project_id: str, pin_id: str, revision: int, file: LibraryAssetFileRecord):
    return PublicScenePreviewAsset(
        asset_id=file.asset_id,
        file_id=file.id,
        format=file.format,
        size_bytes=file.size_bytes,
        download_url=f"/api/v1/projects/{quote(project_id, safe='')}"
        + PUBLIC_PREVIEW_FILE_PATH.format(
            pin_id=quote(pin_id, safe=""),
            revision=revision,
            asset_id=quote(file.asset_id, safe=""),
            file_id=quote(file.id, safe=""),
        ),
    )


def preview_references(operations: Iterable[SceneDiffOperation]):
    for op in operations:
        if isinstance(op, SceneDiffCreateModel):
            ref = op.data.asset
        elif isinstance(op, SceneDiffUpdateModel):
            ref = op.changes.get("asset")
        elif isinstance(op, SceneDiffSetSkybox):
            ref = op.asset
        else:
            continue
        if ref is not None:
            yield (ref.asset_id, ref.file_id), isinstance(op, SceneDiffSetSkybox)


def preview_file_matches(file: LibraryAssetFileRecord, panorama: bool) -> bool:
    if panorama:
        return file.format == "png" and file.is_primary and file.size_bytes <= MAX_IMAGE_BYTES
    return file.format in {"glb", "ply", "sog"}


async def ready_preview_files(session: AsyncSession, pairs: Iterable[tuple[str, str]]):
    unique = list(dict.fromkeys(pairs))
    files = {}
    for offset in range(0, len(unique), 200):
        batch = unique[offset : offset + 200]
        rows = await session.scalars(
            select(LibraryAssetFileRecord)
            .join(LibraryAssetRecord, LibraryAssetRecord.id == LibraryAssetFileRecord.asset_id)
            .where(
                tuple_(LibraryAssetFileRecord.asset_id, LibraryAssetFileRecord.id).in_(batch),
                LibraryAssetRecord.status == LibraryAssetStatus.READY,
                # This namespace includes screenshots, originals and their thumbnails.
                ~LibraryAssetRecord.object_key.startswith(
                    COMMENT_ANNOTATION_PREFIX, autoescape=True
                ),
                ~LibraryAssetFileRecord.object_key.startswith(
                    COMMENT_ANNOTATION_PREFIX, autoescape=True
                ),
            )
        )
        files.update(((file.asset_id, file.id), file) for file in rows)
    return files
