import asyncio
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from sqlalchemy.engine import make_url

from camera_path.services.second_factor import SecondFactorDeliveryError
from camera_path.services.telegram_bot import TelegramApiError, TelegramBot
from camera_path.services.telegram_enrollment import TelegramEnrollment
from camera_path.services.telegram_updates import process_telegram_update

logger = logging.getLogger(__name__)


class TelegramPollingError(Exception):
    pass


@contextmanager
def poller_lock(database_url: str, bot: TelegramBot) -> Iterator[None]:
    """Share the lock across CLI processes and containers using the SQLite volume."""
    try:
        import fcntl
    except ImportError:
        raise TelegramPollingError(
            "Telegram polling requires file locking on a Unix host"
        ) from None

    database = make_url(database_url)
    if (
        database.get_backend_name() != "sqlite"
        or not database.database
        or database.database == ":memory:"
        or database.query.get("uri")
    ):
        raise TelegramPollingError("Configure a persistent SQLite file for Telegram polling")
    lock = Path(database.database).resolve().with_name(f".telegram-poller-{bot.id}.lock")
    try:
        handle = lock.open("a")
    except OSError:
        raise TelegramPollingError("Allow the poller to write to the SQLite directory") from None
    with handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise TelegramPollingError("A poller already holds this bot's lock") from None
        except OSError:
            raise TelegramPollingError(
                "Telegram polling requires a lockable SQLite volume"
            ) from None
        yield


def _operator_error(error: TelegramApiError) -> TelegramPollingError:
    if error.status == 409:
        return TelegramPollingError(
            "Telegram rejected polling. Check for a registered webhook or another poller "
            "using this bot."
        )
    if error.status in {401, 403, 404}:
        return TelegramPollingError("Telegram rejected the bot credentials. Check the bot token.")
    return TelegramPollingError(f"Telegram rejected the polling request (HTTP {error.status})")


async def _backoff(error: TelegramApiError, delay: int) -> int:
    wait = error.retry_after or delay
    logger.warning("Telegram is temporarily unavailable. Retrying in %s seconds.", wait)
    await asyncio.sleep(wait)
    return min(delay * 2, 30)


def _retryable_request(error: TelegramApiError) -> bool:
    return error.status is None or error.status in {408, 429} or error.status >= 500


def _update_id(update: object) -> int:
    update_id = update.get("update_id") if isinstance(update, dict) else None
    if type(update_id) is not int or not 0 < update_id < 2**63 - 1:
        raise TelegramPollingError("Telegram returned an update without a valid offset")
    return update_id


async def _deliver(enrollment: TelegramEnrollment, update: object) -> None:
    delay = 1
    while True:
        try:
            await process_telegram_update(enrollment, update)
        except TelegramApiError as error:
            if error.status in {401, 404, 409}:
                raise _operator_error(error) from None
            if error.can_retry_delivery:
                delay = await _backoff(error, delay)
                continue
            logger.warning("Telegram could not confirm linking-code delivery. Open a new link.")
        except SecondFactorDeliveryError:
            logger.warning("Telegram could not confirm linking-code delivery. Open a new link.")
        return


async def poll_updates(bot: TelegramBot, enrollment: TelegramEnrollment) -> None:
    if bot.transport != "polling":
        raise TelegramPollingError("Set CAMERA_PATH_AUTH_TELEGRAM_TRANSPORT=polling first")
    delay = 1
    while True:
        try:
            if await bot.has_webhook():
                raise TelegramPollingError(
                    "This bot has a webhook. Stop its receiver, then explicitly run "
                    "telegram-auth delete-webhook to switch to polling."
                )
            break
        except TelegramApiError as error:
            if not _retryable_request(error):
                raise _operator_error(error) from None
            delay = await _backoff(error, delay)

    logger.info("Telegram poller started.")
    offset = None
    delay = 1
    while True:
        try:
            updates = await bot.get_updates(offset)
        except TelegramApiError as error:
            if not _retryable_request(error):
                raise _operator_error(error) from None
            # The previous request might have acknowledged the batch. Ask for
            # Telegram's remaining queue and let enrollment deduplicate replays.
            offset = None
            delay = await _backoff(error, delay)
            continue
        delay = 1
        offset = None
        for update in sorted(updates, key=_update_id):
            update_id = _update_id(update)
            if offset is None or update_id >= offset:
                await _deliver(enrollment, update)
                offset = update_id + 1
