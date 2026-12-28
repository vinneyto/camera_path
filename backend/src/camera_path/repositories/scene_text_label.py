from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.records import ProjectRecord, SceneTextLabelRecord
from camera_path.repositories.exceptions import ProjectNotFoundError


class SceneTextLabelNotFoundError(LookupError):
    def __init__(self) -> None:
        super().__init__("Scene text label not found in this project")


class SceneTextLabelRepository:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    async def list(self, project_id: str) -> tuple[list[SceneTextLabelRecord], int]:
        async with self.sessions() as session:
            # Read the project revision and the label data in one SQL snapshot,
            # including the revision for an empty list.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, SceneTextLabelRecord)
                    .outerjoin(SceneTextLabelRecord)
                    .where(ProjectRecord.id == project_id)
                    .order_by(SceneTextLabelRecord.id)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        return [record for _, record in rows if record is not None], rows[0][0]

    async def get(self, project_id: str, label_id: str) -> tuple[SceneTextLabelRecord, int]:
        async with self.sessions() as session:
            row = (
                await session.execute(
                    select(SceneTextLabelRecord, ProjectRecord.revision)
                    .join(ProjectRecord)
                    .where(*self._scope(project_id, label_id))
                )
            ).one_or_none()
        if row is None:
            raise SceneTextLabelNotFoundError
        return row[0], row[1]

    @staticmethod
    def _scope(project_id: str, label_id: str):
        return (
            SceneTextLabelRecord.project_id == project_id,
            SceneTextLabelRecord.id == label_id,
        )

    @classmethod
    async def get_in_write(
        cls, session: AsyncSession, project_id: str, label_id: str
    ) -> SceneTextLabelRecord:
        record = await session.scalar(
            select(SceneTextLabelRecord).where(*cls._scope(project_id, label_id))
        )
        if record is None:
            raise SceneTextLabelNotFoundError
        return record

    @staticmethod
    async def clear_project(session: AsyncSession, project_id: str) -> None:
        await session.execute(
            delete(SceneTextLabelRecord).where(SceneTextLabelRecord.project_id == project_id)
        )
