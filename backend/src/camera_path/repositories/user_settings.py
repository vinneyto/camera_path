from typing import Generic, TypeVar

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.records import EditorSettingsRecord, UserSettingsRecord

Record = TypeVar("Record", UserSettingsRecord, EditorSettingsRecord)


class UserSettingsRepository(Generic[Record]):
    def __init__(self, sessions: async_sessionmaker[AsyncSession], model: type[Record]) -> None:
        self.sessions = sessions
        self.model = model

    async def get(self, user_id: str) -> Record | None:
        async with self.sessions() as session:
            return await session.get(self.model, user_id)

    async def update(self, user_id: str, changes: dict[str, bool | str]) -> Record:
        try:
            async with self.sessions.begin() as session:
                return await self._update(session, user_id, changes)
        except IntegrityError:
            # Two clients may create the same first settings row at once.
            async with self.sessions.begin() as session:
                return await self._update(session, user_id, changes)

    async def _update(
        self, session: AsyncSession, user_id: str, changes: dict[str, bool | str]
    ) -> Record:
        # Update only supplied fields so changes from other clients are preserved.
        if changes:
            record = await session.scalar(
                update(self.model)
                .where(self.model.user_id == user_id)
                .values(**changes)
                .returning(self.model)
            )
        else:
            record = await session.get(self.model, user_id)
        if record is None:
            record = self.model(user_id=user_id, **changes)
            session.add(record)
            await session.flush()
        return record
