import argparse
import asyncio
import getpass
from urllib.parse import urlsplit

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
    parser.add_argument(
        "--telegram-user-id",
        metavar="ID",
        help="With --bootstrap, set the numeric Telegram user ID for browser setup codes",
    )
    args = parser.parse_args()
    try:
        args.username = normalize_email(args.username)
    except ValueError as error:
        parser.error(str(error))
    password = None
    if args.telegram_user_id is not None and not args.bootstrap:
        parser.error("--telegram-user-id requires --bootstrap")
    if args.bootstrap:
        try:
            web_url = urlsplit(settings.cli_web_url)
            if (
                web_url.scheme not in {"http", "https"}
                or (settings.environment == "production" and web_url.scheme != "https")
                or not web_url.hostname
                or web_url.port == 0
                or web_url.username is not None
                or web_url.password is not None
                or web_url.query
                or web_url.fragment
                or any(character.isspace() for character in settings.cli_web_url)
            ):
                raise ValueError
            recovery_url = f"{web_url.geturl().rstrip('/')}/password-recovery"
        except ValueError:
            parser.error("Set CAMERA_PATH_CLI_WEB_URL to the frontend URL (HTTPS in production)")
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
                args.username, password, telegram_user_id=args.telegram_user_id
            )
        finally:
            await engine.dispose()

    try:
        asyncio.run(create())
    except HTTPException as error:
        parser.exit(1, f"{error.detail}\n")
    except ValueError as error:
        parser.error(str(error))
    if args.bootstrap:
        print("Editor initialized for browser password setup.")
        print(f"Set your password at {recovery_url}")
        if args.telegram_user_id is not None:
            print(f"Open https://t.me/{settings.auth_telegram_bot_username} and press Start first.")
    else:
        print("Editor saved; existing sessions revoked.")
