from sqlalchemy import delete, update
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.api_keys import ApiKeyRecord
from camera_path.persistence.cli_auth import CliDeviceRecord, CliSessionRecord
from camera_path.persistence.records import (
    AuthChallengeRecord,
    AuthRateLimitRecord,
    EditorPasswordSetupRecord,
    EditorRecord,
    EditorSessionRecord,
    PasswordResetRecord,
    TelegramEnrollmentRecord,
)

EDITOR_ID = "editor"


class AuthRepository:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    async def lock_editor(self, session: AsyncSession) -> None:
        # Current deployments use SQLite. Acquire its write lock *before* reads,
        # serializing verification, resends and credential replacement across workers.
        await session.execute(
            update(EditorRecord).values(credential_version=EditorRecord.credential_version)
        )

    async def throttle(self, keys: list[tuple[str, int, int]], now: int) -> bool:
        async with self.sessions.begin() as session:
            return await self.throttle_in(session, keys, now)

    async def throttle_in(
        self, session: AsyncSession, keys: list[tuple[str, int, int]], now: int
    ) -> bool:
        await session.execute(
            delete(AuthRateLimitRecord).where(AuthRateLimitRecord.expires_at <= now)
        )
        for key, limit, expires in keys:
            stmt = insert(AuthRateLimitRecord).values(key=key, count=1, expires_at=expires)
            count = await session.scalar(
                stmt.on_conflict_do_update(
                    index_elements=[AuthRateLimitRecord.key],
                    set_={"count": AuthRateLimitRecord.count + 1},
                ).returning(AuthRateLimitRecord.count)
            )
            if count > limit:
                return True
        return False

    async def editor(self, session: AsyncSession) -> EditorRecord | None:
        return await session.get(EditorRecord, EDITOR_ID)

    async def active_session(
        self, session: AsyncSession, session_id: str
    ) -> EditorSessionRecord | None:
        return await session.get(EditorSessionRecord, session_id)

    async def prune_sessions(self, session: AsyncSession, now: int) -> None:
        await session.execute(
            delete(EditorSessionRecord).where(EditorSessionRecord.expires_at <= now)
        )

    def add_session(self, session: AsyncSession, session_id: str, expires: int) -> None:
        session.add(EditorSessionRecord(id=session_id, expires_at=expires))

    async def revoke_session(self, session: AsyncSession, session_id: str) -> None:
        await session.execute(
            delete(EditorSessionRecord).where(EditorSessionRecord.id == session_id)
        )

    async def clear_challenges(self, session: AsyncSession) -> None:
        for record in (AuthChallengeRecord, PasswordResetRecord, TelegramEnrollmentRecord):
            await session.execute(delete(record))

    async def revoke_credentials(self, session: AsyncSession) -> None:
        # Callers also rotate the credential version or remove the editor.
        await self.clear_challenges(session)
        for model in (
            EditorPasswordSetupRecord,
            EditorSessionRecord,
            CliDeviceRecord,
            CliSessionRecord,
            ApiKeyRecord,
        ):
            await session.execute(delete(model))
