"""Prepare immutable GLB parts for a scoped proposal; never commits a scene or Library row."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from io import BytesIO
from typing import Literal
from uuid import UUID, uuid4, uuid5

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_annotations import is_comment_annotation
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import (
    LibraryAssetFileRecord,
    LibraryAssetRecord,
    SceneObjectRecord,
)
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.glb import validate_glb
from camera_path.services.glb_decomposition import (
    MAX_SOURCE_BYTES,
    GlbDecompositionError,
    decompose_glb,
)
from camera_path.services.io import blocking_io
from camera_path.services.library_import_journal import LibraryImportJournal
from camera_path.services.model_file_bounds import static_glb_bounds
from camera_path.services.scene_diff_operations import (
    SceneDiffAsset,
    SceneDiffDecomposeGlb,
    SceneDiffObject,
)
from camera_path.services.scene_diff_projection import encoded
from camera_path.services.scene_objects import require_scene_model_file
from camera_path.services.scene_transforms import AffineMatrix

_ID_NAMESPACE = UUID("671f7126-af41-45ca-90e3-631ddf66331b")
_CHUNK = 1024**2


def _stable_id(*values) -> str:
    return str(uuid5(_ID_NAMESPACE, encoded(values).decode()))


class SourceFile(SceneDiffAsset):
    object_key: str
    size_bytes: int
    sha256: str | None

    @property
    def pair(self) -> tuple[str, str]:
        return self.asset_id, self.file_id


def glb_source_identity(file: LibraryAssetFileRecord | None) -> SourceFile | None:
    """Project a ready Library file's identity for both preview and ordered replay."""
    if (
        file is None
        or file.format != "glb"
        or is_comment_annotation(file.object_key)
        or not 0 < file.size_bytes <= MAX_SOURCE_BYTES
    ):
        return None
    return SourceFile(
        asset_id=file.asset_id,
        file_id=file.id,
        object_key=file.object_key,
        size_bytes=file.size_bytes,
        sha256=file.sha256,
    )


class DerivedPart(SceneDiffObject):
    part_id: str
    kind: Literal["branch", "residual"]
    source_node_index: int | None
    source_node_indices: tuple[int, ...]
    matrix: AffineMatrix
    file_id: str
    size_bytes: int
    sha256: str


class DerivedManifest(SceneDiffObject):
    version: Literal[1] = 1
    source: SceneDiffAsset
    source_sha256: str
    scene_index: int
    wrapper_node_index: int | None
    parts: tuple[DerivedPart, ...]


class ResolvedDecomposition(SceneDiffObject):
    source: SourceFile
    asset_id: str
    placement_ids: tuple[str, ...]
    manifest: DerivedManifest

    def file_pairs(self) -> list[tuple[str, str]]:
        return [(self.asset_id, part.file_id) for part in self.manifest.parts]


@dataclass(frozen=True)
class PreparedPart:
    descriptor: DerivedPart
    data: bytes
    key: str
    bbox: dict | None


@dataclass(frozen=True)
class PreparedDecomposition:
    resolved: ResolvedDecomposition
    name: str
    files: tuple[PreparedPart, ...]
    marker: str | None


async def source_file(
    session: AsyncSession, project_id: str, object_id: str
) -> tuple[SceneObjectRecord, SourceFile]:
    target = await session.get(SceneObjectRecord, object_id, populate_existing=True)
    if (
        target is None
        or target.project_id != project_id
        or target.is_skybox
        or target.is_group
        or target.library_asset_id is None
        or target.library_asset_file_id is None
    ):
        raise ReferenceConflictError("Select a GLB placement in this project's effective scene")
    try:
        _, file = await require_scene_model_file(
            session, target.library_asset_id, target.library_asset_file_id
        )
    except (KeyError, ValueError) as error:
        raise ReferenceConflictError(
            "The source placement's Library file is unavailable"
        ) from error
    source = glb_source_identity(file)
    if source is None:
        raise ReferenceConflictError(
            "The source must be a ready GLB within the decomposition byte limit"
        )
    return target, source


def _verify_asset(asset: LibraryAssetRecord, resolved: ResolvedDecomposition) -> None:
    parts = resolved.manifest.parts
    if (
        asset.status != LibraryAssetStatus.READY
        or asset.format != "glb"
        or asset.glb_decomposition != resolved.manifest.model_dump(mode="json")
        or len(asset.files) != len(parts)
        or not parts
        or asset.object_key != asset.files[0].object_key
        or asset.size_bytes != parts[0].size_bytes
        or any(
            (f.id, f.format, f.size_bytes, f.sha256, f.position, f.is_primary)
            != (p.file_id, "glb", p.size_bytes, p.sha256, index, index == 0)
            for index, (f, p) in enumerate(zip(asset.files, parts, strict=True))
        )
    ):
        raise ReferenceConflictError("The derived Library item or exact files changed")


class ProposalGlbLibrary:
    def __init__(self, sessions, storage):
        self.sessions, self.storage = sessions, storage
        self.journal = LibraryImportJournal(sessions, storage)
        self._conversion = asyncio.Lock()

    def _convert(self, source, op, project_id, proposal_id):
        # The scoped SQL lookup bounds the expected size before opening the ready object.
        # Storage.inspect is an upload-reservation API on S3, so use the bounded ready
        # reader and reject an overlong transfer without buffering its remainder.
        with self.storage.open_reader(source.object_key) as reader:
            data = reader.read(source.size_bytes + 1)
        if len(data) != source.size_bytes:
            raise ReferenceConflictError("The source GLB no longer has the recorded size")
        source_sha256 = sha256(data).hexdigest()
        if source.sha256 is not None and source_sha256 != source.sha256:
            raise ReferenceConflictError("The source GLB no longer matches its file identity")
        try:
            result = decompose_glb(
                data, scene_index=op.scene_index, wrapper_node_index=op.wrapper_node_index
            )
        except GlbDecompositionError as error:
            raise ReferenceConflictError(f"GLB decomposition {error.code}: {error}") from error
        del data
        asset_id = _stable_id(
            "asset-v1",
            source.asset_id,
            source.file_id,
            source_sha256,
            result.scene_index,
            result.wrapper_node_index,
        )
        files = []
        for part in result.parts:
            checksum = sha256(part.glb_bytes).hexdigest()
            try:
                descriptor = DerivedPart(
                    part_id=part.part_id,
                    kind=part.kind,
                    source_node_index=part.source_node_index,
                    source_node_indices=part.source_node_indices,
                    matrix=part.matrix,
                    file_id=_stable_id("file-v1", asset_id, part.part_id),
                    size_bytes=len(part.glb_bytes),
                    sha256=checksum,
                )
                document = validate_glb(BytesIO(part.glb_bytes), len(part.glb_bytes))
                bounds = static_glb_bounds(document)
            except (ValidationError, ValueError) as error:
                raise ReferenceConflictError(
                    "A derived GLB cannot be placed without losing its transform"
                ) from error
            files.append(
                PreparedPart(
                    descriptor,
                    part.glb_bytes,
                    f"{uuid4()}.glb",
                    bounds.model_dump(mode="json") if bounds else None,
                )
            )
        return ResolvedDecomposition(
            source=source,
            asset_id=asset_id,
            placement_ids=tuple(
                _stable_id(
                    "placement-v1",
                    project_id,
                    proposal_id,
                    op.object_id,
                    asset_id,
                    f.descriptor.part_id,
                )
                for f in files
            ),
            manifest=DerivedManifest(
                source=SceneDiffAsset(asset_id=source.asset_id, file_id=source.file_id),
                source_sha256=source_sha256,
                scene_index=result.scene_index,
                wrapper_node_index=result.wrapper_node_index,
                parts=tuple(f.descriptor for f in files),
            ),
        ), tuple(files)

    def _stage_file(self, file, marker):
        self.storage.write_import_object(file.key, BytesIO(file.data), marker)
        digest = sha256()
        remaining = file.descriptor.size_bytes
        with self.storage.open_reader(file.key) as reader:
            while remaining:
                chunk = reader.read(min(_CHUNK, remaining))
                if not chunk:
                    raise OSError("Derived GLB transfer ended early")
                digest.update(chunk)
                remaining -= len(chunk)
            if reader.read(1) or digest.hexdigest() != file.descriptor.sha256:
                raise OSError("Derived GLB transfer failed verification")

    @asynccontextmanager
    async def prepare(
        self, source, op, *, name, project_id, proposal_id
    ) -> AsyncIterator[PreparedDecomposition]:
        # One bounded conversion/staging operation per service process. Do not retain
        # concurrently converted byte buffers while waiting on storage or the DB writer.
        async with self._conversion:
            try:
                resolved, files = await blocking_io(
                    lambda: self._convert(source, op, project_id, proposal_id)
                )
                async with self.sessions() as session:
                    asset = await session.get(LibraryAssetRecord, resolved.asset_id)
                    if asset is not None:
                        _verify_asset(asset, resolved)
                if asset is not None:
                    yield PreparedDecomposition(resolved, name, (), None)
                    return
                async with self.journal.stage([file.key for file in files]) as marker:
                    for file in files:
                        await blocking_io(lambda f=file: self._stage_file(f, marker))
                    yield PreparedDecomposition(resolved, name, files, marker)
            except FileNotFoundError as error:
                raise ReferenceConflictError("A decomposition file is unavailable") from error
            except OSError as error:
                raise HTTPException(503, "GLB decomposition storage is unavailable") from error

    async def insert(self, session: AsyncSession, prepared: PreparedDecomposition) -> None:
        resolved = prepared.resolved
        existing = await session.get(LibraryAssetRecord, resolved.asset_id)
        if existing is not None:
            _verify_asset(existing, resolved)
            return
        if prepared.marker is None:
            raise ReferenceConflictError("The derived Library item was removed during preparation")
        await self.journal.require_marker(prepared.marker)
        primary = prepared.files[0]
        session.add(
            LibraryAssetRecord(
                id=resolved.asset_id,
                name=f"{prepared.name[:194]} parts",
                format="glb",
                object_key=primary.key,
                size_bytes=primary.descriptor.size_bytes,
                status=LibraryAssetStatus.READY,
                created_at=datetime.now(UTC),
                bbox=primary.bbox,
                glb_decomposition=resolved.manifest.model_dump(mode="json"),
                files=[
                    LibraryAssetFileRecord(
                        id=file.descriptor.file_id,
                        position=index,
                        is_primary=index == 0,
                        format="glb",
                        object_key=file.key,
                        size_bytes=file.descriptor.size_bytes,
                        sha256=file.descriptor.sha256,
                        bbox=file.bbox,
                    )
                    for index, file in enumerate(prepared.files)
                ],
            )
        )
        await session.flush()


async def apply_decomposition(
    session: AsyncSession,
    repository: SceneObjectRepository,
    project_id: str,
    op: SceneDiffDecomposeGlb,
    resolved: ResolvedDecomposition,
) -> None:
    target, source = await source_file(session, project_id, op.object_id)
    if source != resolved.source:
        raise ReferenceConflictError("The source GLB changed during decomposition")
    asset = await session.get(LibraryAssetRecord, resolved.asset_id)
    if asset is None:
        raise ReferenceConflictError("The derived Library item no longer exists")
    _verify_asset(asset, resolved)
    # Retain this placement's identity, hierarchy slot, exact local matrix or TRS,
    # children and marker links. Only the source kind changes.
    target.is_group = True
    target.library_asset_id = target.library_asset_file_id = None
    await session.flush()
    for index, (placement_id, part) in enumerate(
        zip(resolved.placement_ids, resolved.manifest.parts, strict=True)
    ):
        if await session.get(SceneObjectRecord, placement_id) is not None:
            raise ReferenceConflictError("A derived scene placement ID is already in use")
        await repository.add(
            session,
            project_id,
            resolved.asset_id,
            part.file_id,
            asset.name,
            target.id,
            {"local_matrix": part.matrix},
            placement_id=placement_id,
            name=f"{target.name[:185]} · Part {index + 1}",
            refresh_bounds=False,
        )
