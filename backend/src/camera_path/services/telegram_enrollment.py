import hmac
import logging
import re
import secrets
from dataclasses import dataclass
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import (
    EditorRecord,
    EditorSessionRecord,
    LinkedIdentityRecord,
    TelegramEnrollmentRecord,
)
from camera_path.repositories.auth import EDITOR_ID
from camera_path.services.auth import AuthService
from camera_path.services.telegram_bot import TelegramApiError, TelegramBot

logger = logging.getLogger(__name__)
ENROLLMENT_TTL = 300
TOKEN_PATTERN = r"[A-Za-z0-9_-]{43}"


@dataclass(frozen=True)
class PrivateStart:
    token: str
    external_user_id: str
    chat_id: str
    username: str | None


class TelegramEnrollment:
    def __init__(self, auth: AuthService, bot: TelegramBot | None) -> None:
        self.auth = auth
        self.bot = bot
        self.repository = auth.repository

    @property
    def available(self) -> bool:
        return self.bot is not None and self.auth.second_factor in {"email", "telegram"}

    @property
    def can_unlink(self) -> bool:
        return self.available and self.auth.second_factor != "telegram"

    def configured_bot(self) -> TelegramBot:
        if self.bot is None:
            raise HTTPException(409, "Telegram is not configured")
        return self.bot

    def link_url(self, token: str) -> str:
        return f"https://t.me/{self.configured_bot().username}?start={token}"

    def token_digest(self, token: str) -> str:
        return self.auth.digest(f"telegram:link:{token}")

    def code_digest(self, token_digest: str, code: str) -> str:
        return self.auth.digest(f"telegram:confirm:{token_digest}:{code}")

    async def identity(self) -> LinkedIdentityRecord | None:
        async with self.repository.sessions() as session:
            return await session.get(LinkedIdentityRecord, (EDITOR_ID, "telegram"))

    async def _begin(
        self, session: AsyncSession, editor: EditorRecord, session_id: str | None
    ) -> str:
        bot = self.configured_bot()
        token = secrets.token_urlsafe(32)
        now = self.auth.now()
        await session.execute(
            delete(TelegramEnrollmentRecord).where(
                (TelegramEnrollmentRecord.expires_at <= now)
                | (TelegramEnrollmentRecord.session_id == session_id)
            )
        )
        session.add(
            TelegramEnrollmentRecord(
                token_digest=self.token_digest(token),
                session_id=session_id,
                credential_version=editor.credential_version,
                bot_id=bot.id,
                expires_at=now + ENROLLMENT_TTL,
                attempts=0,
                delivered=False,
            )
        )
        return token

    async def start(
        self, session_id: str, challenge_id: str, code: str, source: str, *, unlink: bool = False
    ) -> str | None:
        if not self.available or (unlink and not self.can_unlink):
            raise HTTPException(409, "A verified Telegram destination is required for this account")
        await self.auth.throttle("telegram-step-up", source)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.auth.consume_challenge(
                session, challenge_id, code, session_id=session_id
            )
            if editor is not None:
                if not unlink:
                    return await self._begin(session, editor, session_id)
                await session.execute(
                    delete(LinkedIdentityRecord).where(
                        LinkedIdentityRecord.editor_id == editor.id,
                        LinkedIdentityRecord.provider == "telegram",
                    )
                )
                await session.execute(delete(TelegramEnrollmentRecord))
                return None
        raise HTTPException(400, "Invalid or expired verification code")

    async def begin_recovery(self) -> str:
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            if editor is None:
                raise HTTPException(409, "Create the editor first")
            return await self._begin(session, editor, None)

    async def _current(
        self, session: AsyncSession, token_digest: str, bot_id: str
    ) -> tuple[TelegramEnrollmentRecord, EditorRecord] | None:
        record = await session.get(TelegramEnrollmentRecord, token_digest)
        editor = await self.repository.editor(session)
        if (
            record is None
            or editor is None
            or record.bot_id != bot_id
            or record.expires_at <= self.auth.now()
            or record.credential_version != editor.credential_version
        ):
            return None
        if record.session_id is not None and not await self.auth.session_is_active(
            session, record.session_id
        ):
            return None
        return record, editor

    async def receive_start(self, start: PrivateStart) -> None:
        bot = self.configured_bot()
        token_digest = self.token_digest(start.token)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            current = await self._current(session, token_digest, bot.id)
            if current is None:
                return
            record, _ = current
            if record.code_digest is not None:
                if not record.delivered and bot.transport == "polling":
                    logger.warning("Previous Telegram delivery is unconfirmed. Open a new link.")
                return
            if record.external_user_id is not None and (
                record.external_user_id != start.external_user_id
                or record.private_chat_id != start.chat_id
            ):
                return
            code = f"{secrets.randbelow(1_000_000):06d}"
            record.code_digest = self.code_digest(token_digest, code)
            record.external_user_id = start.external_user_id
            record.username = start.username
            record.private_chat_id = start.chat_id
        try:
            await bot.send_message(
                start.chat_id,
                f"Your Camera Path Telegram linking code is {code}. "
                "Enter it where you started linking. It expires with the link.",
            )
        except TelegramApiError as error:
            if error.can_retry_delivery:
                # Telegram rejected the send, or no connection was made. Keep the
                # destination bound and allow the same chat to try delivery again.
                async with self.repository.sessions.begin() as session:
                    await self.repository.lock_editor(session)
                    current = await self._current(session, token_digest, bot.id)
                    if current is not None:
                        current[0].code_digest = None
            raise
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            current = await self._current(session, token_digest, bot.id)
            if current is not None:
                current[0].delivered = True

    async def complete(self, token: str, code: str, session_id: str | None) -> LinkedIdentityRecord:
        bot = self.configured_bot()
        if not re.fullmatch(TOKEN_PATTERN, token):
            raise HTTPException(400, "Invalid or expired Telegram link")
        token_digest = self.token_digest(token)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            current = await self._current(session, token_digest, bot.id)
            if current is None or current[0].session_id != session_id or current[0].attempts >= 5:
                raise HTTPException(400, "Invalid or expired Telegram link")
            record, editor = current
            if not record.delivered:
                raise HTTPException(409, "Open the bot from the link to receive a code")
            record.attempts += 1
            if (
                record.code_digest
                and record.external_user_id
                and record.private_chat_id
                and hmac.compare_digest(record.code_digest, self.code_digest(token_digest, code))
            ):
                identity = await session.get(LinkedIdentityRecord, (editor.id, "telegram"))
                if identity is None:
                    identity = LinkedIdentityRecord(editor_id=editor.id, provider="telegram")
                    session.add(identity)
                identity.external_user_id = record.external_user_id
                identity.username = record.username
                identity.private_chat_id = record.private_chat_id
                identity.verified_at = self.auth.now()
                # A new destination invalidates every pending challenge for the singleton editor.
                if session_id is None:
                    editor.credential_version = str(uuid4())
                    await self.repository.revoke_credentials(session)
                else:
                    await self.repository.clear_challenges(session)
                    if self.auth.second_factor == "telegram":
                        await session.execute(
                            delete(EditorSessionRecord).where(EditorSessionRecord.id != session_id)
                        )
                return identity
        raise HTTPException(400, "Invalid Telegram linking code")
