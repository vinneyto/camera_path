import argparse
import asyncio
import getpass

from fastapi import HTTPException

from camera_path.config import settings
from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.repositories.auth import AuthRepository
from camera_path.services.auth import (
    MAX_EDITOR_PASSWORD_LENGTH,
    MIN_EDITOR_PASSWORD_LENGTH,
    AuthService,
)
from camera_path.services.auth_email import normalize_email


def run() -> None:
    parser = argparse.ArgumentParser(
        description="Create/replace the single editor and revoke sessions"
    )
    parser.add_argument("username")
    parser.add_argument(
        "--bootstrap",
        action="store_true",
        help="Create the first editor for browser password setup",
    )
    args = parser.parse_args()
    try:
        args.username = normalize_email(args.username)
    except ValueError as error:
        parser.error(str(error))
    password = None
    if not args.bootstrap:
        password = getpass.getpass("Password: ")
        if not MIN_EDITOR_PASSWORD_LENGTH <= len(password) <= MAX_EDITOR_PASSWORD_LENGTH:
            parser.error(
                f"Password must contain {MIN_EDITOR_PASSWORD_LENGTH}–"
                f"{MAX_EDITOR_PASSWORD_LENGTH} characters"
            )
        if password != getpass.getpass("Repeat password: "):
            parser.error("Passwords do not match")

    async def create() -> None:
        engine, sessions = create_engine_and_session_factory(settings.database_url)
        try:
            await AuthService(AuthRepository(sessions), settings).create_editor(
                args.username, password
            )
        finally:
            await engine.dispose()

    try:
        asyncio.run(create())
    except HTTPException as error:
        parser.exit(1, f"{error.detail}\n")
    if args.bootstrap:
        print("Editor initialized for browser password setup.")
    else:
        print("Editor saved; existing sessions revoked.")
