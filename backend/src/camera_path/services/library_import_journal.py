"""Storage publication journal shared by job imports and private screenshots."""

import asyncio
import io
import json
import logging
import time
from contextlib import asynccontextmanager, suppress
from uuid import uuid4

from sqlalchemy import select, text

from camera_path.persistence.records import LibraryAssetFileRecord, LibraryAssetRecord
from camera_path.services.io import blocking_io

logger = logging.getLogger(__name__)


class LibraryImportJournal:
    def __init__(self, sessions, storage):
        self.sessions, self.storage = sessions, storage

    @staticmethod
    async def owned_keys(session) -> set[str]:
        files = set(await session.scalars(select(LibraryAssetFileRecord.object_key)))
        files.update(await session.scalars(select(LibraryAssetRecord.object_key)))
        files.update(
            k for k in await session.scalars(select(LibraryAssetRecord.thumbnail_key)) if k
        )
        return files

    def _read_marker(self, marker):
        with self.storage.open_reader(marker) as stream:
            return json.load(stream)

    async def require_marker(self, marker):
        # Called under the short publication guard so recovery cannot remove the
        # reservation between this check and the SQL commit.
        try:
            await blocking_io(lambda: self._read_marker(marker))
        except FileNotFoundError as error:
            raise OSError("Library publication attempt expired") from error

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
            owned = await self.owned_keys(session)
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
    async def stage(self, keys):
        marker = f"_imports/{uuid4()}.json"
        await blocking_io(lambda: self._save_marker(marker, keys, replace=False))

        async def heartbeat():
            while True:
                await asyncio.sleep(15)
                async with self.sessions.begin() as session:
                    await session.execute(text("BEGIN IMMEDIATE"))
                    await self.require_marker(marker)
                    await blocking_io(lambda: self._save_marker(marker, keys, replace=True))

        pulse = asyncio.create_task(heartbeat())
        try:
            yield marker
        finally:
            pulse.cancel()
            try:
                with suppress(asyncio.CancelledError):
                    await pulse
            except OSError:
                # The publication guard checks the marker again before committing.
                logger.warning("Library import marker renewal failed")
            try:
                await self._clean_attempt(marker)
            except Exception:
                # SQL may already have committed; never turn that success into a new import.
                logger.warning("Import cleanup deferred to recovery")
