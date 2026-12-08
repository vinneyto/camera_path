import asyncio
import hashlib
import hmac
import logging
import secrets
from datetime import UTC, datetime
from uuid import uuid4

import jwt
from fastapi import HTTPException
from pwdlib import PasswordHash
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.config import Settings
from camera_path.persistence.records import (
    AuthChallengeRecord,
    EditorPasswordSetupRecord,
    LinkedIdentityRecord,
)
from camera_path.repositories.auth import EDITOR_ID, AuthRepository
from camera_path.services.auth_email import normalize_email
from camera_path.services.second_factor import SecondFactorDeliveryError, SecondFactorProvider
from camera_path.services.telegram_bot import TelegramBot, validate_user_id

logger = logging.getLogger(__name__)

PASSWORD_HASH = PasswordHash.recommended()
DUMMY_HASH = PASSWORD_HASH.hash(uuid4().hex)
MIN_EDITOR_PASSWORD_LENGTH = 8
MAX_EDITOR_PASSWORD_LENGTH = 1024


class AuthService:
    def __init__(
        self,
        repository: AuthRepository,
        settings: Settings,
        factor: SecondFactorProvider | None = None,
    ) -> None:
        self.repository = repository
        self.secret = settings.jwt_secret.get_secret_value() if settings.jwt_secret else None
        self.ttl = settings.jwt_ttl_seconds
        self.second_factor = settings.auth_second_factor
        self.factor = factor
        self.settings = settings

    def signing_secret(self) -> str:
        if self.secret is None or len(self.secret.encode()) < 32:
            raise HTTPException(503, "Configure CAMERA_PATH_JWT_SECRET with at least 32 bytes")
        return self.secret

    @staticmethod
    def unauthorized() -> HTTPException:
        return HTTPException(401, "Authentication required", headers={"WWW-Authenticate": "Bearer"})

    def now(self) -> int:
        return int(datetime.now(UTC).timestamp())

    def digest(self, value: str) -> str:
        return hmac.new(self.signing_secret().encode(), value.encode(), hashlib.sha256).hexdigest()

    async def rate_limited(
        self, operation: str, source: str, *, identifier: str | None = None
    ) -> bool:
        now = self.now()
        peer = self.digest(source)
        keys = [
            (
                f"{operation}:source:{peer}:{now // 60}",
                60 if identifier is not None else 30,
                now + 120,
            )
        ]
        if identifier is not None:
            # A shared proxy can carry attempts for several different addresses.
            keys.append(
                (f"{operation}:source:{peer}:{self.digest(identifier)}:{now // 60}", 10, now + 120)
            )
        return await self.repository.throttle(keys, now)

    @staticmethod
    def throttled() -> HTTPException:
        return HTTPException(
            429, "Too many sign-in attempts; retry later", headers={"Retry-After": "60"}
        )

    async def throttle(self, operation: str, source: str, *, identifier: str | None = None) -> None:
        if await self.rate_limited(operation, source, identifier=identifier):
            raise self.throttled()

    async def delivery_limited(self, session: AsyncSession, operation: str, source: str) -> bool:
        # Call only after validating the credentials or the recovery destination.
        now = self.now()
        keys = [
            (f"{operation}:delivery-source:{self.digest(source)}:{now // 60}", 5, now + 120),
            (f"{operation}:delivery-account:{now // 60}", 5, now + 120),
            (f"{operation}:delivery-hour:{now // 3600}", 20, now + 7200),
        ]
        return await self.repository.throttle_in(session, keys, now)

    def issue_token(self, session, editor) -> dict:
        now = self.now()
        expires = now + self.ttl
        session_id = str(uuid4())
        self.repository.add_session(session, session_id, expires)
        token = jwt.encode(
            {
                "sub": EDITOR_ID,
                "ver": editor.credential_version,
                "jti": session_id,
                "iat": now,
                "exp": expires,
                "iss": "camera-path",
                "aud": "camera-path-api",
                "amr": self.second_factor,
            },
            self.signing_secret(),
            algorithm="HS256",
        )
        return {"access_token": token, "expires_in": self.ttl, "token_type": "bearer"}

    def challenge_response(self, challenge) -> dict:
        return {
            "challenge_id": challenge.id,
            "expires_in": max(0, challenge.expires_at - self.now()),
            "resend_after": max(0, challenge.resend_at - self.now()),
            "delivery_channel": challenge.provider,
        }

    def delivery_provider(self) -> SecondFactorProvider:
        if self.factor is None or self.factor.channel != self.second_factor:
            raise HTTPException(503, "Second-factor delivery is unavailable")
        return self.factor

    async def delivery_recipient(self, session, editor) -> str:
        recipient = await self.delivery_provider().recipient(session, editor)
        if not recipient:
            raise HTTPException(503, "Second factor is not linked; contact the administrator")
        return recipient

    async def deliver(self, challenge_id: str, recipient: str, code: str, digest: str) -> dict:
        try:
            await self.delivery_provider().send_code(recipient, code)
        except SecondFactorDeliveryError:
            logger.warning("Sign-in code delivery failed through %s", self.second_factor)
            raise HTTPException(503, "Unable to send sign-in code; try again later") from None
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            challenge = await session.get(AuthChallengeRecord, challenge_id)
            editor = await self.repository.editor(session)
            if (
                challenge is None
                or editor is None
                or challenge.provider != self.second_factor
                or challenge.code_digest != digest
                or challenge.credential_version != editor.credential_version
                or challenge.expires_at <= self.now()
            ):
                raise HTTPException(401, "Sign-in expired; start again")
            challenge.delivered = True
            return self.challenge_response(challenge)

    async def session_is_active(self, session: AsyncSession, session_id: str) -> bool:
        active = await self.repository.active_session(session, session_id)
        return active is not None and active.expires_at > self.now()

    async def login(
        self,
        username: str,
        password: str,
        source: str = "local",
        *,
        session_id: str | None = None,
    ) -> dict:
        self.signing_secret()
        # Legacy non-email editor records cannot authenticate; replace them explicitly via CLI.
        try:
            email = normalize_email(username)
        except ValueError:
            email = ""
        await self.throttle("login", source, identifier=email)
        async with self.repository.sessions() as session:
            editor = await self.repository.editor(session)
        valid = await asyncio.to_thread(
            PASSWORD_HASH.verify, password, editor.password_hash if editor else DUMMY_HASH
        )
        if editor is None or editor.username != email or not valid:
            if session_id is not None:
                raise HTTPException(400, "Password did not match")
            raise self.unauthorized()
        version = editor.credential_version
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.repository.editor(session)
            if editor is None or editor.credential_version != version:
                raise self.unauthorized()
            now = self.now()
            await self.repository.prune_sessions(session, now)
            if self.second_factor == "off":
                if session_id is not None:
                    raise HTTPException(409, "Set up a second factor to manage linked accounts")
                return self.issue_token(session, editor)
            if session_id is not None and not await self.session_is_active(session, session_id):
                raise self.unauthorized()
            recipient = await self.delivery_recipient(session, editor)
            if await self.delivery_limited(session, "sign-in", source):
                raise self.throttled()
            code = f"{secrets.randbelow(1_000_000):06d}"
            challenge_id = secrets.token_urlsafe(32)
            digest = self.digest(f"{challenge_id}:{code}")
            await session.execute(
                delete(AuthChallengeRecord).where(AuthChallengeRecord.expires_at <= now)
            )
            session.add(
                AuthChallengeRecord(
                    id=challenge_id,
                    credential_version=version,
                    provider=self.second_factor,
                    session_id=session_id,
                    code_digest=digest,
                    expires_at=now + 300,
                    resend_at=now + 60,
                    attempts=0,
                    delivered=False,
                )
            )
        return await self.deliver(challenge_id, recipient, code, digest)

    async def consume_challenge(
        self,
        session: AsyncSession,
        challenge_id: str,
        code: str,
        *,
        session_id: str | None = None,
    ):
        # Callers hold the editor write lock and commit even if the code is wrong.
        challenge = await session.get(AuthChallengeRecord, challenge_id)
        editor = await self.repository.editor(session)
        if (
            challenge is None
            or editor is None
            or not challenge.delivered
            or challenge.expires_at <= self.now()
            or challenge.attempts >= 5
            or challenge.provider != self.second_factor
            or challenge.session_id != session_id
            or challenge.credential_version != editor.credential_version
        ):
            return None
        if session_id is not None and not await self.session_is_active(session, session_id):
            return None
        challenge.attempts += 1
        if not hmac.compare_digest(challenge.code_digest, self.digest(f"{challenge_id}:{code}")):
            return None
        await session.delete(challenge)
        return editor

    async def verify(self, challenge_id: str, code: str, source: str) -> dict:
        self.signing_secret()
        await self.throttle("verify", source)
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            editor = await self.consume_challenge(session, challenge_id, code)
            if editor is not None:
                await self.repository.prune_sessions(session, self.now())
                return self.issue_token(session, editor)
        raise HTTPException(401, "Invalid or expired code; retry or start again")

    async def resend(self, challenge_id: str, source: str) -> dict:
        self.signing_secret()
        await self.throttle("resend", source)
        now = self.now()
        code = f"{secrets.randbelow(1_000_000):06d}"
        digest = self.digest(f"{challenge_id}:{code}")
        async with self.repository.sessions.begin() as session:
            await self.repository.lock_editor(session)
            challenge = await session.get(AuthChallengeRecord, challenge_id)
            editor = await self.repository.editor(session)
            if (
                challenge is None
                or editor is None
                or challenge.session_id is not None
                or challenge.provider != self.second_factor
                or challenge.expires_at <= now
                or challenge.attempts >= 5
                or challenge.credential_version != editor.credential_version
            ):
                raise HTTPException(401, "Sign-in expired; start again")
            if challenge.resend_at > now:
                wait = challenge.resend_at - now
                raise HTTPException(
                    429, f"Retry in {wait} seconds", headers={"Retry-After": str(wait)}
                )
            recipient = await self.delivery_recipient(session, editor)
            if await self.delivery_limited(session, "sign-in", source):
                raise self.throttled()
            # Replace before delivery: the previous code is immediately invalidated.
            # Neither retries nor successful delivery reset verification attempts.
            challenge.code_digest = digest
            challenge.expires_at, challenge.resend_at = now + 300, now + 60
            challenge.delivered = False
        return await self.deliver(challenge_id, recipient, code, digest)

    async def principal(self, token: str | None) -> tuple[str, str]:
        if not token:
            raise self.unauthorized()
        try:
            claims = jwt.decode(
                token,
                self.signing_secret(),
                algorithms=["HS256"],
                issuer="camera-path",
                audience="camera-path-api",
                options={"require": ["sub", "jti", "iat", "exp", "iss", "aud", "ver"]},
            )
            if (
                claims["sub"] != EDITOR_ID
                or not isinstance(claims["jti"], str)
                or (self.second_factor != "off" and claims.get("amr") != self.second_factor)
            ):
                raise self.unauthorized()
        except jwt.InvalidTokenError as error:
            raise self.unauthorized() from error
        async with self.repository.sessions() as session:
            active = await self.repository.active_session(session, claims["jti"])
            editor = await self.repository.editor(session)
            if (
                active is None
                or editor is None
                or editor.credential_version != claims["ver"]
                or active.expires_at <= datetime.now(UTC).timestamp()
            ):
                raise self.unauthorized()
        return editor.username, active.id

    async def logout(self, token: str) -> None:
        _, session_id = await self.principal(token)
        async with self.repository.sessions.begin() as session:
            await self.repository.revoke_session(session, session_id)

    async def create_editor(
        self, username: str, password: str | None, *, telegram_user_id: str | None = None
    ) -> None:
        self.signing_secret()
        username = normalize_email(username)
        bootstrap = password is None
        if bootstrap and self.second_factor == "off":
            raise HTTPException(409, "Configure a second factor before bootstrapping the editor")
        bot_id = None
        if telegram_user_id is not None:
            validate_user_id(telegram_user_id)
            bot = TelegramBot.from_settings(self.settings)
            if not bootstrap or self.second_factor != "telegram" or bot is None:
                raise HTTPException(409, "Telegram setup requires bootstrap with Telegram MFA")
            bot_id = bot.id
        version = str(uuid4())
        password_hash = await asyncio.to_thread(
            PASSWORD_HASH.hash, secrets.token_urlsafe(32) if password is None else password
        )
        async with self.repository.sessions.begin() as session:
            created = await self.repository.replace_editor(
                session, username, password_hash, version, create_only=bootstrap
            )
            if created:
                if bootstrap:
                    await session.flush()
                    session.add(
                        EditorPasswordSetupRecord(
                            editor_id=EDITOR_ID,
                            credential_version=version,
                            telegram_bot_id=bot_id,
                            telegram_user_id=telegram_user_id,
                        )
                    )
                return
            if telegram_user_id is None:
                raise HTTPException(409, "An editor already exists")
            editor = await self.repository.editor(session)
            setup = await session.get(EditorPasswordSetupRecord, EDITOR_ID)
            identity = await session.get(LinkedIdentityRecord, (EDITOR_ID, "telegram"))
            if (
                editor is None
                or editor.username != username
                or setup is None
                or setup.credential_version != editor.credential_version
                or identity is not None
            ):
                raise HTTPException(
                    409, "An editor already exists without a matching pending setup"
                )
            if setup.telegram_user_id is None:
                await self.repository.clear_challenges(session)
                setup.telegram_user_id = telegram_user_id
                setup.telegram_bot_id = bot_id
            elif (setup.telegram_bot_id, setup.telegram_user_id) != (bot_id, telegram_user_id):
                raise HTTPException(
                    409, "The existing setup is bound to a different bot or user ID"
                )
