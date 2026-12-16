"""Private S3 library storage with direct browser transfers and recoverable deletion."""

import asyncio
import logging
from base64 import b64encode
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, contextmanager
from typing import Any, TypeVar
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import HTTPException, Request

from camera_path.config import Settings
from camera_path.persistence.comment_annotations import is_comment_annotation
from camera_path.services.library_metadata import relative_key
from camera_path.services.library_storage import (
    LibraryStorage,
    LibraryStorageError,
    has_library_file_header,
)

T = TypeVar("T")
logger = logging.getLogger(__name__)


class S3LibraryStorage(LibraryStorage):
    inference_direct_uploads = True

    def __init__(self, client: Any, bucket: str, prefix: str = "library/", ttl: int = 300):
        self.client = client
        self.bucket = bucket
        self.prefix = prefix
        self.ttl = ttl

    def _ready_key(self, key: str, *, pending: bool = False) -> str:
        relative_key(key)
        return f"{self.prefix}{'_uploads/' if pending else ''}{key}"

    def identity(self, key: str) -> str:
        return f"s3://{self.bucket}/{self._ready_key(key)}"

    def key_for_identity(self, identity: str) -> str | None:
        prefix = f"s3://{self.bucket}/{self.prefix}"
        return identity[len(prefix) :] if identity.startswith(prefix) else None

    @contextmanager
    def open_reader(self, key: str):
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=self._ready_key(key))
        except ClientError as error:
            if error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
                raise FileNotFoundError(key) from error
            raise LibraryStorageError("Source unavailable") from error
        except BotoCoreError as error:
            raise LibraryStorageError("Source unavailable") from error
        try:
            yield response["Body"]
        except (BotoCoreError, ClientError) as error:
            raise LibraryStorageError("Source unavailable") from error
        finally:
            response["Body"].close()

    def write_object(self, key: str, stream, *, replace: bool = False) -> None:
        try:
            self.client.put_object(
                Bucket=self.bucket,
                Key=self._ready_key(key),
                Body=stream,
                **({} if replace else {"IfNoneMatch": "*"}),
            )
        except (BotoCoreError, ClientError) as error:
            raise LibraryStorageError("Destination unavailable") from error

    def remove_object(self, key: str) -> None:
        try:
            self.client.delete_object(Bucket=self.bucket, Key=self._ready_key(key))
        except (BotoCoreError, ClientError) as error:
            raise LibraryStorageError("Destination unavailable") from error

    def write_import_object(self, key: str, stream, owner: str) -> None:
        try:
            self.client.put_object(
                Bucket=self.bucket,
                Key=self._ready_key(key),
                Body=stream,
                IfNoneMatch="*",
                Metadata={"camera-path-import": owner},
            )
        except ClientError as error:
            if error.response["Error"]["Code"] in {"PreconditionFailed", "412"}:
                raise FileExistsError(key) from error
            raise LibraryStorageError("Destination unavailable") from error
        except BotoCoreError as error:
            raise LibraryStorageError("Destination unavailable") from error

    def clean_import_object(self, key: str, owner: str, *, committed: bool) -> None:
        if committed:
            return
        try:
            head = self.client.head_object(Bucket=self.bucket, Key=self._ready_key(key))
            if head.get("Metadata", {}).get("camera-path-import") == owner:
                self.remove_object(key)
        except ClientError as error:
            if error.response["Error"]["Code"] not in {"404", "NoSuchKey", "NotFound"}:
                raise LibraryStorageError("Import cleanup unavailable") from error
        except BotoCoreError as error:
            raise LibraryStorageError("Import cleanup unavailable") from error

    def import_markers(self) -> list[str]:
        try:
            result, prefix = [], f"{self.prefix}_imports/"
            for page in self.client.get_paginator("list_objects_v2").paginate(
                Bucket=self.bucket, Prefix=prefix
            ):
                result.extend(
                    item["Key"][len(self.prefix) :]
                    for item in page.get("Contents", [])
                    if item["Key"].endswith(".json")
                )
            return result
        except (BotoCoreError, ClientError) as error:
            raise LibraryStorageError("Import recovery unavailable") from error

    @classmethod
    def from_settings(cls, settings: Settings) -> "S3LibraryStorage":
        session = boto3.Session(
            profile_name=settings.aws_profile,
            region_name=settings.aws_region or settings.aws_default_region,
            aws_access_key_id=(
                settings.aws_access_key_id.get_secret_value()
                if settings.aws_access_key_id
                else None
            ),
            aws_secret_access_key=(
                settings.aws_secret_access_key.get_secret_value()
                if settings.aws_secret_access_key
                else None
            ),
            aws_session_token=(
                settings.aws_session_token.get_secret_value()
                if settings.aws_session_token
                else None
            ),
        )
        client = session.client(
            "s3",
            config=Config(
                signature_version="s3v4",
                connect_timeout=5,
                read_timeout=30,
                retries={"mode": "standard", "total_max_attempts": 3},
            ),
        )
        assert settings.s3_bucket is not None
        return cls(client, settings.s3_bucket, settings.s3_prefix, settings.s3_url_ttl_seconds)

    def _key(self, key: str, *, pending: bool = False) -> str:
        if not key or "/" in key or "\\" in key or key in {".", ".."}:
            raise ValueError("invalid library key")
        return f"{self.prefix}{'_uploads/' if pending else ''}{key}"

    async def _run(self, operation: Callable[[], T]) -> T:
        # Boto3 is synchronous. Let an in-flight operation finish before rollback on cancellation.
        task = asyncio.create_task(asyncio.to_thread(operation))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            try:
                await task
            finally:
                raise
        except (BotoCoreError, ClientError) as error:
            raise LibraryStorageError("S3 operation failed") from error

    async def inference_upload_destination(self, key: str, size_bytes: int, sha256: str):
        if not key.startswith("_inference/"):
            raise ValueError("Invalid inference staging key")
        checksum = b64encode(bytes.fromhex(sha256)).decode("ascii")
        ttl = min(self.ttl, 300)
        # Retries of this URL can only write the same declared bytes. Publication
        # copies that verified byte stream to a separate, unsigned library object.
        url = await self._run(
            lambda: self.client.generate_presigned_url(
                "put_object",
                Params={
                    "Bucket": self.bucket,
                    "Key": self._ready_key(key),
                    "ContentLength": size_bytes,
                    "ChecksumSHA256": checksum,
                },
                ExpiresIn=ttl,
                HttpMethod="PUT",
            )
        )
        return url, {"Content-Length": str(size_bytes), "x-amz-checksum-sha256": checksum}, ttl

    async def upload_url(self, asset_id: str, key: str, size_bytes: int, request: Request) -> str:
        return await self._run(
            lambda: self.client.generate_presigned_url(
                "put_object",
                Params={
                    "Bucket": self.bucket,
                    "Key": self._key(key, pending=True),
                    "ContentLength": size_bytes,
                },
                ExpiresIn=self.ttl,
                HttpMethod="PUT",
            )
        )

    async def download_url(self, asset_id: str, key: str, request: Request) -> str:
        if is_comment_annotation(key):
            raise HTTPException(404, "Library file not found")
        return await self._run(
            lambda: self.client.generate_presigned_url(
                "get_object",
                Params={
                    "Bucket": self.bucket,
                    "Key": self._ready_key(key),
                    "ResponseContentDisposition": f'attachment; filename="{key}"',
                },
                ExpiresIn=self.ttl,
                HttpMethod="GET",
            )
        )

    async def image_url(self, asset_id: str, key: str, request: Request) -> str:
        return await self.thumbnail_url(asset_id, key, request)

    async def thumbnail_url(self, asset_id: str, key: str, request: Request) -> str:
        if is_comment_annotation(key):
            raise HTTPException(404, "Library file not found")
        content_type = {
            "png": "image/png",
            "jpg": "image/jpeg",
            "jpeg": "image/jpeg",
            "webp": "image/webp",
        }[key.rsplit(".", 1)[-1]]
        return await self._run(
            lambda: self.client.generate_presigned_url(
                "get_object",
                Params={
                    "Bucket": self.bucket,
                    "Key": self._ready_key(key),
                    "ResponseContentType": content_type,
                },
                ExpiresIn=self.ttl,
                HttpMethod="GET",
            )
        )

    def _inspect(self, key: str) -> tuple[int, bytes, str] | None:
        try:
            head = self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as error:
            if error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
                return None
            raise
        if head["ContentLength"] == 0:
            return 0, b"", head["ETag"]
        response = self.client.get_object(
            Bucket=self.bucket, Key=key, Range="bytes=0-3", IfMatch=head["ETag"]
        )
        try:
            header = response["Body"].read(4)
        finally:
            response["Body"].close()
        return head["ContentLength"], header, head["ETag"]

    async def inspect(self, key: str) -> tuple[int, bytes] | None:
        result = await self._run(lambda: self._inspect(self._key(key, pending=True)))
        return (result[0], result[1]) if result is not None else None

    async def finalize_upload(self, key: str, expected_size: int) -> bool:
        def finalize() -> bool:
            pending = self._key(key, pending=True)
            ready = self._key(key)
            inspected = self._inspect(pending)
            if inspected is None:
                # A SQL failure after promotion leaves a recoverable pending DB record.
                inspected = self._inspect(ready)
                return (
                    inspected is not None
                    and inspected[0] == expected_size
                    and has_library_file_header(key, inspected[1])
                )
            if inspected[0] != expected_size or not has_library_file_header(key, inspected[1]):
                return False
            self.client.copy_object(
                Bucket=self.bucket,
                Key=ready,
                CopySource={"Bucket": self.bucket, "Key": pending},
                CopySourceIfMatch=inspected[2],
            )
            self.client.delete_object(Bucket=self.bucket, Key=pending)
            return True

        # Upload URLs only target _uploads/. Reusing one cannot overwrite a ready asset.
        return await self._run(finalize)

    @asynccontextmanager
    async def stage_delete(self, keys: list[str]) -> AsyncIterator[None]:
        backup_prefix = f"{self.prefix}_delete/{uuid4().hex}/"
        backups: list[tuple[str, str]] = []

        def stage() -> None:
            for key in dict.fromkeys(keys):
                for pending in (False, True):
                    source = self._ready_key(key, pending=pending)
                    try:
                        head = self.client.head_object(Bucket=self.bucket, Key=source)
                    except ClientError as error:
                        if error.response["Error"]["Code"] in {"404", "NoSuchKey", "NotFound"}:
                            continue
                        raise
                    backup = f"{backup_prefix}{'_uploads/' if pending else ''}{key}"
                    self.client.copy_object(
                        Bucket=self.bucket,
                        Key=backup,
                        CopySource={"Bucket": self.bucket, "Key": source},
                        CopySourceIfMatch=head["ETag"],
                    )
                    backups.append((source, backup))
                    self.client.delete_object(Bucket=self.bucket, Key=source)

        def restore() -> None:
            for source, backup in reversed(backups):
                self.client.copy_object(
                    Bucket=self.bucket,
                    Key=source,
                    CopySource={"Bucket": self.bucket, "Key": backup},
                )

        def cleanup() -> None:
            for _, backup in backups:
                self.client.delete_object(Bucket=self.bucket, Key=backup)

        try:
            await self._run(stage)
            yield
        except BaseException:
            # Preserve backups if restoration fails, so an operator can recover the bytes.
            await self._run(restore)
            await self._run(cleanup)
            raise
        else:
            try:
                await self._run(cleanup)
            except LibraryStorageError:
                # SQL has committed: leftover backup bytes are no longer live assets.
                logger.warning("S3 deletion backup cleanup failed; retained at %s", backup_prefix)
