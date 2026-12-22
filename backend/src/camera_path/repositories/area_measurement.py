from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.records import AreaMeasurementRecord, ProjectRecord
from camera_path.repositories.exceptions import ProjectNotFoundError


class AreaMeasurementNotFoundError(LookupError):
    def __init__(self) -> None:
        super().__init__("Area measurement not found in this project")


class AreaMeasurementRepository:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    async def list(self, project_id: str) -> tuple[list[AreaMeasurementRecord], int]:
        async with self.sessions() as session:
            # Read the project revision and the ring data in one SQL snapshot,
            # including the revision for an empty list.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, AreaMeasurementRecord)
                    .outerjoin(AreaMeasurementRecord)
                    .where(ProjectRecord.id == project_id)
                    .order_by(AreaMeasurementRecord.id)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        return [record for _, record in rows if record is not None], rows[0][0]

    async def get(self, project_id: str, measurement_id: str) -> tuple[AreaMeasurementRecord, int]:
        async with self.sessions() as session:
            row = (
                await session.execute(
                    select(AreaMeasurementRecord, ProjectRecord.revision)
                    .join(ProjectRecord)
                    .where(*self._scope(project_id, measurement_id))
                )
            ).one_or_none()
        if row is None:
            raise AreaMeasurementNotFoundError
        return row[0], row[1]

    @staticmethod
    def _scope(project_id: str, measurement_id: str):
        return (
            AreaMeasurementRecord.project_id == project_id,
            AreaMeasurementRecord.id == measurement_id,
        )

    @classmethod
    async def get_in_write(
        cls, session: AsyncSession, project_id: str, measurement_id: str
    ) -> AreaMeasurementRecord:
        record = await session.scalar(
            select(AreaMeasurementRecord).where(*cls._scope(project_id, measurement_id))
        )
        if record is None:
            raise AreaMeasurementNotFoundError
        return record

    @staticmethod
    async def clear_project(session: AsyncSession, project_id: str) -> None:
        await session.execute(
            delete(AreaMeasurementRecord).where(AreaMeasurementRecord.project_id == project_id)
        )
