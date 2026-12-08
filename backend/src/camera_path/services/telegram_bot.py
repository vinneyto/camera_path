import asyncio
import json
from dataclasses import dataclass, field
from http.client import HTTPException
from typing import Literal
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.config import Settings
from camera_path.persistence.records import EditorRecord, LinkedIdentityRecord
from camera_path.services.auth_email import CodePurpose, code_message
from camera_path.services.second_factor import SecondFactorDeliveryError


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass
class TelegramBot:
    username: str
    token: str = field(repr=False)
    webhook_secret: str = field(repr=False)

    @property
    def id(self) -> str:
        return self.token.split(":", 1)[0]

    @classmethod
    def from_settings(cls, settings: Settings) -> "TelegramBot | None":
        username = settings.auth_telegram_bot_username
        token = settings.auth_telegram_bot_token
        secret = settings.auth_telegram_webhook_secret
        if username and token and secret:
            return cls(username, token.get_secret_value(), secret.get_secret_value())
        return None

    def _post(self, method: str, payload: dict) -> None:
        # urllib does not log the request URL, which includes the bot token.
        request = Request(
            f"https://api.telegram.org/bot{self.token}/{method}",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        try:
            with build_opener(NoRedirect()).open(request, timeout=5) as response:
                result = json.loads(response.read(32768))
            if isinstance(result, dict) and result.get("ok") is True:
                return
        except (URLError, OSError, HTTPException, ValueError):
            pass
        raise SecondFactorDeliveryError from None

    async def send_message(self, chat_id: str, message: str) -> None:
        await asyncio.to_thread(self._post, "sendMessage", {"chat_id": chat_id, "text": message})

    async def set_webhook(self, url: str) -> None:
        parsed = urlsplit(url)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or (parsed.username or parsed.password or parsed.query or parsed.fragment)
        ):
            raise ValueError("Provide the public HTTPS webhook URL")
        await asyncio.to_thread(
            self._post,
            "setWebhook",
            {"url": url, "secret_token": self.webhook_secret, "allowed_updates": ["message"]},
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
