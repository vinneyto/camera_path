import asyncio
import hmac
import logging
import secrets
from uuid import uuid4

from fastapi import HTTPException

from camera_path.persistence.records import PasswordResetRecord
from camera_path.repositories.auth import EDITOR_ID
from camera_path.services.auth import PASSWORD_HASH, AuthService
from camera_path.services.auth_email import normalize_email
from camera_path.services.second_factor import SecondFactorDeliveryError

logger = logging.getLogger(__name__)

PASSWORD_RESET_CODE_LENGTH = 8
RESET_TTL = 300
RESET_COOLDOWN = 60
RESET_ATTEMPTS = 5


class PasswordResetService:
    def __init__(self, auth: AuthService) -> None:
        self.auth = auth
        self.repository = auth.repository

    def _challenge_digest(self, challenge_id: str) -> str:
        return self.auth.digest(f"password-reset:challenge:{challenge_id}")

    def _code_digest(self, challenge_id: str, code: str) -> str:
        return self.auth.digest(f"password-reset:code:{challenge_id}:{code}")

    async def request(self, source: str) -> tuple[str, bool]:
        limited = await self.auth.rate_limited("password-reset-request", source, sending=True)
        # Every request gets a fresh opaque ID, even when it will not send anything.
        return secrets.token_urlsafe(32), not limited

    async def deliver(self, username: str, challenge_id: str) -> None:
        """Resolve eligibility and contact the provider only after the HTTP response."""
        try:
            email = normalize_email(username)
        except ValueError:
            return
        factor = self.auth.factor
        if factor is None or factor.channel != self.auth.second_factor:
            return
        code = str(secrets.randbelow(10**PASSWORD_RESET_CODE_LENGTH)).zfill(
            PASSWORD_RESET_CODE_LENGTH
        )
        challenge_digest = self._challenge_digest(challenge_id)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            if editor is None or editor.username != email:
                return
            now = self.auth.now()
            record = await session.get(PasswordResetRecord, editor.id)
            if record is not None and record.resend_at > now:
                return
            recipient = await factor.recipient(session, editor)
            if recipient is None:
                return
            if record is None:
                record = PasswordResetRecord(editor_id=editor.id)
                session.add(record)
            record.credential_version = editor.credential_version
            record.provider = factor.channel
            record.challenge_digest = challenge_digest
            record.code_digest = self._code_digest(challenge_id, code)
            record.expires_at = now + RESET_TTL
            record.resend_at = now + RESET_COOLDOWN
            record.attempts = 0
            record.delivered = False
        try:
            await factor.send_code(recipient, code, purpose="password reset")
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

    async def complete(self, challenge_id: str, code: str, password: str, source: str) -> None:
        if await self.auth.rate_limited("password-reset-complete", source):
            raise HTTPException(
                429, "Too many password reset attempts; retry later", headers={"Retry-After": "60"}
            )
        challenge_digest = self._challenge_digest(challenge_id)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            record = await session.get(PasswordResetRecord, EDITOR_ID)
            if (
                editor is not None
                and record is not None
                and record.delivered
                and record.attempts < RESET_ATTEMPTS
                and record.expires_at > self.auth.now()
                and record.provider == self.auth.second_factor
                and record.credential_version == editor.credential_version
                and hmac.compare_digest(record.challenge_digest, challenge_digest)
            ):
                record.attempts += 1
                if hmac.compare_digest(record.code_digest, self._code_digest(challenge_id, code)):
                    editor.password_hash = await asyncio.to_thread(PASSWORD_HASH.hash, password)
                    editor.credential_version = str(uuid4())
                    await self.repository.revoke_credentials(session)
                    return
        # An incorrect code still commits the attempt counter.
        raise HTTPException(400, "Invalid or expired password reset code; request a new code")
