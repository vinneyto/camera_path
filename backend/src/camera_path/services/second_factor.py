from typing import Literal, Protocol

from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import EditorRecord
from camera_path.services.auth_email import AuthEmailError, AuthEmailSender

SecondFactorChannel = Literal["email", "telegram"]


class SecondFactorDeliveryError(Exception):
    pass


class SecondFactorProvider(Protocol):
    @property
    def channel(self) -> SecondFactorChannel: ...

    async def recipient(self, session: AsyncSession, editor: EditorRecord) -> str | None: ...

    async def send_code(self, recipient: str, code: str) -> None: ...


class EmailSecondFactor:
    channel: Literal["email"] = "email"

    def __init__(self, sender: AuthEmailSender) -> None:
        self.sender = sender

    async def recipient(self, session: AsyncSession, editor: EditorRecord) -> str:
        return editor.username

    async def send_code(self, recipient: str, code: str) -> None:
        try:
            await self.sender.send_code(recipient, code)
        except AuthEmailError:
            raise SecondFactorDeliveryError from None
