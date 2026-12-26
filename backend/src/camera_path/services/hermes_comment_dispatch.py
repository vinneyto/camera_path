"""Post-commit event-driven dispatcher and inherited, private worker transport."""

import asyncio
import json
import logging
import os
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Protocol

from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError, OperationalError

from camera_path.hermes_comment_worker_setup import send_provider_snapshot
from camera_path.services.agent_provider_settings import (
    AgentProviderStore,
    ProviderSettingsUnavailable,
)
from camera_path.services.hermes_comment_process import MAX_REQUEST, run_isolated_worker
from camera_path.services.hermes_comment_protocol import (
    MAX_CONTEXT_BYTES,
    conversation_bytes,
    response_bytes,
)
from camera_path.services.hermes_comment_work import (
    QUERY_TOOL,
    HermesCommentWork,
)
from camera_path.services.hermes_scene_query import (
    BoundTurn,
    ToolRejected,
    TurnStale,
)
from camera_path.services.io import finish_on_cancel

logger = logging.getLogger(__name__)
MAX_CALLS = 24
RETRY_INITIAL_SECONDS = 0.05
RETRY_MAX_SECONDS = 1.0
MAX_DRAIN_RESTARTS = 4
SQLITE_CONTENTION = {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}
SQLITE_TURN_ERRORS = {
    sqlite3.SQLITE_CONSTRAINT,
    sqlite3.SQLITE_MISMATCH,
    sqlite3.SQLITE_RANGE,
    sqlite3.SQLITE_TOOBIG,
}


def _sqlite_code(error: Exception) -> int:
    # Extended result codes retain the primary result in the low byte.
    original = error.orig if isinstance(error, DBAPIError) else error
    if not isinstance(original, sqlite3.Error):
        return 0
    return getattr(original, "sqlite_errorcode", 0) & 0xFF


class WorkerSetup(Protocol):
    def protect_database(self, database: Path) -> None: ...

    async def verify_runtime(self) -> None: ...

    def prepare(
        self, folder: Path, fd: int, lifetime: int, deadline: int
    ) -> tuple[tuple[str, ...], dict[str, str]]: ...

    def prepare_managed(
        self, folder: Path, fd: int, lifetime: int, deadline: int
    ) -> tuple[tuple[str, ...], dict[str, str]]: ...


class HermesCommentDispatcher:
    def __init__(
        self,
        work: HermesCommentWork,
        *,
        database_url: str,
        timeout_seconds: int,
        worker: WorkerSetup,
        provider_store: AgentProviderStore | None = None,
    ):
        self.work = work
        self.worker = worker
        self.provider_store = provider_store
        self.timeout_seconds = timeout_seconds
        self.wake = asyncio.Event()
        self.health = "starting"
        self._drain_restarts = 0
        db = make_url(database_url)
        if (
            db.get_backend_name() != "sqlite"
            or not db.database
            or db.database == ":memory:"
            or db.query
        ):
            raise ValueError("The comment agent requires a local SQLite database file")
        self.database = Path(db.database).resolve()
        self.lock_path = self.database.with_name(self.database.name + ".hermes-comment.lock")
        worker.protect_database(self.database)

    def notify(self) -> None:
        self.wake.set()

    @asynccontextmanager
    async def activate(self):
        import fcntl

        descriptor = os.open(self.lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            # This feature has one dispatcher per local SQLite file, also across
            # overlapping server restarts. Only this holder can reconcile turns.
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            await self.worker.verify_runtime()
            self.health = "starting"
            self._drain_restarts = 0
            task = asyncio.create_task(self.run(), name="hermes-comment-dispatch")
            try:
                yield
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        finally:
            os.close(descriptor)

    async def _retry_contention(self, operation, *args):
        delay = RETRY_INITIAL_SECONDS
        while True:
            try:
                # Settle the storage operation before shutdown can release the
                # singleton lock. The backoff itself remains cancellable.
                return await finish_on_cancel(operation(*args))
            except (DBAPIError, sqlite3.Error) as error:
                if _sqlite_code(error) not in SQLITE_CONTENTION:
                    raise
                if delay == RETRY_INITIAL_SECONDS:
                    logger.warning(
                        "Hermes comment %s waiting for SQLite writer", operation.__name__
                    )
            await asyncio.sleep(delay)
            delay = min(delay * 2, RETRY_MAX_SECONDS)

    async def run(self) -> None:
        while True:
            try:
                # Release interrupted turn owners; never mark consumed input pending.
                await self._retry_contention(self.work.recover_interrupted)
                await self._drain()
            except Exception as error:
                code = _sqlite_code(error)
                if (
                    code not in {sqlite3.SQLITE_IOERR, sqlite3.SQLITE_CANTOPEN}
                    or self._drain_restarts >= MAX_DRAIN_RESTARTS
                ):
                    self.health = "failed"
                    logger.error(
                        "Hermes comment dispatcher stopped (%s, SQLite primary code %d)",
                        type(error).__name__,
                        code,
                    )
                    return
                self.health = "recovering"
                self._drain_restarts += 1
                logger.warning(
                    "Hermes comment dispatcher reactivating (%d/%d, SQLite primary code %d)",
                    self._drain_restarts,
                    MAX_DRAIN_RESTARTS,
                    code,
                )
                await asyncio.sleep(RETRY_INITIAL_SECONDS * 2 ** (self._drain_restarts - 1))

    async def _drain(self) -> None:
        while True:
            self.wake.clear()
            bound = await self._retry_contention(self.work.claim_next)
            if bound is None:
                self.health = "ok"
                self._drain_restarts = 0
                # No polling: a concurrent commit sets this same event, even if
                # its DB write finished during the claim above.
                await self.wake.wait()
                continue
            try:
                reply = await self.run_worker(bound)
            except asyncio.CancelledError:
                # Do not back off during shutdown. Leave an interrupted turn for
                # startup reconciliation if the single finishing attempt is busy.
                try:
                    await finish_on_cancel(self.work.finish(bound, None))
                except (DBAPIError, sqlite3.Error) as error:
                    logger.warning(
                        "Hermes comment shutdown left turn %s (SQLite primary code %d)",
                        bound.message_id,
                        _sqlite_code(error),
                    )
                raise
            except Exception as error:
                code = _sqlite_code(error)
                # Never replay a worker/tool call. Contention closes this turn;
                # storage failures (including non-OperationalError corruption)
                # go to the drain supervisor, not to the next pending input.
                if code not in SQLITE_CONTENTION:
                    if code not in SQLITE_TURN_ERRORS and (
                        code or isinstance(error, OperationalError)
                    ):
                        raise
                    logger.warning(
                        "Hermes comment worker %s stopped (%s)",
                        bound.message_id,
                        type(error).__name__,
                    )
                reply = None
            try:
                await self._retry_contention(self.work.finish, bound, reply)
            except (DBAPIError, sqlite3.Error) as error:
                if _sqlite_code(error) not in SQLITE_TURN_ERRORS:
                    raise
                # A rejected reply transaction must not stop later conversation turns.
                await self._retry_contention(self.work.finish, bound, None)
            self.health = "ok"
            self._drain_restarts = 0

    async def run_worker(self, bound: BoundTurn) -> str | None:
        # A claimed turn reads the installation settings once. The immutable
        # snapshot stays with that worker even if the editor rotates/removes it.
        try:
            snapshot = (
                await self.provider_store.snapshot_for_turn() if self.provider_store else None
            )
        except ProviderSettingsUnavailable:
            return None
        if snapshot is not None and snapshot.api_key is None:
            return None

        async def exchange(reader, writer):
            if snapshot is not None:
                await send_provider_snapshot(writer, snapshot)
            return await self.serve(bound, reader, writer)

        return await run_isolated_worker(
            self.worker.prepare if snapshot is None else self.worker.prepare_managed,
            self.timeout_seconds,
            exchange,
        )

    async def serve(self, bound, reader, writer) -> str | None:
        # Conversation context is delivered by the backend, not requested as a
        # model tool: ordinary chat takes no tool calls at all.
        try:
            context = await self.work.read_conversation(bound)
        except TurnStale:
            writer.close()
            return None
        encoded = conversation_bytes(context)
        if len(encoded) > MAX_CONTEXT_BYTES:
            raise ToolRejected("The thread context exceeds the private transport limit")
        writer.write(encoded)
        await writer.drain()
        inspection = self.work.scene_inspection(bound)
        for _ in range(MAX_CALLS):
            line = await reader.readline()
            if not line or len(line) > MAX_REQUEST:
                break
            frame = json.loads(line)
            if not isinstance(frame, dict):
                break
            if set(frame) == {"done"}:
                return frame["done"] if isinstance(frame["done"], str) else None
            if not isinstance(frame.get("args"), dict):
                break
            activity_id = None
            page = None
            try:
                tool = frame.get("tool")
                if set(frame) != {"tool", "args"}:
                    raise ToolRejected("Tool or arguments are not allowed in this turn")
                if tool == QUERY_TOOL:
                    activity_id = await self.work.begin_tool(bound, tool)
                    selected = await self.work.query_scene_objects(bound, inspection, frame["args"])
                    await self.work.finish_tool(bound, activity_id, success=True)
                    page, encoded = selected, selected.encoded
                elif tool == "create_proposal":
                    activity_id = await self.work.begin_tool(bound, tool)
                    result = await self.work.publish(bound, activity_id, inspection, frame["args"])
                    encoded = response_bytes({"ok": True, "result": result})
                else:
                    raise ToolRejected("Tool or arguments are not allowed in this turn")
            except ToolRejected as error:
                if activity_id is not None:
                    await self.work.finish_tool(bound, activity_id, success=False)
                encoded = response_bytes({"ok": False, "error": str(error)})
            writer.write(encoded)
            await writer.drain()
            if page is not None:
                inspection.remember(page)
        # Close now so a worker awaiting its response does not use up the deadline.
        writer.close()
        return None
