"""Serve scoped event reads and opt-in work on an owner-private HTTP socket."""

import asyncio
import os
import socket
import stat
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from uvicorn.protocols.http.h11_impl import H11Protocol

from camera_path.routers.comment_event_work import router as work_router
from camera_path.routers.comment_events import router
from camera_path.services.comment_annotations import CommentAnnotations
from camera_path.services.comment_event_work import CommentEventWork
from camera_path.services.comment_events import CommentEvents


@asynccontextmanager
async def serve_comment_reader(
    path: Path, events: CommentEvents, annotations: CommentAnnotations,
    work: CommentEventWork | None = None,
) -> AsyncIterator[None]:
    parent = path.parent
    info = parent.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or stat.S_IMODE(info.st_mode) != 0o700
        or info.st_uid != os.geteuid()
        or parent.resolve(strict=True) != parent
    ):
        raise ValueError("Comment reader requires a non-symlink 0700 directory owned by the API")

    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, redirect_slashes=False)
    app.state.comment_events = events
    app.state.comment_event_annotations = annotations
    app.include_router(router)
    if work is not None:
        app.state.comment_event_work = work
        app.include_router(work_router)
    config = uvicorn.Config(
        app,
        http=H11Protocol,
        ws="none",
        lifespan="off",
        proxy_headers=False,
        log_config=None,
        access_log=False,
        timeout_graceful_shutdown=5,
    )
    config.load()
    server = uvicorn.Server(config)
    server.lifespan = config.lifespan_class(config)

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        # Never unlink an existing path, even if it is a socket. A second worker
        # must fail closed rather than take over an active listener's pathname.
        listener.bind(str(path))
        bound = path.lstat()
        try:
            path.chmod(0o600)
            # Uvicorn's ordinary UDS bind applies its own mode. Hand our pre-bound
            # socket to the HTTP protocol explicitly; do not install signal handlers.
            loop = asyncio.get_running_loop()
            server.servers = [
                await loop.create_unix_server(
                    lambda: H11Protocol(config, server.server_state, {}, _loop=loop),
                    sock=listener,
                )
            ]
            try:
                yield
            finally:
                await server.shutdown()
        finally:
            with suppress(FileNotFoundError):
                current = path.lstat()
                if (current.st_dev, current.st_ino) == (bound.st_dev, bound.st_ino):
                    path.unlink()