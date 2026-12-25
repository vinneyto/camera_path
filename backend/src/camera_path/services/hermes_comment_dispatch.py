"""Post-commit event-driven dispatcher and inherited, private worker transport."""

import asyncio
import json
import logging
import os
import signal
import socket
import sqlite3
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from sqlalchemy.engine import make_url
from sqlalchemy.exc import OperationalError

from camera_path.config import Settings
from camera_path.services.hermes_comment_work import (
    BoundJob,
    HermesCommentWork,
    JobStale,
    ToolRejected,
)
from camera_path.services.io import finish_on_cancel

logger = logging.getLogger(__name__)
MAX_REQUEST = 128 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
MAX_CALLS = 24
RETRY_INITIAL_SECONDS = 0.05
RETRY_MAX_SECONDS = 1.0


def _sqlite_contention(error: OperationalError) -> bool:
    # Extended result codes retain the primary result in the low byte.
    return isinstance(error.orig, sqlite3.Error) and (
        getattr(error.orig, "sqlite_errorcode", 0) & 0xFF
    ) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}


class HermesCommentDispatcher:
    def __init__(self, work: HermesCommentWork, settings: Settings):
        self.work = work
        self.settings = settings
        self.wake = asyncio.Event()
        self.base_url = settings.hermes_comment_base_url
        url = urlsplit(self.base_url)
        if (
            not url.hostname
            or url.username is not None
            or url.password is not None
            or url.query
            or url.fragment
            or not (
                url.scheme == "https"
                or (url.scheme == "http" and url.hostname in {"127.0.0.1", "localhost", "::1"})
            )
            or not settings.hermes_comment_model.strip()
            or not settings.hermes_comment_api_key
            or not settings.hermes_comment_api_key.get_secret_value()
        ):
            raise ValueError("Set the comment agent's explicit model, provider URL and API key")
        self.provider_port = url.port or (443 if url.scheme == "https" else 80)
        if settings.hermes_comment_runtime_dir is None:
            raise ValueError("Set HERMES_COMMENT_RUNTIME_DIR to the pinned runtime checkout")
        self.runtime = settings.hermes_comment_runtime_dir.resolve(strict=True)
        self.integration = (
            settings.hermes_comment_integration_dir
            or (Path(__file__).resolve().parents[4] / "integrations/hermes-comment-agent")
        ).resolve(strict=True)
        self.python = (
            settings.hermes_comment_python or self.runtime / ".venv/bin/python"
        ).absolute()
        db = make_url(settings.database_url)
        if (
            db.get_backend_name() != "sqlite"
            or not db.database
            or db.database == ":memory:"
            or db.query
        ):
            raise ValueError("The comment agent requires a local SQLite database file")
        self.database = Path(db.database).resolve()
        self.lock_path = self.database.with_name(self.database.name + ".hermes-comment.lock")
        # Do not place a sensitive SQLite file inside anything readable by the worker.
        for path in (self.runtime, self.python.parent.parent, self.python.resolve().parent.parent):
            if self.database.is_relative_to(path):
                raise ValueError("The SQLite database must be outside the worker runtime")

    def notify(self) -> None:
        self.wake.set()

    @asynccontextmanager
    async def activate(self):
        import fcntl

        descriptor = os.open(self.lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            # This feature has one dispatcher per local SQLite file, also across
            # overlapping server restarts. Only this holder can reconcile jobs.
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            await self.verify_runtime()
            task = asyncio.create_task(self.run(), name="hermes-comment-dispatch")
            try:
                yield
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        finally:
            os.close(descriptor)

    async def verify_runtime(self) -> None:
        # Upstream also loads checkout-local .env, which git status ignores.
        dotenv = self.runtime / ".env"
        if dotenv.exists() or dotenv.is_symlink():
            raise ValueError("The dedicated comment runtime cannot contain a .env file")
        url, revision = (self.integration / "runtime.lock").read_text().splitlines()
        for args, expected in (
            (("rev-parse", "HEAD"), revision),
            (("remote", "get-url", "origin"), url),
            (("status", "--porcelain", "--untracked-files=all"), ""),
        ):
            probe = await asyncio.create_subprocess_exec(
                "git",
                "-c",
                f"safe.directory={self.runtime}",
                "--no-optional-locks",
                "-C",
                str(self.runtime),
                *args,
                env={
                    "PATH": os.defpath,
                    "LANG": "C.UTF-8",
                    "GIT_CONFIG_NOSYSTEM": "1",
                    "GIT_CONFIG_GLOBAL": os.devnull,
                },
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            stdout, _ = await probe.communicate()
            if probe.returncode or stdout.decode().strip() != expected:
                raise ValueError(
                    "The Hermes comment runtime must be a clean checkout of runtime.lock"
                )
        if not self.python.is_file() or not os.access(self.python, os.X_OK):
            raise ValueError("The pinned Hermes comment interpreter is not installed")

    async def _retry_contention(self, operation, *args):
        delay = RETRY_INITIAL_SECONDS
        while True:
            try:
                # Settle the storage operation before shutdown can release the
                # singleton lock. The backoff itself remains cancellable.
                return await finish_on_cancel(operation(*args))
            except OperationalError as error:
                if not _sqlite_contention(error):
                    raise
                if delay == RETRY_INITIAL_SECONDS:
                    logger.warning(
                        "Hermes comment %s waiting for SQLite writer", operation.__name__
                    )
            await asyncio.sleep(delay)
            delay = min(delay * 2, RETRY_MAX_SECONDS)

    async def run(self) -> None:
        # Startup recovery runs under the singleton lock and precedes any claim.
        await self._retry_contention(self.work.recover_interrupted)
        while True:
            self.wake.clear()
            bound = await self._retry_contention(self.work.claim_next)
            if bound is None:
                # No polling: a concurrent commit sets this same event, even if
                # its DB write finished during the claim above.
                await self.wake.wait()
                continue
            try:
                outcome = await self.run_worker(bound)
            except asyncio.CancelledError:
                # Do not back off during shutdown. Leave an interrupted job for
                # startup reconciliation if the single finishing attempt is busy.
                try:
                    await finish_on_cancel(self.work.finish(bound, "failed"))
                except OperationalError as error:
                    if not _sqlite_contention(error):
                        raise
                raise
            except Exception as error:
                logger.warning(
                    "Hermes comment worker %s stopped (%s)", bound.id, type(error).__name__
                )
                outcome = "failed"
            try:
                await self._retry_contention(self.work.finish, bound, outcome)
            except Exception as error:
                # Never repeat a proposal write. A subsequent startup can
                # finalize an interrupted transaction with read-only recovery.
                logger.error(
                    "Hermes comment job %s could not finish (%s)", bound.id, type(error).__name__
                )

    async def run_worker(self, bound: BoundJob) -> str:
        with TemporaryDirectory(prefix="cp-comment-") as temporary:
            folder = Path(temporary)
            parent, child = socket.socketpair()
            process = writer = None
            try:
                key = self.settings.hermes_comment_api_key.get_secret_value()
                env = {
                    "PATH": os.defpath,
                    "LANG": "C.UTF-8",
                    "HOME": temporary,
                    "TMPDIR": temporary,
                    "HERMES_HOME": str(folder / "home"),
                    "HERMES_INSTALL_STATE_DIR": str(folder / "install"),
                    "HERMES_DISABLE_LAZY_INSTALLS": "1",
                    "CP_COMMENT_MODEL": self.settings.hermes_comment_model,
                    "CP_COMMENT_BASE_URL": self.base_url,
                    "CP_COMMENT_PROVIDER_KEY": key,
                    "CP_COMMENT_PROVIDER_PORT": str(self.provider_port),
                }
                async with asyncio.timeout(self.settings.hermes_comment_timeout_seconds):
                    process = await asyncio.create_subprocess_exec(
                        str(self.python),
                        "-IB",
                        str(self.integration / "launch.py"),
                        str(self.runtime),
                        str(child.fileno()),
                        str(self.settings.hermes_comment_timeout_seconds - 1),
                        env=env,
                        cwd=folder,
                        pass_fds=(child.fileno(),),
                        start_new_session=True,
                        stdin=asyncio.subprocess.DEVNULL,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                    )
                    child.close()
                    reader, writer = await asyncio.open_connection(sock=parent, limit=MAX_REQUEST)
                    outcome = await self.serve(bound, reader, writer)
                    return outcome if await process.wait() == 0 else "failed"
            finally:
                child.close()
                if writer is not None:
                    writer.close()
                else:
                    parent.close()
                if process is not None and process.returncode is None:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    await process.wait()

    async def serve(self, bound, reader, writer) -> str:
        revision = None
        outcome = None
        attempted = False
        thread_read = False
        for _ in range(MAX_CALLS):
            line = await reader.readline()
            if not line or len(line) > MAX_REQUEST:
                break
            frame = json.loads(line)
            if not isinstance(frame, dict):
                break
            if set(frame) == {"done"}:
                if outcome is not None:
                    return outcome
                if thread_read and frame["done"] in ("ambiguous", "unsupported"):
                    return frame["done"]
                break
            if set(frame) != {"tool", "args"} or not isinstance(frame["args"], dict):
                break
            tool, args = frame["tool"], frame["args"]
            try:
                if tool == "read_thread" and not args and not attempted:
                    result = await self.work.read_thread(bound)
                    thread_read = True
                elif tool == "read_scene" and not args and thread_read and not attempted:
                    result, revision = await self.work.read_scene(bound)
                elif tool == "create_proposal" and revision is not None and not attempted:
                    attempted = True
                    result = await self.work.publish(bound, revision, args)
                    outcome = "saved"
                else:
                    raise ToolRejected("Tool or arguments are not allowed in this job state")
                response = {"ok": True, "result": result}
            except JobStale as error:
                attempted, outcome = True, "stale"
                response = {"ok": False, "error": str(error)}
            except ToolRejected as error:
                if attempted and outcome is None:
                    outcome = "failed"
                response = {"ok": False, "error": str(error)}
            encoded = (json.dumps(response, allow_nan=False, separators=(",", ":")) + "\n").encode()
            if len(encoded) > MAX_RESPONSE:
                raise ToolRejected(
                    "The graph exceeds the worker transport limit; no partial graph was sent"
                )
            writer.write(encoded)
            await writer.drain()
        return outcome or "failed"
