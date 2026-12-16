"""Atomic registration of externally produced items, independent of delivery engine."""

import asyncio
import hashlib
import io
import json
import logging
import tempfile
import time
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import select, text

from camera_path.models import BoundingBox
from camera_path.persistence.enums import LibraryAssetStatus
from camera_path.persistence.records import (
    JobRecord,
    LibraryAssetFileRecord,
    LibraryAssetRecord,
)
from camera_path.services.anchor_replacement import apply_job_placement
from camera_path.services.io import blocking_io
from camera_path.services.job_completion_models import JobCompletionMessage
from camera_path.services.library import IMAGE_FORMATS, LibraryService
from camera_path.services.library_metadata import LibraryError
from camera_path.services.library_storage import LibraryStorage, has_library_file_header
from camera_path.services.model_file_bounds import BOUNDED_FORMATS, model_file_bounds

logger = logging.getLogger(__name__)


class JobCompletionService:
    def __init__(self, library: LibraryService, sources: dict[str, LibraryStorage]):
        self.library, self.storage = library, library.storage
        self.sessions = library.repository.sessions
        self.sources = {**sources, "library": self.storage}

    async def _completed(self, job_id: str) -> bool:
        async with self.sessions() as session:
            job = await session.get(JobRecord, job_id)
            if job is None:
                raise LibraryError("job_not_found", 404)
            if job.definition is not None:
                raise LibraryError("job_requires_pass_completion", 409)
            return job.completed_at is not None

    def _verify(
        self, source, path, file_format, size, expected_hash, destination=None, owner=None
    ) -> BoundingBox | None:
        digest, count, header = hashlib.sha256(), 0, b""
        try:
            with source.open_reader(path) as stream, tempfile.TemporaryFile() as spool:
                while chunk := stream.read(1024 * 1024):
                    header = (header + chunk[:4])[:4]
                    count += len(chunk)
                    if count > size:
                        raise LibraryError("library_import_invalid_file", 422)
                    digest.update(chunk)
                    if destination is not None or file_format in BOUNDED_FORMATS:
                        spool.write(chunk)
                value = digest.hexdigest()
                if (
                    count != size
                    or not has_library_file_header(f"x.{file_format}", header)
                    or (expected_hash is not None and expected_hash != value)
                ):
                    raise LibraryError("library_import_invalid_file", 422)
                bbox = None
                if file_format in BOUNDED_FORMATS:
                    spool.seek(0)
                    bbox = model_file_bounds(spool, file_format, size)
                if destination is not None:
                    spool.seek(0)
                    self.storage.write_import_object(destination, spool, owner)
                return bbox
        except FileExistsError as error:
            raise LibraryError("library_import_object_conflict", 422) from error
        except FileNotFoundError as error:
            raise LibraryError("library_import_source_missing", 422) from error
        except ValueError as error:
            raise LibraryError("library_import_invalid_source", 422) from error

    async def _owned_keys(self, session) -> set[str]:
        files = set(await session.scalars(select(LibraryAssetFileRecord.object_key)))
        files.update(await session.scalars(select(LibraryAssetRecord.object_key)))
        files.update(
            k for k in await session.scalars(select(LibraryAssetRecord.thumbnail_key)) if k
        )
        return files

    def _read_marker(self, marker):
        with self.storage.open_reader(marker) as stream:
            return json.load(stream)

    def _save_marker(self, marker, keys, *, replace):
        body = json.dumps({"keys": keys, "expires_at": time.time() + 120}).encode()
        self.storage.write_object(marker, io.BytesIO(body), replace=replace)

    async def _clean_attempt(self, marker, *, expired_only=False):
        # The same database writer guard serializes recovery, renewal and publication,
        # including across processes. Never remove a committed file or an adopted key.
        async with self.sessions.begin() as session:
            await session.execute(text("BEGIN IMMEDIATE"))
            try:
                state = await blocking_io(lambda: self._read_marker(marker))
            except FileNotFoundError:
                return
            if expired_only and state["expires_at"] > time.time():
                return
            owned = await self._owned_keys(session)
            for key in state["keys"]:
                await blocking_io(
                    lambda k=key: self.storage.clean_import_object(k, marker, committed=k in owned)
                )
            await blocking_io(lambda: self.storage.remove_object(marker))

    async def recover(self):
        for marker in await blocking_io(self.storage.import_markers):
            try:
                await self._clean_attempt(marker, expired_only=True)
            except (ValueError, KeyError):
                logger.warning("Invalid import recovery marker retained")

    @asynccontextmanager
    async def _attempt(self, keys):
        marker = f"_imports/{uuid4()}.json"
        await blocking_io(lambda: self._save_marker(marker, keys, replace=False))

        async def heartbeat():
            while True:
                await asyncio.sleep(15)
                async with self.sessions.begin() as session:
                    await session.execute(text("BEGIN IMMEDIATE"))
                    await blocking_io(lambda: self._read_marker(marker))
                    await blocking_io(lambda: self._save_marker(marker, keys, replace=True))

        pulse = asyncio.create_task(heartbeat())
        try:
            yield marker
            if pulse.done():
                pulse.result()
        finally:
            pulse.cancel()
            with suppress(asyncio.CancelledError):
                await pulse
            try:
                await self._clean_attempt(marker)
            except Exception:
                # Keep the durable marker for the next recovery pass. SQL may already
                # have committed: cleanup must never turn that success into a new import.
                logger.warning("Import cleanup deferred to recovery")

    async def register(
        self,
        message: JobCompletionMessage,
        *,
        default_rotation_deg: tuple[float, float, float] | None = None,
        guard=None,
        finalize=None,
    ) -> str:
        if guard is not None:
            return await self._complete_pending(message, default_rotation_deg, guard, finalize)
        if await self._completed(message.job_id):
            return message.job_id
        try:
            return await self._complete_pending(message, default_rotation_deg)
        except Exception:
            # A concurrent winner makes this a successful replay, even if the
            # losing attempt's producer files were removed in the meantime.
            if await self._completed(message.job_id):
                return message.job_id
            raise

    async def _complete_pending(
        self,
        message: JobCompletionMessage,
        default_rotation_deg: tuple[float, float, float] | None,
        guard=None,
        finalize=None,
    ) -> str:
        async with self.verified_assets(message.assets) as (marker, results):
            async with self.sessions.begin() as session:
                await session.execute(text("BEGIN IMMEDIATE"))
                job = (
                    await session.get(JobRecord, message.job_id)
                    if guard is None
                    else await guard(session)
                )
                if job is None:
                    raise LibraryError("job_not_found", 404)
                if job.definition is not None:
                    raise LibraryError("job_requires_pass_completion", 409)
                if job.completed_at is not None:
                    return job.id
                asset_ids = await self.insert_assets(
                    session, marker, results, default_rotation_deg, job_id=job.id
                )
                if job.scene_placement:
                    generated = await session.scalar(
                        select(LibraryAssetRecord).where(
                            LibraryAssetRecord.job_id == job.id,
                            LibraryAssetRecord.job_position == 0,
                        )
                    )
                    if generated is not None:
                        await apply_job_placement(session, job, generated)
                job.status = "succeeded"
                job.generation_dispatch_pending = False
                job.error = None
                job.completed_at = datetime.now(UTC)
                if finalize is not None:
                    await finalize(
                        session,
                        job,
                        {
                            "job_id": job.id,
                            "status": "succeeded",
                            "asset_ids": asset_ids,
                            "attachment_id": None,
                        },
                    )
                await session.flush()
            return message.job_id

    @asynccontextmanager
    async def verified_assets(self, assets):
        results, identities = [], set()
        for asset in assets:
            resolved = []
            for file in asset.files:
                source = self.sources.get(file.source.storage)
                if source is None:
                    raise LibraryError("library_import_invalid_source", 422)
                try:
                    identity = source.identity(file.source.path)
                    key = self.storage.key_for_identity(identity)
                except ValueError as error:
                    raise LibraryError("library_import_invalid_source", 422) from error
                if identity in identities:
                    raise LibraryError("library_import_invalid_source", 422)
                identities.add(identity)
                if key is not None and (
                    key.startswith(("_", ".", "thumbnails/")) or not key.endswith("." + file.format)
                ):
                    raise LibraryError("library_import_invalid_source", 422)
                resolved.append((file, source, key or f"{uuid4()}.{file.format}", key is not None))
            results.append((asset, resolved))
        new_keys = [key for _, files in results for _, _, key, adopted in files if not adopted]
        async with self._attempt(new_keys) as marker:
            verified = []
            for asset, files in results:
                verified_files = []
                for file, source, key, adopted in files:
                    bbox = await blocking_io(
                        lambda f=file, src=source, k=key, a=adopted: self._verify(
                            src,
                            f.source.path,
                            f.format,
                            f.size_bytes,
                            f.sha256,
                            destination=None if a else k,
                            owner=marker,
                        )
                    )
                    if file.format in IMAGE_FORMATS:
                        await blocking_io(
                            lambda k=key, f=file.format: self.library.validate_image(k, f)
                        )
                    verified_files.append((file, key, bbox))
                await self.library.check_thumbnail(asset.thumbnail_key)
                verified.append((asset, verified_files))
            yield marker, verified

    async def insert_assets(
        self, session, marker, results, default_rotation_deg, *, job_id=None, fixed_asset_id=None
    ):
        rotation_x, rotation_y, rotation_z = default_rotation_deg or (0.0, 0.0, 0.0)
        try:
            await blocking_io(lambda: self._read_marker(marker))
        except FileNotFoundError as error:
            raise OSError("Completion attempt expired") from error
        owned = await self._owned_keys(session)
        target_keys = [key for _, files in results for _, key, _ in files]
        target_keys.extend(asset.thumbnail_key for asset, _ in results if asset.thumbnail_key)
        if any(key in owned for key in target_keys) or len(set(target_keys)) != len(target_keys):
            raise LibraryError("library_import_object_conflict", 422)
        asset_ids = []
        for position, (asset, files) in enumerate(results):
            primary, primary_key, _ = next(
                item for item in files if item[0].id == asset.primary_file_id
            )
            asset_id = fixed_asset_id or str(uuid4())
            asset_ids.append(asset_id)
            session.add(
                LibraryAssetRecord(
                    id=asset_id,
                    job_id=job_id,
                    job_position=position if job_id else None,
                    name=asset.name,
                    format=primary.format,
                    size_bytes=primary.size_bytes,
                    object_key=primary_key,
                    status=LibraryAssetStatus.READY,
                    created_at=datetime.now(UTC),
                    tags=asset.tags,
                    thumbnail_key=asset.thumbnail_key,
                    bbox=asset.bbox.model_dump(mode="json") if asset.bbox else None,
                    default_rotation_x_deg=rotation_x,
                    default_rotation_y_deg=rotation_y,
                    default_rotation_z_deg=rotation_z,
                    files=[
                        LibraryAssetFileRecord(
                            id=f.id,
                            position=i,
                            is_primary=f.id == asset.primary_file_id,
                            format=f.format,
                            object_key=key,
                            size_bytes=f.size_bytes,
                            sha256=f.sha256,
                            bbox=bbox.model_dump(mode="json") if bbox else None,
                        )
                        for i, (f, key, bbox) in enumerate(files)
                    ],
                )
            )
        await session.flush()
        return asset_ids
