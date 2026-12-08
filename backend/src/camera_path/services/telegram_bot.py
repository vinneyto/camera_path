import asyncio
import json
import re
import ssl
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import urlsplit
from urllib.request import getproxies, proxy_bypass

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.config import Settings
from camera_path.persistence.records import EditorRecord, LinkedIdentityRecord
from camera_path.services.auth_email import CodePurpose, code_message
from camera_path.services.second_factor import SecondFactorDeliveryError

ALLOWED_UPDATES = ("message",)
API_HOST = "api.telegram.org"
TLS_CONTEXT = ssl.create_default_context()
MAX_RESPONSE_BYTES = 2**20
POLL_TIMEOUT = 20


def validate_user_id(value: str) -> str:
    if not re.fullmatch(r"[1-9][0-9]{0,15}", value) or int(value) >= 2**52:
        raise ValueError("Provide a positive numeric Telegram user ID")
    return value


class TelegramApiError(SecondFactorDeliveryError):
    """A redacted Bot API failure. Telegram puts the bot token in the request URL."""

    def __init__(
        self,
        status: int | None = None,
        *,
        retry_after: int | None = None,
        not_sent: bool = False,
    ) -> None:
        super().__init__("Telegram Bot API request failed")
        self.status = status
        self.retry_after = retry_after
        self.not_sent = not_sent

    @property
    def can_retry_delivery(self) -> bool:
        return self.not_sent or self.status == 429


@dataclass
class TelegramBot:
    username: str
    token: str = field(repr=False)
    webhook_secret: str | None = field(default=None, repr=False)
    transport: Literal["webhook", "polling"] = "webhook"

    @property
    def id(self) -> str:
        return self.token.split(":", 1)[0]

    @classmethod
    def from_settings(cls, settings: Settings) -> "TelegramBot | None":
        username = settings.auth_telegram_bot_username
        token = settings.auth_telegram_bot_token
        secret = settings.auth_telegram_webhook_secret
        if username and token:
            return cls(
                username,
                token.get_secret_value(),
                secret.get_secret_value() if secret else None,
                settings.auth_telegram_transport,
            )
        return None

    async def _post(self, method: str, payload: dict, *, read_timeout: int = 5) -> Any:
        # Use the transport directly so the HTTP client never logs the token-bearing URL.
        request = httpx.Request(
            "POST",
            f"https://{API_HOST}/bot{self.token}/{method}",
            json=payload,
            extensions={"timeout": httpx.Timeout(5, read=read_timeout).as_dict()},
        )
        status = None
        try:
            proxy = None if proxy_bypass(API_HOST) else getproxies().get("https")
            async with (
                asyncio.timeout(read_timeout + 5),
                httpx.AsyncHTTPTransport(verify=TLS_CONTEXT, proxy=proxy) as transport,
            ):
                response = await transport.handle_async_request(request)
                status = response.status_code
                data = bytearray()
                try:
                    async for chunk in response.aiter_bytes():
                        if len(data) + len(chunk) > MAX_RESPONSE_BYTES:
                            raise TelegramApiError()
                        data.extend(chunk)
                finally:
                    await response.aclose()
            result = json.loads(data)
        except (httpx.ConnectError, httpx.ConnectTimeout):
            # A connection failure happens before any request body is transmitted.
            raise TelegramApiError(not_sent=True) from None
        except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, ValueError, OSError):
            raise TelegramApiError(status if status and status >= 400 else None) from None

        if isinstance(result, dict):
            if response.is_success and result.get("ok") is True:
                return result.get("result")
            code = result.get("error_code")
            if status < 400 and type(code) is int and 400 <= code < 600:
                status = code
            parameters = result.get("parameters")
            delay = parameters.get("retry_after") if isinstance(parameters, dict) else None
            retry_after = delay if type(delay) is int and 0 < delay < 2**31 else None
            raise TelegramApiError(status if status >= 400 else None, retry_after=retry_after)
        raise TelegramApiError(status if status >= 400 else None)

    async def send_message(self, chat_id: str, message: str) -> None:
        await self._post("sendMessage", {"chat_id": chat_id, "text": message})

    async def require_private_chat(self, user_id: str) -> None:
        chat = await self._post("getChat", {"chat_id": user_id})
        if (
            not isinstance(chat, dict)
            or chat.get("type") != "private"
            or type(chat.get("id")) is not int
            or str(chat["id"]) != user_id
        ):
            raise TelegramApiError()

    async def get_updates(self, offset: int | None) -> list:
        payload: dict[str, Any] = {"timeout": POLL_TIMEOUT, "limit": 20}
        payload["allowed_updates"] = ALLOWED_UPDATES
        if offset is not None:
            payload["offset"] = offset
        result = await self._post("getUpdates", payload, read_timeout=POLL_TIMEOUT + 5)
        if not isinstance(result, list):
            raise TelegramApiError()
        return result

    async def has_webhook(self) -> bool:
        result = await self._post("getWebhookInfo", {})
        if not isinstance(result, dict) or not isinstance(result.get("url"), str):
            raise TelegramApiError()
        return bool(result["url"])

    async def delete_webhook(self) -> None:
        await self._post("deleteWebhook", {"drop_pending_updates": False})

    async def set_webhook(self, url: str) -> None:
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or (parsed.username or parsed.password or parsed.query or parsed.fragment)
        ):
            raise ValueError("Provide the public HTTPS webhook URL")
        if self.transport != "webhook" or not self.webhook_secret:
            raise ValueError("Configure Telegram webhook transport before registering a webhook")
        await self._post(
            "setWebhook",
            {
                "url": url,
                "secret_token": self.webhook_secret,
                "allowed_updates": ALLOWED_UPDATES,
                "drop_pending_updates": False,
            },
        )


class TelegramSecondFactor:
    channel: Literal["telegram"] = "telegram"

    def __init__(self, bot: TelegramBot) -> None:
        self.bot = bot

    async def recipient(self, session: AsyncSession, editor: EditorRecord) -> str | None:
        identity = await session.get(LinkedIdentityRecord, (editor.id, self.channel))
        return identity.private_chat_id if identity else None

    async def send_code(
        self, recipient: str, code: str, *, purpose: CodePurpose = "sign-in"
    ) -> None:
        await self.bot.send_message(recipient, code_message(code, purpose))
