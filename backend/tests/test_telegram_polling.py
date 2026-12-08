import asyncio
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import HTTPException

from camera_path.config import Settings
from camera_path.repositories import ProjectRepository
from camera_path.repositories.auth import AuthRepository
from camera_path.services.auth import AuthService
from camera_path.services.telegram_bot import TelegramApiError, TelegramBot
from camera_path.services.telegram_enrollment import PrivateStart, TelegramEnrollment
from camera_path.services.telegram_polling import TelegramPollingError, poll_updates


def private_update(update_id: int, **chat):
    return {
        "update_id": update_id,
        "message": {
            "from": {"id": 47, "is_bot": False},
            "chat": {"id": 48, "type": "private", **chat},
            "text": "/start " + "A" * 43,
        },
    }


async def test_acknowledges_only_processed_batches_and_replays_after_io_failure(monkeypatch):
    bot = Mock(transport="polling")
    bot.has_webhook = AsyncMock(return_value=False)
    bot.get_updates = AsyncMock(
        side_effect=[
            [
                private_update(6),
                private_update(2, type="group"),
                {"update_id": 4},
                private_update(6),
            ],
            TelegramApiError(503),
            [private_update(6)],
            [],
            TelegramApiError(409),
        ]
    )
    enrollment = Mock(receive_start=AsyncMock())
    sleep = AsyncMock()
    monkeypatch.setattr("camera_path.services.telegram_polling.asyncio.sleep", sleep)
    with pytest.raises(TelegramPollingError, match="another poller"):
        await poll_updates(bot, enrollment)
    assert [call.args[0] for call in bot.get_updates.await_args_list] == [None, 7, None, 7, None]
    assert enrollment.receive_start.await_count == 2
    sleep.assert_awaited_once_with(1)


async def test_retries_rejected_delivery_before_ack_and_honors_retry_after(monkeypatch):
    bot = Mock(transport="polling")
    bot.has_webhook = AsyncMock(return_value=False)
    bot.get_updates = AsyncMock(side_effect=[[private_update(8)], TelegramApiError(401)])
    enrollment = Mock(
        receive_start=AsyncMock(side_effect=[TelegramApiError(429, retry_after=17), None])
    )
    sleep = AsyncMock()
    monkeypatch.setattr("camera_path.services.telegram_polling.asyncio.sleep", sleep)
    with pytest.raises(TelegramPollingError, match="credentials"):
        await poll_updates(bot, enrollment)
    assert [call.args[0] for call in bot.get_updates.await_args_list] == [None, 9]
    assert enrollment.receive_start.await_count == 2
    sleep.assert_awaited_once_with(17)


async def test_invalid_update_envelope_stops_before_acknowledging_any_update():
    bot = Mock(
        transport="polling",
        has_webhook=AsyncMock(return_value=False),
        get_updates=AsyncMock(return_value=[private_update(8), {"message": {}}]),
    )
    enrollment = Mock(receive_start=AsyncMock())
    with pytest.raises(TelegramPollingError, match="valid offset"):
        await poll_updates(bot, enrollment)
    bot.get_updates.assert_awaited_once_with(None)
    enrollment.receive_start.assert_not_awaited()


async def test_existing_webhook_stops_poller_without_changing_registration():
    bot = Mock(
        transport="polling",
        has_webhook=AsyncMock(return_value=True),
        get_updates=AsyncMock(),
        delete_webhook=AsyncMock(),
        set_webhook=AsyncMock(),
    )
    with pytest.raises(TelegramPollingError, match="explicitly run telegram-auth delete-webhook"):
        await poll_updates(bot, Mock())
    bot.get_updates.assert_not_awaited()
    bot.delete_webhook.assert_not_awaited()
    bot.set_webhook.assert_not_awaited()


async def test_uncertain_send_is_deduplicated_after_restart(tmp_path, monkeypatch):
    repository = ProjectRepository(f"sqlite+aiosqlite:///{tmp_path / 'test.sqlite3'}")
    await repository.initialize()
    try:
        settings = Settings(
            _env_file=None,
            jwt_secret="synthetic-test-signing-key-of-at-least-32-bytes",
        )
        auth = AuthService(AuthRepository(repository.session_factory), settings)
        bot = TelegramBot(
            "CameraPathTestBot", "123456:synthetic_token_used_for_testing", transport="polling"
        )
        delivery = AsyncMock(side_effect=TelegramApiError(502))
        monkeypatch.setattr(bot, "send_message", delivery)
        await auth.issue_temporary_password("editor@example.test")
        enrollment = TelegramEnrollment(auth, bot)
        token = await enrollment.begin_recovery()
        start = PrivateStart(token, "47", "48", None)
        with pytest.raises(TelegramApiError):
            await enrollment.receive_start(start)

        restarted = TelegramEnrollment(auth, bot)
        await restarted.receive_start(start)
        delivery.assert_awaited_once()
        code = delivery.await_args.args[1].split(" code is ", 1)[1].split(".", 1)[0]
        with pytest.raises(HTTPException, match="Open the bot from the link"):
            await restarted.complete(token, code, None)
    finally:
        await repository.close()


async def test_cancel_pending_long_poll_closes_transport(monkeypatch):
    requested = asyncio.Event()
    cancelled = asyncio.Event()

    async def respond(request):
        if request.url.path.endswith("/getWebhookInfo"):
            return httpx.Response(200, json={"ok": True, "result": {"url": ""}})
        requested.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(respond))
    bot = TelegramBot(
        "CameraPathTestBot", "123456:synthetic_token_used_for_testing", transport="polling"
    )
    task = asyncio.create_task(poll_updates(bot, Mock()))
    await asyncio.wait_for(requested.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=1)
    assert cancelled.is_set()
