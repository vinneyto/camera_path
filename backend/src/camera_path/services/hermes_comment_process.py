"""One disposable worker and its guardian, shared by turns and connection tests."""

import asyncio
import os
import socket
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TypeVar

from camera_path.services.io import finish_on_cancel

MAX_REQUEST = 128 * 1024
WORKER_EXIT_GRACE_SECONDS = 3
PrepareWorker = Callable[[Path, int, int, int], tuple[tuple[str, ...], dict[str, str]]]
T = TypeVar("T")


async def run_isolated_worker(
    prepare: PrepareWorker,
    timeout: int,
    exchange: Callable[[asyncio.StreamReader, asyncio.StreamWriter], Awaitable[T]],
) -> T | None:
    with TemporaryDirectory(prefix="cp-comment-") as temporary:
        folder = Path(temporary)
        parent, child = socket.socketpair()
        # Only the backend owns the write end: EOF also works if it dies before fork.
        lifetime_read, lifetime_write = os.pipe()
        process = writer = None
        try:
            deadline = time.monotonic_ns() + timeout * 1_000_000_000
            argv, env = prepare(folder, child.fileno(), lifetime_read, deadline)

            async def start():
                nonlocal process
                process = await asyncio.create_subprocess_exec(
                    *argv,
                    env=env,
                    cwd=folder,
                    pass_fds=(child.fileno(), lifetime_read),
                    start_new_session=True,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )

            async with asyncio.timeout(timeout):
                await finish_on_cancel(start())
                child.close()
                reader, writer = await asyncio.open_connection(sock=parent, limit=MAX_REQUEST)
                result = await exchange(reader, writer)
                return result if await process.wait() == 0 else None
        finally:
            os.close(lifetime_write)
            os.close(lifetime_read)
            child.close()
            if writer is not None:
                writer.close()
            else:
                parent.close()
            if process is not None and process.returncode is None:
                await finish_on_cancel(_join_guardian(process))


async def _join_guardian(process) -> None:
    try:
        await asyncio.wait_for(process.wait(), WORKER_EXIT_GRACE_SECONDS)
    except TimeoutError:
        # Only the exact child; its worker is separately bound to its death.
        with suppress(ProcessLookupError):
            process.kill()
        await process.wait()
