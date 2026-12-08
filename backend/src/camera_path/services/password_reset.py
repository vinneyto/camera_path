import asyncio
import hmac
import logging
import secrets
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import (
    EditorPasswordSetupRecord,
    EditorRecord,
    LinkedIdentityRecord,
    PasswordResetRecord,
)
from camera_path.repositories.auth import EDITOR_ID
from camera_path.services.auth import PASSWORD_HASH, AuthService
from camera_path.services.auth_email import normalize_email
from camera_path.services.second_factor import SecondFactorDeliveryError
from camera_path.services.telegram_bot import TelegramSecondFactor

logger = logging.getLogger(__name__)

PASSWORD_RESET_CODE_LENGTH = 8
RESET_TTL = 300
RESET_COOLDOWN = 60
RESET_ATTEMPTS = 5
INVALID_PROOF = "Invalid credentials or expired code; request a new code"


class PasswordResetService:
    def __init__(self, auth: AuthService) -> None:
        self.auth = auth
        self.repository = auth.repository

    def _challenge_digest(self, challenge_id: str) -> str:
        return self.auth.digest(f"password-reset:challenge:{challenge_id}")

    def _code_digest(
        self, challenge_id: str, code: str, setup: EditorPasswordSetupRecord | None
    ) -> str:
        payload = f"password-reset:code:{challenge_id}:{code}"
        if setup is not None:
            payload += (
                f":telegram-setup:{setup.editor_id}:{setup.credential_version}"
                f":{setup.telegram_bot_id}:{setup.telegram_user_id}"
            )
        return self.auth.digest(payload)

    async def _telegram_setup(
        self, session: AsyncSession, editor: EditorRecord
    ) -> EditorPasswordSetupRecord | None:
        setup = await session.get(EditorPasswordSetupRecord, editor.id)
        return setup if setup is not None and setup.telegram_user_id is not None else None

    def _bound_to_telegram(self, setup: EditorPasswordSetupRecord, editor: EditorRecord) -> bool:
        factor = self.auth.factor
        return (
            self.auth.second_factor == "telegram"
            and isinstance(factor, TelegramSecondFactor)
            and setup.credential_version == editor.credential_version
            and setup.telegram_bot_id == factor.bot.id
        )

    def request(self) -> str:
        self.auth.signing_secret()
        # Every request gets a fresh opaque ID, even when it will not send anything.
        return secrets.token_urlsafe(32)

    async def deliver(
        self, username: str, current_password: str, challenge_id: str, source: str
    ) -> None:
        """Resolve eligibility and contact the provider only after the HTTP response."""
        try:
            email = normalize_email(username)
        except ValueError:
            return
        if await self.auth.rate_limited("password-reset-request", source, identifier=email):
            return
        factor = self.auth.factor
        if factor is None or factor.channel != self.auth.second_factor:
            return
        async with self.repository.sessions() as session:
            editor = await self.repository.editor(session)
        valid = await asyncio.to_thread(
            PASSWORD_HASH.verify, current_password, self.auth.password_hash_for_verification(editor)
        )
        if (
            editor is None
            or editor.username != email
            or not valid
            or not self.auth.password_usable(editor)
        ):
            return
        version = editor.credential_version
        code = str(secrets.randbelow(10**PASSWORD_RESET_CODE_LENGTH)).zfill(
            PASSWORD_RESET_CODE_LENGTH
        )
        challenge_digest = self._challenge_digest(challenge_id)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            if (
                editor is None
                or editor.credential_version != version
                or not self.auth.password_usable(editor)
            ):
                return
            now = self.auth.now()
            record = await session.get(PasswordResetRecord, editor.id)
            if record is not None and record.resend_at > now:
                return
            setup = await self._telegram_setup(session, editor)
            if setup is not None:
                if not self._bound_to_telegram(setup, editor):
                    return
                recipient = setup.telegram_user_id
            else:
                recipient = await factor.recipient(session, editor)
            if recipient is None:
                return
            if await self.auth.delivery_limited(session, "password-reset", source):
                return
            if record is None:
                record = PasswordResetRecord(editor_id=editor.id)
                session.add(record)
            record.credential_version = editor.credential_version
            record.provider = factor.channel
            record.challenge_digest = challenge_digest
            record.code_digest = self._code_digest(challenge_id, code, setup)
            record.expires_at = now + RESET_TTL
            record.resend_at = now + RESET_COOLDOWN
            record.attempts = 0
            record.delivered = False
        try:
            if setup is not None:
                assert isinstance(factor, TelegramSecondFactor)
                await factor.bot.require_private_chat(recipient)
            await factor.send_code(recipient, code, purpose="password change")
        except SecondFactorDeliveryError:
            logger.warning("Password reset code delivery failed through %s", factor.channel)
            return
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            record = await session.get(PasswordResetRecord, EDITOR_ID)
            if record is not None and hmac.compare_digest(
                record.challenge_digest, challenge_digest
            ):
                record.delivered = True

    async def complete(
        self, challenge_id: str, code: str, current_password: str, password: str, source: str
    ) -> None:
        if await self.auth.rate_limited("password-reset-complete", source):
            raise HTTPException(
                429, "Too many password reset attempts; retry later", headers={"Retry-After": "60"}
            )
        if hmac.compare_digest(current_password.encode(), password.encode()):
            raise HTTPException(400, "Choose a new password different from the current password")
        challenge_digest = self._challenge_digest(challenge_id)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            record = await session.get(PasswordResetRecord, EDITOR_ID)
            if (
                editor is not None
                and self.auth.password_usable(editor)
                and record is not None
                and record.delivered
                and record.attempts < RESET_ATTEMPTS
                and record.expires_at > self.auth.now()
                and record.provider == self.auth.second_factor
                and record.credential_version == editor.credential_version
                and hmac.compare_digest(record.challenge_digest, challenge_digest)
            ):
                record.attempts += 1
                setup = await self._telegram_setup(session, editor)
                if (
                    (setup is None or self._bound_to_telegram(setup, editor))
                    and hmac.compare_digest(
                        record.code_digest, self._code_digest(challenge_id, code, setup)
                    )
                    and await asyncio.to_thread(
                        PASSWORD_HASH.verify, current_password, editor.password_hash
                    )
                ):
                    password_hash = await asyncio.to_thread(PASSWORD_HASH.hash, password)
                    if record.expires_at <= self.auth.now() or not self.auth.password_usable(
                        editor
                    ):
                        raise HTTPException(400, INVALID_PROOF)
                    if setup is not None:
                        session.add(
                            LinkedIdentityRecord(
                                editor_id=editor.id,
                                provider="telegram",
                                external_user_id=setup.telegram_user_id,
                                private_chat_id=setup.telegram_user_id,
                                verified_at=self.auth.now(),
                            )
                        )
                    editor.password_hash = password_hash
                    editor.credential_version = str(uuid4())
                    editor.temporary_password_expires_at = None
                    await self.repository.revoke_credentials(session)
                    return
        # An incorrect code still commits the attempt counter.
        raise HTTPException(400, INVALID_PROOF)
