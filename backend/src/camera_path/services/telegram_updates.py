import re
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from camera_path.services.telegram_enrollment import TOKEN_PATTERN, PrivateStart, TelegramEnrollment


class TelegramUser(BaseModel):
    id: int = Field(strict=True, gt=0, lt=2**63)
    is_bot: Literal[False]
    username: str | None = Field(default=None, max_length=32, pattern=r"^[A-Za-z0-9_]+$")


class TelegramChat(BaseModel):
    id: int = Field(strict=True, gt=0, lt=2**63)
    type: Literal["private"]


class TelegramMessage(BaseModel):
    sender: TelegramUser = Field(alias="from")
    chat: TelegramChat
    text: str = Field(min_length=1, max_length=100)


class TelegramUpdate(BaseModel):
    message: TelegramMessage


async def process_telegram_update(enrollment: TelegramEnrollment, raw: object) -> None:
    try:
        update = TelegramUpdate.model_validate(raw)
    except ValidationError:
        return
    message = update.message
    match = re.fullmatch(rf"/start ({TOKEN_PATTERN})", message.text)
    if match:
        await enrollment.receive_start(
            PrivateStart(
                match[1], str(message.sender.id), str(message.chat.id), message.sender.username
            )
        )
