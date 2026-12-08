import argparse
import asyncio
import getpass

from fastapi import HTTPException

from camera_path.config import settings
from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.repositories.auth import AuthRepository
from camera_path.services.auth import AuthService
from camera_path.services.second_factor import SecondFactorDeliveryError
from camera_path.services.telegram_bot import TelegramBot
from camera_path.services.telegram_enrollment import TelegramEnrollment


async def enroll(bot: TelegramBot) -> None:
    engine, sessions = create_engine_and_session_factory(settings.database_url)
    try:
        enrollment = TelegramEnrollment(AuthService(AuthRepository(sessions), settings), bot)
        token = await enrollment.begin_recovery()
        print("Open this private link in Telegram within five minutes:")
        print(enrollment.link_url(token), flush=True)
        code = await asyncio.to_thread(getpass.getpass, "Telegram linking code: ")
        identity = await enrollment.complete(token, code.strip(), None)
        print(f"Linked Telegram user {identity.external_user_id}. Existing credentials revoked.")
    finally:
        await engine.dispose()


def run() -> None:
    parser = argparse.ArgumentParser(description="Administer the Camera Path Telegram bot")
    commands = parser.add_subparsers(dest="action", required=True)
    register = commands.add_parser("register-webhook", help="Register the public backend webhook")
    register.add_argument("url", help="Full HTTPS URL of /api/v1/auth/telegram/webhook")
    commands.add_parser("enroll", help="Enroll or recover the editor's Telegram account")
    args = parser.parse_args()
    bot = TelegramBot.from_settings(settings)
    if bot is None:
        parser.error("Configure the Telegram bot in the backend environment first")
    try:
        if args.action == "register-webhook":
            asyncio.run(bot.set_webhook(args.url))
            print("Telegram webhook registered.")
        else:
            asyncio.run(enroll(bot))
    except HTTPException as error:
        parser.exit(1, f"{error.detail}\n")
    except SecondFactorDeliveryError:
        parser.exit(1, "Telegram rejected the webhook configuration or is unavailable.\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
