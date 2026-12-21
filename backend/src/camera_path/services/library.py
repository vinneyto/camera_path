from __future__ import annotations

from asyncio import Lock
from contextlib import AsyncExitStack
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import uuid4
from weakref import WeakValueDictionary

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, field_validator, model_validator
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError

from camera_path.persistence.comment_annotations import (
    CommentAnnotationRecord,
    is_comment_annotation,
)
from camera_path.persistence.comment_files import CommentFileOriginalRecord
from camera_path.persistence.enums import JobStatus, LibraryAssetStatus
from camera_path.persistence.records import (
    ChatAttachmentRecord,
    JobRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
)
from camera_path.repositories.library import LibraryRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.comment_annotations import annotation_image_url
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_files import CommentFiles, original_url, ready_comment_files
from camera_path.services.glb import validate_glb
from camera_path.services.io import blocking_io
from camera_path.services.library_import_journal import LibraryImportJournal
from camera_path.services.library_metadata import (
    BoundingBox,
    LibraryError,
    normalize_tags,
    validate_thumbnail,
)
from camera_path.services.library_storage import LibraryStorage
from camera_path.services.model_file_bounds import read_model_file_bounds, static_glb_bounds
from camera_path.services.revisions import check_project_revision

MAX_LIBRARY_FILE_BYTES = 2 * 1024**3
MAX_PENDING_UPLOADS = 64
MAX_PENDING_UPLOAD_BYTES = 16 * 1024**3
UPLOAD_RESERVATION_WINDOW = timedelta(days=2)
MAX_IMAGE_BYTES = 20 * 1024**2
IMAGE_FORMATS = {"png", "jpg", "jpeg", "webp"}
LibraryUploadFormat = Literal["ply", "sog", "glb", "png", "jpg", "jpeg", "webp"]
LibraryFormat = Literal[LibraryUploadFormat, "pdf"]


def thumbnail_type(key: str, header: bytes) -> str | None:
    if key.endswith(".png") and header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if key.endswith((".jpg", ".jpeg")) and header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if key.endswith(".webp") and header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    return None


class LibraryAssetFile(BaseModel):
    id: str
    format: LibraryFormat
    size_bytes: int
    sha256: str | None = None
    download_url: str | None = None
    bbox: BoundingBox | None = Field(default=None, description="Bounds in the file's model space.")


class LibraryAsset(BaseModel):
    id: str
    job_id: str | None = None
    name: str
    format: LibraryFormat
    size_bytes: int
    status: Literal["pending", "ready"]
    created_at: datetime
    tags: list[str]
    bbox: BoundingBox | None = None
    thumbnail_url: str | None = None
    download_url: str | None = None
    primary_file_id: str
    files: list[LibraryAssetFile]
    default_rotation_deg: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    default_scale: FiniteFloat = Field(gt=0)
    default_offset: tuple[FiniteFloat, FiniteFloat, FiniteFloat]


class LibraryAssetDefaultsUpdate(BaseModel):
    default_rotation_deg: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    default_scale: FiniteFloat = Field(gt=0)
    default_offset: tuple[FiniteFloat, FiniteFloat, FiniteFloat] | None = None


class LibraryUploadCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)
    size_bytes: int = Field(gt=0, le=MAX_LIBRARY_FILE_BYTES)
    format: LibraryUploadFormat = "ply"
    thumbnail_key: str | None = None
    tags: list[str] = Field(default_factory=list)

    @field_validator("name", mode="before")
    @classmethod
    def trim_name(cls, value):
        return value.strip() if isinstance(value, str) else value

    _tags = field_validator("tags")(normalize_tags)

    @model_validator(mode="after")
    def validate_metadata(self):
        validate_thumbnail(self.thumbnail_key)
        if self.format in IMAGE_FORMATS and self.size_bytes > MAX_IMAGE_BYTES:
            raise ValueError("Images must be at most 20 MB")
        return self


class LibraryAssetsDelete(BaseModel):
    asset_ids: list[str] = Field(min_length=1)


class LibraryUpload(LibraryAsset):
    format: LibraryUploadFormat
    upload_url: str


class LibraryService:
    def __init__(
        self,
        repository: LibraryRepository,
        storage: LibraryStorage,
        *,
        events: CommentEventHub | None = None,
    ) -> None:
        self.repository, self.storage = repository, storage
        self.events = events or CommentEventHub()
        self.import_journal = LibraryImportJournal(repository.sessions, storage)
        self.comment_files = CommentFiles(self.import_journal)
        self.clouds = SceneObjectRepository(repository.sessions)
        self._asset_locks: WeakValueDictionary[str, Lock] = WeakValueDictionary()

    def _asset_lock(self, asset_id: str) -> Lock:
        return self._asset_locks.setdefault(asset_id, Lock())

    async def _model(
        self,
        record: LibraryAssetRecord,
        request: Request,
        owner: CommentAnnotationRecord | None = None,
        *,
        original_file_id: str | None = None,
    ) -> LibraryAsset:
        if is_comment_annotation(record.object_key) and owner is None and original_file_id is None:
            raise HTTPException(404, "Library file not found")
        ready = record.status == LibraryAssetStatus.READY
        files = []
        for file in record.files:
            url = None
            if original_file_id is not None:
                if file.id == original_file_id:
                    url = original_url(record.id, file.id)
            elif owner is not None:
                url = annotation_image_url(owner)
            elif ready:
                url = await (
                    self.storage.download_url(record.id, file.object_key, request)
                    if file.is_primary
                    else self.storage.file_download_url(
                        record.id, file.id, file.object_key, request
                    )
                )
            files.append(
                LibraryAssetFile(
                    id=file.id,
                    format=file.format,
                    size_bytes=file.size_bytes,
                    sha256=file.sha256,
                    download_url=url,
                    bbox=file.bbox,
                )
            )
        primary = next(f for f in record.files if f.is_primary)
        download = next(f.download_url for f in files if f.id == primary.id)
        if original_file_id is not None:
            thumbnail = (
                original_url(record.id, original_file_id, thumbnail=True)
                if record.thumbnail_key
                else None
            )
        elif owner is not None:
            thumbnail = annotation_image_url(owner, thumbnail=True)
        elif ready and record.format in IMAGE_FORMATS:
            thumbnail = await self.storage.image_url(record.id, record.object_key, request)
        elif ready and record.thumbnail_key:
            thumbnail = await self.storage.thumbnail_url(record.id, record.thumbnail_key, request)
        else:
            thumbnail = None
        return LibraryAsset(
            id=record.id,
            job_id=record.job_id,
            name=record.name,
            format=record.format,
            size_bytes=record.size_bytes,
            status=record.status.value,
            created_at=record.created_at,
            tags=record.tags,
            bbox=record.bbox,
            files=files,
            primary_file_id=primary.id,
            download_url=download,
            thumbnail_url=thumbnail,
            default_rotation_deg=(
                record.default_rotation_x_deg,
                record.default_rotation_y_deg,
                record.default_rotation_z_deg,
            ),
            default_scale=record.default_scale,
            default_offset=(
                record.default_offset_x,
                record.default_offset_y,
                record.default_offset_z,
            ),
        )

    async def list(self, request: Request, *, editor: bool = False) -> list[LibraryAsset]:
        items = [await self._model(r, request) for r in await self.repository.list_ready()]
        if editor:
            items.extend(
                [
                    await self._model(asset, request, owner)
                    for asset, owner in await self._annotation_assets()
                ]
            )
            items.extend(
                [
                    await self._model(asset, request, original_file_id=file_id)
                    for asset, file_id in await self._comment_file_assets()
                ]
            )
            items.sort(key=lambda item: item.created_at, reverse=True)
        return items

    async def _annotation_assets(self, asset_id: str | None = None):
        query = (
            select(LibraryAssetRecord, CommentAnnotationRecord)
            .join(CommentAnnotationRecord)
            .where(
                LibraryAssetRecord.status == LibraryAssetStatus.READY,
                CommentAnnotationRecord.project_id.is_not(None),
            )
        )
        if asset_id is not None:
            query = query.where(LibraryAssetRecord.id == asset_id)
        async with self.repository.sessions() as session:
            return (await session.execute(query)).all()

    async def _comment_file_assets(self, asset_id: str | None = None):
        original = ready_comment_files()
        query = select(LibraryAssetRecord, original.c.file_id).join(
            original,
            LibraryAssetRecord.id == original.c.asset_id,
        )
        if asset_id is not None:
            query = query.where(LibraryAssetRecord.id == asset_id)
        async with self.repository.sessions() as session:
            return (await session.execute(query)).all()

    async def get_record(self, asset_id: str) -> LibraryAssetRecord:
        record = await self.repository.get(asset_id)
        if record is None or is_comment_annotation(record.object_key):
            raise HTTPException(404, "Library file not found")
        return record

    async def get(self, asset_id: str, request: Request, *, editor: bool = False) -> LibraryAsset:
        if editor and (rows := await self._annotation_assets(asset_id)):
            asset, owner = rows[0]
            return await self._model(asset, request, owner)
        if editor and (rows := await self._comment_file_assets(asset_id)):
            asset, file_id = rows[0]
            return await self._model(asset, request, original_file_id=file_id)
        record = await self.get_record(asset_id)
        if record.status != "ready":
            raise HTTPException(404, "Library file not found")
        return await self._model(record, request)

    async def delete(self, asset_id: str) -> None:
        await self.delete_many([asset_id])

    async def delete_many(self, asset_ids: list[str]) -> None:
        # Acquire these before SQLite so a deletion waiting for promotion cannot block writers.
        async with AsyncExitStack() as locks:
            for asset_id in sorted(set(asset_ids)):
                await locks.enter_async_context(self._asset_lock(asset_id))
            await self._delete_many(asset_ids)

    async def reap_deleted_private_assets(self) -> None:
        async with self.repository.sessions() as session:
            asset_ids = list(
                await session.scalars(
                    select(CommentAnnotationRecord.asset_id)
                    .where(CommentAnnotationRecord.project_id.is_(None))
                    .union_all(
                        select(CommentFileOriginalRecord.asset_id).where(
                            CommentFileOriginalRecord.project_id.is_(None)
                        )
                    )
                    .limit(16)
                )
            )
        if asset_ids:
            await self._delete_many(asset_ids, reap_private=True)

    async def _delete_many(self, asset_ids: list[str], *, reap_private: bool = False) -> None:
        async with self.repository.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            records = []
            for asset_id in sorted(set(asset_ids)):
                record = await self.repository.get_for_update(session, asset_id)
                if reap_private:
                    owner = await session.get(
                        CommentAnnotationRecord, asset_id
                    ) or await session.get(CommentFileOriginalRecord, asset_id)
                    if record is None or owner is None or owner.project_id is not None:
                        continue
                elif record is None or is_comment_annotation(record.object_key):
                    raise HTTPException(404, "Library file not found; reload the library")
                records.append(record)
            if not records:
                return
            in_use = await session.scalar(
                select(JobRecord.id)
                .where(
                    JobRecord.type.in_(("generation", "image_generation")),
                    JobRecord.status.in_((JobStatus.QUEUED, JobStatus.RUNNING)),
                    JobRecord.input["image_asset_id"].as_string().in_(asset_ids),
                )
                .limit(1)
            )
            if in_use is not None:
                raise LibraryError("generation_input_in_use", 409)
            keys = [f.object_key for record in records for f in record.files]
            keys.extend(r.thumbnail_key for r in records if r.thumbnail_key)
            try:
                async with self.storage.stage_delete(keys):
                    comments = await self.clouds.remove_library_assets(
                        session, [r.id for r in records]
                    )
                    for record in records:
                        await self.repository.delete(session, record)
                    await session.flush()
                    await session.commit()
                    if comments:
                        self.events.publish_committed(
                            *(
                                CommentEvent.comment("updated", project_id, pin_id)
                                for project_id, pin_id in comments
                            )
                        )
            except OSError as error:
                raise HTTPException(502, "Could not delete the selected library files") from error

    async def update_defaults(self, asset_id, data, request) -> LibraryAsset:
        if (await self.get_record(asset_id)).format in IMAGE_FORMATS:
            raise LibraryError("image_has_no_transform", 422)
        record = await self.repository.update_defaults(
            asset_id, data.default_rotation_deg, data.default_scale, data.default_offset
        )
        if record is None:
            raise HTTPException(404, "Library file not found")
        return await self._model(record, request)

    async def create(self, data: LibraryUploadCreate, request: Request) -> LibraryUpload:
        asset_id = str(uuid4())
        key = f"{asset_id}.{data.format}"
        record = LibraryAssetRecord(
            id=asset_id,
            name=data.name,
            format=data.format,
            object_key=key,
            size_bytes=data.size_bytes,
            status=LibraryAssetStatus.PENDING,
            created_at=datetime.now(UTC),
            tags=data.tags,
            thumbnail_key=data.thumbnail_key,
            files=[
                LibraryAssetFileRecord(
                    id="main",
                    position=0,
                    is_primary=True,
                    object_key=key,
                    format=data.format,
                    size_bytes=data.size_bytes,
                )
            ],
        )
        try:
            async with self.repository.sessions.begin() as session:
                session.add(record)
                await session.flush()
                # The insert acquires SQLite's write lock before the quota is checked.
                completed_attachment = (
                    select(ChatAttachmentRecord.id)
                    .where(
                        ChatAttachmentRecord.asset_id == LibraryAssetRecord.id,
                        ChatAttachmentRecord.ready.is_(True),
                    )
                    .exists()
                )
                count, total = (
                    await session.execute(
                        select(func.count(), func.sum(LibraryAssetRecord.size_bytes)).where(
                            LibraryAssetRecord.status == LibraryAssetStatus.PENDING,
                            LibraryAssetRecord.created_at
                            >= datetime.now(UTC) - UPLOAD_RESERVATION_WINDOW,
                            ~completed_attachment,
                        )
                    )
                ).one()
                if count > MAX_PENDING_UPLOADS or total > MAX_PENDING_UPLOAD_BYTES:
                    raise HTTPException(429, "Library upload staging quota exceeded")
        except IntegrityError as error:
            raise LibraryError("library_import_object_conflict") from error
        model = await self._model(record, request)
        url = await self.storage.upload_url(
            record.id, record.object_key, record.size_bytes, request
        )
        return LibraryUpload(**model.model_dump(), upload_url=url)

    async def check_thumbnail(self, key: str | None) -> None:
        if key is None:
            return

        def inspect():
            if self.storage.key_for_identity(self.storage.identity(key)) != key:
                raise ValueError("Thumbnail resolves outside its own namespace")
            with self.storage.open_reader(key) as stream:
                contents = stream.read(5 * 1024**2 + 1)
                return (
                    len(contents) <= 5 * 1024**2 and thumbnail_type(key, contents[:12]) is not None
                )

        try:
            valid = await blocking_io(inspect)
        except (FileNotFoundError, ValueError) as error:
            raise LibraryError("library_import_invalid_file", 422) from error
        if not valid:
            raise LibraryError("library_import_invalid_file", 422)

    async def complete(
        self,
        asset_id: str,
        request: Request,
        *,
        project_revision: tuple[str, int] | None = None,
    ) -> LibraryAsset:
        async with self._asset_lock(asset_id):
            return await self._complete(asset_id, request, project_revision)

    async def _complete(
        self, asset_id: str, request: Request, project_revision: tuple[str, int] | None
    ) -> LibraryAsset:
        async with self.repository.sessions() as session:
            if project_revision is not None:
                await check_project_revision(session, *project_revision)
            upload = await session.get(LibraryAssetRecord, asset_id)
        if upload is None or is_comment_annotation(upload.object_key):
            raise HTTPException(404, "Library file not found")
        if upload.status == LibraryAssetStatus.READY:
            return await self._model(upload, request)

        # Storage promotion can be retried if the database rejects the publication.
        if not await self.storage.finalize_upload(upload.object_key, upload.size_bytes):
            raise HTTPException(422, "Uploaded file is missing, incomplete or invalid")
        bbox = None
        if upload.format in IMAGE_FORMATS:
            await blocking_io(lambda: self.validate_image(upload.object_key, upload.format))
        elif upload.format == "glb":
            bbox = await blocking_io(
                lambda: self.validate_glb(upload.object_key, upload.size_bytes)
            )
        else:
            bbox = await blocking_io(
                lambda: read_model_file_bounds(
                    self.storage, upload.object_key, upload.format, upload.size_bytes
                )
            )
        await self.check_thumbnail(upload.thumbnail_key)

        async with self.repository.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            if project_revision is not None:
                await check_project_revision(session, *project_revision)
            record = await self.repository.get_for_update(session, asset_id)
            if record is None:
                raise HTTPException(404, "Library file not found")
            if record.status == LibraryAssetStatus.PENDING:
                if (
                    record.object_key != upload.object_key
                    or record.size_bytes != upload.size_bytes
                    or record.format != upload.format
                    or record.thumbnail_key != upload.thumbnail_key
                ):
                    raise LibraryError("library_upload_changed", 409)
                primary = next(file for file in record.files if file.is_primary)
                if (primary.object_key, primary.format, primary.size_bytes) != (
                    upload.object_key,
                    upload.format,
                    upload.size_bytes,
                ):
                    raise LibraryError("library_upload_changed", 409)
                primary.bbox = bbox.model_dump(mode="json") if bbox else None
                record.status = LibraryAssetStatus.READY
                await session.flush()
        return await self._model(record, request)

    def validate_glb(self, key: str, size: int) -> BoundingBox | None:
        try:
            with self.storage.open_reader(key) as stream:
                document = validate_glb(stream, size)
        except (ValueError, RecursionError) as error:
            detail = str(error) if type(error) is ValueError else "Invalid GLB JSON or resource"
            raise HTTPException(422, detail) from error
        except FileNotFoundError as error:
            raise HTTPException(422, "Uploaded GLB file is missing") from error
        return static_glb_bounds(document)

    def validate_image(self, key: str, file_format: str) -> None:
        from io import BytesIO

        from PIL import Image, UnidentifiedImageError

        try:
            with self.storage.open_reader(key) as stream:
                data = stream.read(MAX_IMAGE_BYTES + 1)
            if len(data) > MAX_IMAGE_BYTES:
                raise ValueError("Image exceeds 20 MB")
            with Image.open(BytesIO(data)) as image:
                expected = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP"}
                # JPEG exports can carry auxiliary images in an MPO container.
                jpeg_mpo = expected[file_format] == "JPEG" and image.format == "MPO"
                if (
                    image.format != expected[file_format] and not jpeg_mpo
                ) or image.width * image.height > 40_000_000:
                    raise ValueError("Invalid image format or dimensions")
                if not jpeg_mpo and getattr(image, "n_frames", 1) != 1:
                    raise ValueError("Animated images are not supported")
                image.verify()
            with Image.open(BytesIO(data)) as image:
                image.load()
        except (ValueError, OSError, UnidentifiedImageError, Image.DecompressionBombError) as error:
            raise LibraryError("invalid_image", 422) from error
