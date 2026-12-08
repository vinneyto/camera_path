import argparse
import asyncio
import getpass
import logging
import signal

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError

from camera_path.config import settings
from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.repositories.auth import AuthRepository
from camera_path.services.auth import AuthService
from camera_path.services.second_factor import SecondFactorDeliveryError
from camera_path.services.telegram_bot import TelegramApiError, TelegramBot
from camera_path.services.telegram_enrollment import TelegramEnrollment
from camera_path.services.telegram_polling import TelegramPollingError, poll_updates, poller_lock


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


async def poll(bot: TelegramBot) -> None:
    if settings.auth_second_factor == "off":
        raise TelegramPollingError("Enable a second factor before running the Telegram poller")
    engine, sessions = create_engine_and_session_factory(settings.database_url)
    try:
        enrollment = TelegramEnrollment(AuthService(AuthRepository(sessions), settings), bot)
        enrollment.auth.signing_secret()
        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        assert task is not None
        with poller_lock(settings.database_url, bot):
            loop.add_signal_handler(signal.SIGTERM, task.cancel)
            try:
                await poll_updates(bot, enrollment)
            finally:
                loop.remove_signal_handler(signal.SIGTERM)
    finally:
        await engine.dispose()


def run() -> None:
    parser = argparse.ArgumentParser(description="Administer the Camera Path Telegram bot")
    commands = parser.add_subparsers(dest="action", required=True)
    register = commands.add_parser("register-webhook", help="Register the public backend webhook")
    register.add_argument("url", help="Full HTTPS URL of /api/v1/auth/telegram/webhook")
    commands.add_parser("poll", help="Receive Telegram enrollment updates using long polling")
    commands.add_parser(
        "delete-webhook", help="Remove this bot's webhook and retain pending updates"
    )
    commands.add_parser("enroll", help="Enroll or recover the editor's Telegram account")
    args = parser.parse_args()
    bot = TelegramBot.from_settings(settings)
    if bot is None:
        parser.error("Configure the Telegram bot in the backend environment first")
    try:
        if args.action == "poll":
            if bot.transport != "polling":
                parser.error("Set CAMERA_PATH_AUTH_TELEGRAM_TRANSPORT=polling first")
            logging.basicConfig(level=logging.INFO, format="%(message)s")
            asyncio.run(poll(bot))
        elif args.action == "delete-webhook":
            if bot.transport != "polling":
                parser.error("Set CAMERA_PATH_AUTH_TELEGRAM_TRANSPORT=polling first")
            asyncio.run(bot.delete_webhook())
            print("Telegram webhook removed. Pending updates retained.")
        elif args.action == "register-webhook":
            asyncio.run(bot.set_webhook(args.url))
            print("Telegram webhook registered.")
        else:
            asyncio.run(enroll(bot))
    except HTTPException as error:
        parser.exit(1, f"{error.detail}\n")
    except (KeyboardInterrupt, asyncio.CancelledError):
        return
    except TelegramPollingError as error:
        parser.exit(78, f"{error}\n")
    except SQLAlchemyError:
        parser.exit(
            1, "Telegram worker could not access SQLite. Check the database and migrations.\n"
        )
    except TelegramApiError as error:
        if error.status in {401, 403, 404}:
            parser.exit(1, "Telegram rejected the bot credentials. Check the bot token.\n")
        parser.exit(1, "Telegram could not update the webhook. Check the bot and retry.\n")
    except SecondFactorDeliveryError:
        parser.exit(1, "Telegram rejected the webhook configuration or is unavailable.\n")
    except ValueError as error:
        parser.exit(1, f"{error}\n")
