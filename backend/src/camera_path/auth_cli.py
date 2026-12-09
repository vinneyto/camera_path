import argparse
import asyncio
import getpass
from contextlib import asynccontextmanager, suppress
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


@asynccontextmanager
async def editor_service():
    engine, sessions = create_engine_and_session_factory(settings.database_url)
    try:
        yield AuthService(AuthRepository(sessions), settings)
    finally:
        await engine.dispose()


def sign_in_url() -> str:
    url = urlsplit(settings.cli_web_url)
    if (
        url.scheme not in {"http", "https"}
        or (settings.environment == "production" and url.scheme != "https")
        or not url.hostname
        or url.port == 0
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
        or any(character.isspace() for character in settings.cli_web_url)
    ):
        raise ValueError("Set CAMERA_PATH_CLI_WEB_URL to the frontend URL (HTTPS in production)")
    return url.geturl().rstrip("/")


def run() -> None:
    parser = argparse.ArgumentParser(description="Create the single editor")
    parser.add_argument("username", metavar="EMAIL")
    parser.add_argument(
        "--generate-temporary-password",
        "--bootstrap",
        action="store_true",
        dest="temporary",
        help="Generate a one-day password for sign-in with MFA",
    )
    parser.add_argument(
        "--recover",
        action="store_true",
        help="Replace the specified existing editor's password with a temporary password",
    )
    parser.add_argument(
        "--telegram-user-id",
        metavar="ID",
        help="Select the pending recipient for Telegram setup codes",
    )
    args = parser.parse_args()
    if not args.temporary and (args.recover or args.telegram_user_id is not None):
        parser.error("--recover and --telegram-user-id require --generate-temporary-password")
    try:
        username = normalize_email(args.username)
        url = sign_in_url() if args.temporary else None
    except ValueError as error:
        parser.error(str(error))
    if not args.temporary:
        password = getpass.getpass("Password: ")
        if not MIN_EDITOR_PASSWORD_LENGTH <= len(password) <= MAX_EDITOR_PASSWORD_LENGTH:
            parser.error(
                f"Password must contain {MIN_EDITOR_PASSWORD_LENGTH}–"
                f"{MAX_EDITOR_PASSWORD_LENGTH} characters"
            )
        if password != getpass.getpass("Repeat password: "):
            parser.error("Passwords do not match")

    async def create() -> str | None:
        async with editor_service() as service:
            if args.temporary:
                return await service.issue_temporary_password(
                    username, telegram_user_id=args.telegram_user_id, recover=args.recover
                )
            await service.create_editor(username, password)
            return None

    try:
        generated = asyncio.run(create())
    except HTTPException as error:
        parser.exit(1, f"{error.detail}\n")
    except ValueError as error:
        parser.error(str(error))

    if generated is None:
        print("Editor created.")
        return
    print(f"Temporary password: {generated}")
    print(f"Sign in with MFA at {url}. The temporary password expires in 24 hours.")
    print("Share it privately with the editor.")
    print(f"After sign-in, choose a new password at {url}/change-password.")
    if args.telegram_user_id is not None:
        print(f"Open https://t.me/{settings.auth_telegram_bot_username} and press Start first.")


def run_delete() -> None:
    parser = argparse.ArgumentParser(description="Delete an editor's authentication data")
    parser.add_argument("username", metavar="EMAIL_OR_LEGACY_NAME")
    parser.add_argument("--yes", action="store_true", help="Confirm deletion without prompting")
    args = parser.parse_args()
    username = args.username
    if not 1 <= len(username) <= 128 or not username.isprintable():
        parser.error("Enter the editor's exact email or legacy username")
    with suppress(ValueError):
        username = normalize_email(username)

    if not args.yes and input(f"Type {username} to confirm editor deletion: ").strip() != username:
        parser.exit(1, "Editor deletion cancelled.\n")

    async def delete() -> None:
        async with editor_service() as service:
            await service.delete_editor(username)

    try:
        asyncio.run(delete())
    except HTTPException as error:
        parser.exit(1, f"{error.detail}\n")
    print("Editor authentication data deleted. Projects and Library assets were preserved.")
