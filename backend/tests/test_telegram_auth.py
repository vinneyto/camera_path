import json
from io import BytesIO
from unittest.mock import Mock
from urllib.error import HTTPError

import pytest
from pydantic import ValidationError

from camera_path.api import create_app
from camera_path.config import Settings
from camera_path.services.second_factor import SecondFactorDeliveryError
from camera_path.services.telegram_bot import TelegramBot, TelegramSecondFactor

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
    opener = Mock()
    opener.open.return_value = BytesIO(b'{"ok": true}')
    monkeypatch.setattr("camera_path.services.telegram_bot.build_opener", Mock(return_value=opener))
    bot = TelegramBot("CameraPathTestBot", BOT_TOKEN, WEBHOOK_SECRET)
    await TelegramSecondFactor(bot).send_code("4398046511109", "012345")
    request = opener.open.call_args.args[0]
    assert request.full_url == f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    assert json.loads(request.data) == {
        "chat_id": "4398046511109",
        "text": "Your Camera Path sign-in code is 012345. It expires in 5 minutes.",
    }
    opener.open.side_effect = HTTPError(request.full_url, 403, BOT_TOKEN, None, None)
    with pytest.raises(SecondFactorDeliveryError) as failure:
        await TelegramSecondFactor(bot).send_code("4398046511109", "012345")
    assert BOT_TOKEN not in str(failure.value)
    assert failure.value.__cause__ is None
