"""Issue agent keys on a private Linux socket owned by the backend service."""

import argparse
import asyncio
import logging
import os
import signal
import socket
import stat
import struct
import sys
from contextlib import suppress
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError

from camera_path.config import settings
from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.repositories.auth import AuthRepository
from camera_path.services.api_keys import ApiKeyService, LocalAgentEditorRequired
from camera_path.services.auth import AuthService

DEFAULT_SOCKET = Path("/run/camera-path/agent-keys.sock")
logger = logging.getLogger(__name__)


async def _reply(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    *,
    agent_uid: int,
    keys: ApiKeyService,
    allow_destructive: bool = False,
) -> bytes:
    connection = writer.get_extra_info("socket")
    size = struct.calcsize("=iII")
    _, uid, _ = struct.unpack(
        "=iII", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, size)
    )
    async with asyncio.timeout(3):
        request = await reader.readline()
    if uid != agent_uid:
        return b"denied\n"
    if request != b"issue\n":
        return b"invalid-request\n"
    try:
        token = await keys.issue_local_agent(uid, allow_destructive=allow_destructive)
    except LocalAgentEditorRequired:
        return b"editor-required\n"
    except (HTTPException, SQLAlchemyError):
        logger.error("Local agent key issuance failed. Check backend credentials and migrations.")
        return b"issuer-unavailable\n"
    return f"ok {token}\n".encode("ascii")


async def _issue(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    *,
    agent_uid: int,
    keys: ApiKeyService,
    allow_destructive: bool,
) -> None:
    try:
        writer.write(
            await _reply(
                reader, writer, agent_uid=agent_uid, keys=keys, allow_destructive=allow_destructive
            )
        )
        await writer.drain()
    except (OSError, ValueError, TimeoutError):
        pass
    finally:
        writer.close()
        with suppress(OSError):
            await writer.wait_closed()


async def serve(
    socket_path: Path, agent_uid: int, keys: ApiKeyService, *, allow_destructive: bool = False
) -> None:
    if not sys.platform.startswith("linux") or not 0 < agent_uid < 2**32 - 1:
        raise ValueError("Configure the issuer on Linux with a non-root agent UID.")
    if not socket_path.is_absolute():
        raise ValueError("Configure an absolute issuer socket path.")
    directory = socket_path.parent.stat()
    if directory.st_uid != os.geteuid() or directory.st_mode & 0o022:
        raise ValueError("The socket directory must belong to the issuer and restrict writes.")
    # Explicit binding leaves an existing socket intact, including another issuer's listener.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        try:
            listener.bind(str(socket_path))
        except OSError:
            raise ValueError("Cannot bind the issuer socket. Check for a running issuer.") from None
        socket_identity = socket_path.lstat()
        try:
            # The operator's setting is authoritative for this UID. Remove a
            # previous grant before accepting even a single new socket request.
            if not allow_destructive:
                await keys.remove_local_agent_destructive_permission(agent_uid)
            socket_path.chmod(0o660)
            listener.listen()
            async with asyncio.TaskGroup() as clients:

                def connected(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
                    clients.create_task(
                        _issue(
                            reader,
                            writer,
                            agent_uid=agent_uid,
                            keys=keys,
                            allow_destructive=allow_destructive,
                        )
                    )

                async with await asyncio.start_unix_server(
                    connected, sock=listener, limit=64
                ) as server:
                    await server.serve_forever()
        finally:
            if socket_path.exists():
                current = socket_path.lstat()
                if stat.S_ISSOCK(current.st_mode) and os.path.samestat(socket_identity, current):
                    socket_path.unlink()


async def _run(socket_path: Path, agent_uid: int, *, allow_destructive: bool) -> None:
    engine, sessions = create_engine_and_session_factory(settings.database_url)
    try:
        auth = AuthService(AuthRepository(sessions), settings)
        auth.signing_secret()
        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        assert task is not None
        loop.add_signal_handler(signal.SIGTERM, task.cancel)
        try:
            await serve(
                socket_path, agent_uid, ApiKeyService(auth), allow_destructive=allow_destructive
            )
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
    finally:
        await engine.dispose()


def run() -> None:
    parser = argparse.ArgumentParser(description="Run the local Camera Path agent key issuer")
    parser.add_argument("--agent-uid", required=True, type=int)
    parser.add_argument("--socket", default=DEFAULT_SOCKET, type=Path)
    parser.add_argument(
        "--allow-destructive",
        action="store_true",
        help="Operator opt-in to destructive agent operations for the configured UID",
    )
    args = parser.parse_args()
    if not sys.platform.startswith("linux"):
        parser.error("The local key issuer requires Linux.")
    try:
        asyncio.run(_run(args.socket, args.agent_uid, allow_destructive=args.allow_destructive))
    except (KeyboardInterrupt, asyncio.CancelledError):
        return
    except HTTPException:
        parser.exit(1, "Configure the backend signing secret before starting the issuer.\n")
    except OSError:
        parser.exit(
            1, "Cannot access the issuer socket directory. Check its owner and permissions.\n"
        )
    except ValueError as error:
        parser.exit(1, f"{error}\n")
