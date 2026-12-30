"""Versioned screen-space replay and storage of private comment screenshots."""

from base64 import b64decode
from binascii import Error as Base64Error
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from io import BytesIO
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import uuid4

from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_annotations import (
    COMMENT_ANNOTATION_PREFIX,
    CommentAnnotationRecord,
    CommentMessageAttachmentRecord,
    is_comment_annotation,
)
from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import (
    CommentPinRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
)
from camera_path.repositories import ProjectRepository
from camera_path.services.io import blocking_io
from camera_path.services.library_import_journal import LibraryImportJournal
from camera_path.services.library_metadata import LibraryError
from camera_path.services.library_storage import LibraryStorageError

MAX_PNG_BYTES = 6 * 1024**2
MAX_ANNOTATED_REQUEST_BYTES = 9 * 1024**2
MAX_RASTER_PIXELS = 12_000_000
THUMBNAIL_SIZE = (480, 480)
Unit = Annotated[FiniteFloat, Field(ge=0, le=1, strict=True)]
Matrix = Annotated[
    list[Annotated[FiniteFloat, Field(strict=True)]], Field(min_length=16, max_length=16)
]


class CommentStroke(BaseModel):
    model_config = ConfigDict(extra="forbid")

    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")
    width_css_px: FiniteFloat = Field(gt=0, le=64, strict=True)
    points: list[tuple[Unit, Unit]] = Field(min_length=1, max_length=2048)

    width_factors: list[Unit] | None = Field(
        default=None,
        min_length=1,
        max_length=2048,
        exclude_if=lambda value: value is None,
        description="Optional brush width multipliers, one per point in draw order.",
    )

    @model_validator(mode="after")
    def check_width_factors(self):
        if self.width_factors is not None and len(self.width_factors) != len(self.points):
            raise ValueError("Annotation brush widths must match the number of points")
        return self


class CommentAnnotationReplay(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1]
    css_width: FiniteFloat = Field(gt=0, le=8192, strict=True)
    css_height: FiniteFloat = Field(gt=0, le=8192, strict=True)
    raster_width: int = Field(gt=0, le=4096, strict=True)
    raster_height: int = Field(gt=0, le=4096, strict=True)
    view_matrix: Matrix = Field(description="Column-major world-to-view matrix.")
    projection_matrix: Matrix = Field(description="Column-major view-to-clip matrix.")
    ndc_depth: Literal["minus_one_to_one", "zero_to_one"]
    strokes: list[CommentStroke] = Field(
        max_length=128, description="Freehand strokes in draw order; empty for a clean screenshot."
    )

    @model_validator(mode="after")
    def check_totals(self):
        if self.raster_width * self.raster_height > MAX_RASTER_PIXELS:
            raise ValueError("Annotation raster exceeds 12 million pixels")
        if sum(len(stroke.points) for stroke in self.strokes) > 8192:
            raise ValueError("Annotation exceeds 8192 stroke points")
        return self


class CommentAnnotationCreate(CommentAnnotationReplay):
    png_base64: str = Field(
        min_length=4,
        max_length=MAX_PNG_BYTES * 4 // 3,
        description="Standard padded base64 PNG without a data URL prefix (maximum 6 MiB decoded).",
    )


class CommentAnnotation(CommentAnnotationReplay):
    library_asset_id: str
    image_url: str
    thumbnail_url: str


class CommentAttachment(CommentAnnotation):
    kind: Literal["screenshot"]


def annotation_image_url(owner: CommentAnnotationRecord, *, thumbnail: bool = False) -> str:
    assert owner.project_id is not None
    project, pin, message = (
        quote(value, safe="") for value in (owner.project_id, owner.pin_id, owner.message_id)
    )
    url = f"/api/v1/projects/{project}/comment-pins/{pin}/thread/messages/{message}/annotation"
    return f"{url}?thumbnail=true" if thumbnail else url


def to_attachment(owner: CommentAnnotationRecord) -> CommentAttachment:
    return CommentAttachment(
        **owner.replay,
        kind="screenshot",
        library_asset_id=owner.asset_id,
        image_url=annotation_image_url(owner),
        thumbnail_url=annotation_image_url(owner, thumbnail=True),
    )


def decode_png(value: str) -> tuple[bytes, str]:
    try:
        raw = b64decode(value, validate=True)
    except (ValueError, Base64Error) as error:
        raise LibraryError("invalid_comment_annotation_png", 422) from error
    if not raw or len(raw) > MAX_PNG_BYTES:
        raise LibraryError("invalid_comment_annotation_png", 422)
    return raw, sha256(raw).hexdigest()


def make_thumbnail(raw: bytes, size: tuple[int, int]) -> bytes:
    try:
        with Image.open(BytesIO(raw), formats=["PNG"]) as source:
            if source.size != size or getattr(source, "n_frames", 1) != 1:
                raise ValueError("Expected a single PNG frame matching raster dimensions")
            source.verify()
        with Image.open(BytesIO(raw), formats=["PNG"]) as source:
            image = source.convert("RGBA")
            image.info.clear()
            image.thumbnail(THUMBNAIL_SIZE)
            output = BytesIO()
            image.save(output, format="PNG")
            return output.getvalue()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as error:
        raise LibraryError("invalid_comment_annotation_png", 422) from error


@dataclass(frozen=True)
class StagedAnnotation:
    marker: str
    asset: LibraryAssetRecord
    replay: dict


class CommentAnnotations:
    def __init__(self, journal: LibraryImportJournal):
        self.journal = journal
        self.storage = journal.storage
        self.sessions = journal.sessions

    @asynccontextmanager
    async def stage(
        self, data: CommentAnnotationCreate, raw: bytes, digest: str
    ) -> AsyncIterator[StagedAnnotation]:
        thumbnail = await blocking_io(
            lambda: make_thumbnail(raw, (data.raster_width, data.raster_height))
        )
        asset_id = str(uuid4())
        image_key = f"{COMMENT_ANNOTATION_PREFIX}{asset_id}.png"
        thumbnail_key = f"{COMMENT_ANNOTATION_PREFIX}{asset_id}-thumbnail.png"
        asset = LibraryAssetRecord(
            id=asset_id,
            name="Comment annotation",
            format="png",
            size_bytes=len(raw),
            status=LibraryAssetStatus.READY,
            created_at=datetime.now(UTC),
            tags=["comment annotation"],
            object_key=image_key,
            thumbnail_key=thumbnail_key,
            files=[
                LibraryAssetFileRecord(
                    id="main",
                    position=0,
                    is_primary=True,
                    object_key=image_key,
                    format="png",
                    size_bytes=len(raw),
                    sha256=digest,
                )
            ],
        )
        async with self.journal.stage([image_key, thumbnail_key]) as marker:
            await blocking_io(
                lambda: self.storage.write_import_object(image_key, BytesIO(raw), marker)
            )
            await blocking_io(
                lambda: self.storage.write_import_object(thumbnail_key, BytesIO(thumbnail), marker)
            )
            replay = data.model_dump(mode="json", exclude={"png_base64"})
            yield StagedAnnotation(marker, asset, replay)

    async def publish(
        self, session: AsyncSession, staged: StagedAnnotation, project: str, pin: str, message: str
    ) -> CommentAnnotationRecord:
        await self.journal.require_marker(staged.marker)
        session.add(staged.asset)
        await session.flush()
        owner = CommentAnnotationRecord(
            asset_id=staged.asset.id,
            project_id=project,
            pin_id=pin,
            message_id=message,
            replay=staged.replay,
        )
        session.add(owner)
        # Flush the message and Library metadata before inserting their FK link.
        await session.flush()
        session.add(CommentMessageAttachmentRecord(message_id=message, asset_id=owner.asset_id))
        return owner

    async def image(
        self, project: str, pin: str, message: str, *, thumbnail: bool, public: bool = False
    ) -> bytes:
        public_scope = (
            (
                CommentPinRecord.suspended_by_anchor_id.is_(None),
                CommentMessageAttachmentRecord.asset_id.is_not(None),
                CommentAnnotationRecord.project_id.in_(ProjectRepository.publicly_readable_ids()),
            )
            if public
            else ()
        )
        async with self.sessions() as session:
            row = (
                await session.execute(
                    select(LibraryAssetRecord.object_key, LibraryAssetRecord.thumbnail_key)
                    .join(CommentAnnotationRecord)
                    .outerjoin(
                        CommentPinRecord,
                        (CommentPinRecord.id == CommentAnnotationRecord.pin_id)
                        & (CommentPinRecord.project_id == CommentAnnotationRecord.project_id),
                    )
                    .outerjoin(
                        CommentMessageRecord,
                        (CommentMessageRecord.id == CommentAnnotationRecord.message_id)
                        & (CommentMessageRecord.pin_id == CommentPinRecord.id),
                    )
                    .outerjoin(
                        CommentMessageAttachmentRecord,
                        (CommentMessageAttachmentRecord.message_id == CommentMessageRecord.id)
                        & (
                            CommentMessageAttachmentRecord.asset_id
                            == CommentAnnotationRecord.asset_id
                        ),
                    )
                    .where(
                        CommentAnnotationRecord.project_id == project,
                        CommentAnnotationRecord.pin_id == pin,
                        CommentAnnotationRecord.message_id == message,
                        LibraryAssetRecord.status == LibraryAssetStatus.READY,
                        # The Library still serves its original after pin deletion or
                        # for an archive-only snapshot, but live messages need a link.
                        CommentMessageRecord.id.is_(None)
                        | CommentMessageAttachmentRecord.asset_id.is_not(None),
                        *public_scope,
                    )
                )
            ).one_or_none()
        key = (row.thumbnail_key if thumbnail else row.object_key) if row is not None else None
        if key is None or not is_comment_annotation(key):
            raise LibraryError("comment_annotation_not_found", 404)

        def read() -> bytes:
            with self.storage.open_reader(key) as stream:
                raw = stream.read(MAX_PNG_BYTES + 1)
            if not raw.startswith(b"\x89PNG\r\n\x1a\n") or len(raw) > MAX_PNG_BYTES:
                raise LibraryStorageError("Invalid stored comment annotation")
            return raw

        try:
            return await blocking_io(read)
        except FileNotFoundError as error:
            raise LibraryError("comment_annotation_not_found", 404) from error
        except OSError as error:
            raise LibraryStorageError("Comment annotation storage unavailable") from error
