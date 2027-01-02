"""Run the private MCP listener and manage its project keys locally."""

import argparse
import asyncio
import json
import os
import signal
import socket
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import asdict
from pathlib import Path
from uuid import UUID

import uvicorn
from sqlalchemy.exc import SQLAlchemyError

from camera_path.config import settings
from camera_path.mcp_credentials import McpCredentials
from camera_path.mcp_server import create_mcp_app
from camera_path.repositories import ProjectNotFoundError, ProjectRepository


@contextmanager
def _private_listener(path: Path) -> Iterator[socket.socket]:
    if os.name != "posix":
        raise ValueError("The MCP listener requires a POSIX Unix socket.")
    if not path.is_absolute():
        raise ValueError("The MCP socket path must be absolute.")
    parent = path.parent.stat()
    if parent.st_uid != os.geteuid() or parent.st_mode & 0o027:
        raise ValueError(
            "The socket directory must be server-owned and restrict access to its owner and group."
        )

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(path))
        identity = path.lstat()
        try:
            path.chmod(0o660)
            listener.listen()
            yield listener
        finally:
            with suppress(FileNotFoundError):
                if os.path.samestat(identity, path.lstat()):
                    path.unlink()


async def _manage_key(args: argparse.Namespace) -> None:
    repository = ProjectRepository(settings.database_url)
    try:
        await repository.initialize()
        keys = McpCredentials(repository.session_factory)
        if args.action == "issue":
            key = await keys.issue(
                args.project_id,
                args.name,
                can_write=args.write,
                scene_read=args.scene_read,
                scene_write=args.scene_write,
            )
            print(json.dumps(asdict(key)))
        else:
            await keys.revoke(str(args.key_id))
    finally:
        await repository.close()


def run() -> None:
    parser = argparse.ArgumentParser(description="Private Camera Path MCP")
    actions = parser.add_subparsers(dest="action", required=True)
    serve = actions.add_parser("serve", help="Serve Streamable HTTP over a private Unix socket")
    serve.add_argument("--socket", type=Path, required=True)
    issue = actions.add_parser("issue", help="Issue a new bearer key for one project")
    issue.add_argument("--project-id", required=True)
    issue.add_argument("--name", required=True)
    issue.add_argument("--write", action="store_true", help="Allow the reversible speed change")
    issue.add_argument("--scene-read", action="store_true", help="Allow compact object lookup")
    issue.add_argument(
        "--scene-write", action="store_true", help="Allow scene object edits and lookup"
    )
    revoke = actions.add_parser("revoke", help="Revoke one key immediately")
    revoke.add_argument("key_id", type=UUID)
    args = parser.parse_args()
    try:
        if args.action == "serve":
            with _private_listener(args.socket) as listener:
                app = create_mcp_app(settings.database_url, settings.compile_tolerance)
                config = uvicorn.Config(app, proxy_headers=False, access_log=False, ws="none")
                # Uvicorn replays SIGTERM after shutdown. Let the socket context clean up.
                original = signal.signal(signal.SIGTERM, lambda *_: None)
                try:
                    uvicorn.Server(config).run(sockets=[listener])
                finally:
                    signal.signal(signal.SIGTERM, original)
        else:
            asyncio.run(_manage_key(args))
    except KeyboardInterrupt:
        return
    except ProjectNotFoundError:
        parser.error("Project not found.")
    except SQLAlchemyError:
        parser.exit(1, "Could not manage the MCP key. Check the database and migrations.\n")
    except (OSError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    run()
