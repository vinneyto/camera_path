"""Private Library originals: validation, atomic staging and authorized reads."""

import re
from base64 import b64decode
from binascii import Error as Base64Error
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from hashlib import sha256
from io import BytesIO
from typing import Literal
from unicodedata import category, normalize
from urllib.parse import quote
from uuid import uuid4

from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_files import COMMENT_FILE_PREFIX, CommentFileOriginalRecord
from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import (
    CommentPinRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
)
from camera_path.repositories import ProjectRepository
from camera_path.services.comment_annotations import MAX_RASTER_PIXELS, THUMBNAIL_SIZE
from camera_path.services.io import blocking_io
from camera_path.services.library_import_journal import LibraryImportJournal
from camera_path.services.library_metadata import LibraryError
from camera_path.services.library_storage import LibraryStorageError

MAX_COMMENT_FILES = 4
MAX_COMMENT_FILE_BYTES = 8 * 1024**2
MAX_COMMENT_FILES_BYTES = 12 * 1024**2
MAX_COMMENT_SUBMISSION_BYTES = 25 * 1024**2
COMMENT_FILE_ORIGINAL_PATH = "/{asset_id}/files/{file_id}/original"

FileMediaType = Literal["image/png", "image/jpeg", "image/webp", "application/pdf"]
MEDIA_TYPES: dict[str, FileMediaType] = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "pdf": "application/pdf",
}
PIL_FORMATS = {"png": "PNG", "jpg": "JPEG", "jpeg": "JPEG", "webp": "WEBP"}
PDF_HEADER = re.compile(rb"%PDF-(?:1\.[0-7]|2\.0)[\r\n]")


class CommentFileUpload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    filename: str = Field(
        min_length=1, max_length=200, description="Original basename, not a path."
    )
    content_base64: str = Field(
        min_length=4,
        max_length=4 * ((MAX_COMMENT_FILE_BYTES + 2) // 3),
        description="Standard padded base64 without a data URL prefix (maximum 8 MiB decoded).",
    )

    @field_validator("filename")
    @classmethod
    def safe_basename(cls, filename: str) -> str:
        if any(c in "/\\" or category(c).startswith("C") for c in filename):
            raise ValueError("File names cannot contain paths or control characters")
        filename = normalize("NFC", filename.strip())
        base, _, suffix = filename.rpartition(".")
        if not base.strip(" .") or suffix.lower() not in MEDIA_TYPES or len(filename) > 200:
            raise ValueError("Provide a file name ending in .png, .jpg, .jpeg, .webp, or .pdf")
        return filename


class CommentFileAttachment(BaseModel):
    library_asset_id: str
    library_file_id: str
    filename: str
    media_type: FileMediaType
    size_bytes: int
    download_url: str = Field(description="Authorized, same-origin original download.")
    thumbnail_url: str | None = Field(description="Safe PNG preview for rasters only.")


def original_url(asset_id: str, file_id: str, *, thumbnail: bool = False) -> str:
    path = "/api/v1/library" + COMMENT_FILE_ORIGINAL_PATH.format(
        asset_id=quote(asset_id, safe=""), file_id=quote(file_id, safe="")
    )
    return path + "?thumbnail=true" if thumbnail else path


def file_descriptor(
    asset_id: str,
    file_id: str,
    name: str,
    file_format: str,
    size_bytes: int,
    thumbnail_key: str | None,
) -> CommentFileAttachment:
    return CommentFileAttachment(
        library_asset_id=asset_id,
        library_file_id=file_id,
        filename=name,
        media_type=MEDIA_TYPES[file_format],
        size_bytes=size_bytes,
        download_url=original_url(asset_id, file_id),
        thumbnail_url=original_url(asset_id, file_id, thumbnail=True) if thumbnail_key else None,
    )


@dataclass(frozen=True)
class DecodedFile:
    filename: str
    format: str
    raw: bytes
    digest: str


def decode_comment_files(uploads: list[CommentFileUpload]) -> list[DecodedFile]:
    total = 0
    files = []
    for index, upload in enumerate(uploads):
        try:
            raw = b64decode(upload.content_base64, validate=True)
        except (ValueError, Base64Error) as error:
            raise invalid_file(index, "Provide valid base64 file content") from error
        if not raw or len(raw) > MAX_COMMENT_FILE_BYTES:
            raise invalid_file(index, "A file must be nonempty and no larger than 8 MiB")
        total += len(raw)
        if total > MAX_COMMENT_FILES_BYTES:
            raise invalid_file(index, "Combined original files must be at most 12 MiB")
        files.append(
            DecodedFile(
                upload.filename,
                upload.filename.rsplit(".", 1)[1].lower(),
                raw,
                sha256(raw).hexdigest(),
            )
        )
    return files


def invalid_file(index: int, message: str) -> LibraryError:
    return LibraryError(
        "invalid_comment_file",
        422,
        [
            {
                "location": ["body", "file_attachments", index, "content_base64"],
                "message": message,
                "type": "value_error",
            },
        ],
    )


def validate_and_preview(file: DecodedFile, index: int) -> bytes | None:
    if file.format == "pdf":
        # Signature check only. Never parse/render PDF or trust embedded material.
        if not PDF_HEADER.match(file.raw) or not file.raw[-1024:].rstrip().endswith(b"%%EOF"):
            raise invalid_file(index, "Content does not match the PDF file signature")
        return None
    formats = [PIL_FORMATS[file.format]]
    try:
        with Image.open(BytesIO(file.raw), formats=formats) as source:
            width, height = source.size
            if max(width, height) > 8192 or width * height > MAX_RASTER_PIXELS:
                raise ValueError("Raster exceeds the preview pixel limit")
            if getattr(source, "n_frames", 1) != 1:
                raise ValueError("Animated images are not supported")
            source.verify()
        with Image.open(BytesIO(file.raw), formats=formats) as source:
            # Decode pixels, then render an inert thumbnail with no source metadata.
            image = source.convert("RGBA")
            image.info.clear()
            image.thumbnail(THUMBNAIL_SIZE)
            output = BytesIO()
            image.save(output, format="PNG")
            return output.getvalue()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise invalid_file(
            index, "Expected a valid single-frame raster matching the filename"
        ) from error


@dataclass(frozen=True)
class StagedFiles:
    marker: str
    assets: list[LibraryAssetRecord]


def ready_comment_files():
    """One query shape shared by the exact-message and the Library reads."""
    original, asset, file = CommentFileOriginalRecord, LibraryAssetRecord, LibraryAssetFileRecord
    return (
        select(
            original.asset_id,
            original.file_id,
            original.project_id,
            original.message_id,
            original.position,
            asset.name,
            file.format,
            file.size_bytes,
            asset.thumbnail_key,
            file.object_key,
        )
        .join(asset, asset.id == original.asset_id)
        .join(file, (file.asset_id == original.asset_id) & (file.id == original.file_id))
        .where(
            original.project_id.is_not(None),
            asset.status == LibraryAssetStatus.READY,
            asset.object_key == file.object_key,
            file.object_key.startswith(COMMENT_FILE_PREFIX, autoescape=True),
        )
    ).subquery()


def descriptor_columns(columns):
    return (
        columns.asset_id,
        columns.file_id,
        columns.name,
        columns.format,
        columns.size_bytes,
        columns.thumbnail_key,
    )


class CommentFiles:
    def __init__(self, journal: LibraryImportJournal):
        self.journal = journal
        self.storage = journal.storage
        self.sessions = journal.sessions

    @asynccontextmanager
    async def stage(self, decoded: list[DecodedFile]) -> AsyncIterator[StagedFiles]:
        objects: dict[str, bytes] = {}
        assets: list[LibraryAssetRecord] = []
        for index, source in enumerate(decoded):
            thumbnail = await blocking_io(partial(validate_and_preview, source, index))
            asset_id = str(uuid4())
            key = f"{COMMENT_FILE_PREFIX}{asset_id}.{source.format}"
            thumb_key = f"{COMMENT_FILE_PREFIX}{asset_id}-thumbnail.png" if thumbnail else None
            objects[key] = source.raw
            if thumb_key and thumbnail is not None:
                objects[thumb_key] = thumbnail
            assets.append(
                LibraryAssetRecord(
                    id=asset_id,
                    name=source.filename,
                    format=source.format,
                    size_bytes=len(source.raw),
                    status=LibraryAssetStatus.READY,
                    created_at=datetime.now(UTC),
                    tags=["comment attachment"],
                    object_key=key,
                    thumbnail_key=thumb_key,
                    files=[
                        LibraryAssetFileRecord(
                            id="main",
                            position=0,
                            is_primary=True,
                            object_key=key,
                            format=source.format,
                            size_bytes=len(source.raw),
                            sha256=source.digest,
                        )
                    ],
                )
            )
        async with self.journal.stage(list(objects)) as marker:
            for key, raw in objects.items():
                await blocking_io(
                    partial(self.storage.write_import_object, key, BytesIO(raw), marker)
                )
            yield StagedFiles(marker, assets)

    async def publish(
        self,
        session: AsyncSession,
        staged: StagedFiles,
        project_id: str,
        message_id: str,
    ) -> list[CommentFileAttachment]:
        await self.journal.require_marker(staged.marker)
        session.add_all(staged.assets)
        await session.flush()  # The exact message and Library file must both exist first.
        files = []
        for index, asset in enumerate(staged.assets):
            (file,) = asset.files
            session.add(
                CommentFileOriginalRecord(
                    asset_id=asset.id,
                    file_id=file.id,
                    project_id=project_id,
                    message_id=message_id,
                    position=index,
                )
            )
            files.append(
                file_descriptor(
                    asset.id,
                    file.id,
                    asset.name,
                    file.format,
                    file.size_bytes,
                    asset.thumbnail_key,
                )
            )
        return files

    async def for_message(
        self,
        session: AsyncSession,
        project_id: str,
        message_id: str,
    ) -> list[CommentFileAttachment]:
        files = ready_comment_files().c
        rows = (
            await session.execute(
                select(*descriptor_columns(files))
                .where(
                    files.project_id == project_id,
                    files.message_id == message_id,
                )
                .order_by(files.position)
            )
        ).all()
        return [file_descriptor(*row) for row in rows]

    async def read(
        self,
        asset_id: str,
        file_id: str,
        *,
        thumbnail: bool,
        public_scope: tuple[str, str, str] | None = None,
    ) -> tuple[bytes, str]:
        files = ready_comment_files().c
        query = select(files.name, files.object_key, files.thumbnail_key, files.size_bytes).where(
            files.asset_id == asset_id, files.file_id == file_id
        )
        if public_scope is not None:
            project_id, pin_id, message_id = public_scope
            query = (
                query.join(CommentMessageRecord, CommentMessageRecord.id == files.message_id)
                .join(CommentPinRecord, CommentPinRecord.id == CommentMessageRecord.pin_id)
                .where(
                    files.project_id == project_id,
                    files.message_id == message_id,
                    CommentPinRecord.id == pin_id,
                    CommentPinRecord.project_id == project_id,
                    CommentPinRecord.suspended_by_anchor_id.is_(None),
                    files.project_id.in_(ProjectRepository.publicly_readable_ids()),
                )
            )
        async with self.sessions() as session:
            row = (await session.execute(query)).one_or_none()
        key = (row.thumbnail_key if thumbnail else row.object_key) if row is not None else None
        if key is None or not key.startswith(COMMENT_FILE_PREFIX):
            raise LibraryError("comment_file_not_found", 404)

        def read() -> bytes:
            with self.storage.open_reader(key) as stream:
                raw = stream.read(MAX_COMMENT_FILE_BYTES + 1)
            if thumbnail:
                if not raw.startswith(b"\x89PNG\r\n\x1a\n") or len(raw) > MAX_COMMENT_FILE_BYTES:
                    raise LibraryStorageError("Invalid stored comment thumbnail")
            elif len(raw) != row.size_bytes or not 0 < len(raw) <= MAX_COMMENT_FILE_BYTES:
                raise LibraryStorageError("Invalid stored comment original")
            return raw

        try:
            return await blocking_io(read), row.name
        except FileNotFoundError as error:
            raise LibraryError("comment_file_not_found", 404) from error
        except OSError as error:
            raise LibraryStorageError("Comment file storage unavailable") from error
