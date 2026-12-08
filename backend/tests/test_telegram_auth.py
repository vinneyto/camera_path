import json
from unittest.mock import Mock

import httpx
import pytest
from pydantic import ValidationError

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.services.second_factor import SecondFactorDeliveryError
from camera_path.services.telegram_bot import (
    POLL_TIMEOUT,
    TelegramApiError,
    TelegramBot,
    TelegramSecondFactor,
)

BOT_TOKEN = "123456:synthetic_token_used_for_testing"
WEBHOOK_SECRET = "synthetic_webhook_secret_for_local_test"
TELEGRAM = {
    "auth_telegram_bot_username": "CameraPathTestBot",
    "auth_telegram_bot_token": BOT_TOKEN,
    "auth_telegram_webhook_secret": WEBHOOK_SECRET,
}


@pytest.mark.parametrize("missing", TELEGRAM)
def test_production_telegram_requires_complete_configuration(missing):
    config = {**TELEGRAM, missing: None}
    with pytest.raises(ValidationError, match="Configure the Telegram bot") as failure:
        Settings(_env_file=None, environment="production", auth_second_factor="telegram", **config)
    assert BOT_TOKEN not in str(failure.value)
    assert WEBHOOK_SECRET not in str(failure.value)


def test_production_telegram_initializes_s3_without_ses(monkeypatch):
    boto3 = pytest.importorskip("boto3")
    session = Mock()
    monkeypatch.setattr(boto3, "Session", Mock(return_value=session))
    app = create_app(
        Settings(
            _env_file=None,
            environment="production",
            auth_second_factor="telegram",
            CAMERA_PATH_AWS_LIBRARY_STORAGE="s3",
            CAMERA_PATH_AWS_S3_BUCKET="test-library",
            **TELEGRAM,
        )
    )
    assert isinstance(app.state.auth_service.factor, TelegramSecondFactor)
    assert [call.args[0] for call in session.client.call_args_list] == ["s3"]


async def test_telegram_bot_request_and_sanitized_delivery_error(monkeypatch):
    requests = []
    reject = False

    def respond(request):
        requests.append(request)
        if reject:
            return httpx.Response(403, json={"ok": False, "description": BOT_TOKEN})
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(respond))
    bot = TelegramBot("CameraPathTestBot", BOT_TOKEN, WEBHOOK_SECRET)
    await TelegramSecondFactor(bot).send_code("4398046511109", "012345")
    assert str(requests[0].url) == f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    assert json.loads(requests[0].content) == {
        "chat_id": "4398046511109",
        "text": "Your Camera Path sign-in code is 012345. It expires in 5 minutes.",
    }
    reject = True
    with pytest.raises(SecondFactorDeliveryError) as failure:
        await TelegramSecondFactor(bot).send_code("4398046511109", "012345")
    assert BOT_TOKEN not in str(failure.value)
    assert failure.value.__cause__ is None


def test_polling_configuration_and_webhook_default():
    settings = Settings(
        _env_file=None,
        environment="production",
        auth_second_factor="telegram",
        auth_telegram_transport="polling",
        auth_telegram_bot_username="CameraPathTestBot",
        auth_telegram_bot_token=BOT_TOKEN,
    )
    bot = TelegramBot.from_settings(settings)
    assert bot is not None and bot.transport == "polling" and bot.webhook_secret is None
    assert Settings(_env_file=None).auth_telegram_transport == "webhook"


async def test_polling_rejects_webhook_even_with_a_matching_legacy_secret(monkeypatch):
    app = create_app(Settings(_env_file=None, auth_telegram_transport="polling", **TELEGRAM))
    process = Mock()
    monkeypatch.setattr("camera_path.routers.telegram_auth.process_telegram_update", process)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://test"
    ) as client:
        response = await client.post(
            "/api/v1/auth/telegram/webhook",
            headers={"X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET},
            json={"message": {}},
        )
    assert response.status_code == 403
    process.assert_not_called()


async def test_transport_requests_and_rate_limit_redaction(monkeypatch, caplog):
    requests = []
    rate_limit = False

    def respond(request):
        requests.append(request)
        if rate_limit:
            return httpx.Response(
                429,
                json={
                    "ok": False,
                    "description": BOT_TOKEN,
                    "parameters": {"retry_after": 13},
                },
            )
        response = {"getUpdates": [], "getWebhookInfo": {"url": ""}}
        return httpx.Response(
            200,
            json={"ok": True, "result": response.get(request.url.path.rsplit("/", 1)[-1], True)},
        )

    monkeypatch.setattr(httpx, "AsyncHTTPTransport", lambda **_: httpx.MockTransport(respond))
    bot = TelegramBot("CameraPathTestBot", BOT_TOKEN, transport="polling")
    with caplog.at_level("DEBUG"):
        assert not await bot.has_webhook()
        assert await bot.get_updates(None) == []
        assert await bot.get_updates(73) == []
        await bot.delete_webhook()
        with pytest.raises(ValueError, match="webhook transport"):
            await bot.set_webhook("https://api.example.test/webhook")
        webhook = TelegramBot("CameraPathTestBot", BOT_TOKEN, WEBHOOK_SECRET)
        await webhook.set_webhook("https://api.example.test/webhook")
        rate_limit = True
        with pytest.raises(TelegramApiError) as failure:
            await bot.get_updates(None)
    assert BOT_TOKEN not in caplog.text
    assert BOT_TOKEN not in str(failure.value)
    assert failure.value.status == 429 and failure.value.retry_after == 13
    assert "offset" not in json.loads(requests[1].content)
    assert json.loads(requests[2].content) == {
        "limit": 20,
        "timeout": POLL_TIMEOUT,
        "allowed_updates": ["message"],
        "offset": 73,
    }
    assert requests[2].extensions["timeout"]["read"] > POLL_TIMEOUT > 0
    assert json.loads(requests[3].content) == {"drop_pending_updates": False}
    assert json.loads(requests[4].content) == {
        "url": "https://api.example.test/webhook",
        "secret_token": WEBHOOK_SECRET,
        "allowed_updates": ["message"],
        "drop_pending_updates": False,
    }
