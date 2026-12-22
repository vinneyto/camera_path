from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.records import DistanceMeasurementRecord, ProjectRecord
from camera_path.repositories.exceptions import ProjectNotFoundError


class DistanceMeasurementNotFoundError(LookupError):
    pass


class DistanceMeasurementRepository:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    async def list(self, project_id: str) -> tuple[list[DistanceMeasurementRecord], int]:
        async with self.sessions() as session:
            # Read resource data and ETag in the same SQL snapshot, even for an empty list.
            rows = (
                await session.execute(
                    select(ProjectRecord.revision, DistanceMeasurementRecord)
                    .outerjoin(
                        DistanceMeasurementRecord,
                        DistanceMeasurementRecord.project_id == ProjectRecord.id,
                    )
                    .where(ProjectRecord.id == project_id)
                    .order_by(DistanceMeasurementRecord.id)
                )
            ).all()
        if not rows:
            raise ProjectNotFoundError(project_id)
        return [record for _, record in rows if record is not None], rows[0][0]

    async def get(
        self, project_id: str, measurement_id: str
    ) -> tuple[DistanceMeasurementRecord, int]:
        async with self.sessions() as session:
            row = (
                await session.execute(
                    select(DistanceMeasurementRecord, ProjectRecord.revision)
                    .join(ProjectRecord, ProjectRecord.id == DistanceMeasurementRecord.project_id)
                    .where(*self._scope(project_id, measurement_id))
                )
            ).one_or_none()
        if row is None:
            raise DistanceMeasurementNotFoundError("Distance measurement not found in this project")
        return row[0], row[1]

    @staticmethod
    def _scope(project_id: str, measurement_id: str):
        return (
            DistanceMeasurementRecord.project_id == project_id,
            DistanceMeasurementRecord.id == measurement_id,
        )

    @classmethod
    async def get_in_write(
        cls, session: AsyncSession, project_id: str, measurement_id: str
    ) -> DistanceMeasurementRecord:
        record = await session.scalar(
            select(DistanceMeasurementRecord).where(*cls._scope(project_id, measurement_id))
        )
        if record is None:
            raise DistanceMeasurementNotFoundError("Distance measurement not found in this project")
        return record

    @staticmethod
    async def clear_project(session: AsyncSession, project_id: str) -> None:
        await session.execute(
            delete(DistanceMeasurementRecord).where(
                DistanceMeasurementRecord.project_id == project_id
            )
        )
