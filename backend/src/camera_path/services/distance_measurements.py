from math import dist, isfinite
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, with_config
from typing_extensions import TypedDict

from camera_path.models import new_id, timeline_target_key
from camera_path.persistence.records import DistanceMeasurementRecord, Vector3
from camera_path.repositories.distance_measurement import DistanceMeasurementRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.measurement_types import Coordinate, Tint, WorldPoint
from camera_path.services.measurement_units import world_to_metric
from camera_path.services.revisions import advance_project_revision
from camera_path.trajectory import GeometryError


class DistanceMeasurementCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    start: WorldPoint = Field(description="First endpoint in project world coordinates.")
    end: WorldPoint = Field(description="Second endpoint in project world coordinates.")
    tint: Tint | None = Field(default=None, description="Optional #RRGGBB display tint.")


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class DistanceMeasurementUpdate(TypedDict, total=False):
    start: WorldPoint
    end: WorldPoint
    tint: Annotated[Tint | None, Field(description="Use null to clear the display tint.")]


class DistanceMeasurement(BaseModel):
    id: str
    project_id: str
    start: WorldPoint
    end: WorldPoint
    tint: Tint | None
    distance_m: Coordinate = Field(
        description="Server-computed 3D Euclidean distance in nominal (uncalibrated) metres.",
        json_schema_extra={"readOnly": True},
    )
    midpoint: WorldPoint = Field(
        description="Server-computed world-space midpoint for label placement.",
        json_schema_extra={"readOnly": True},
    )


def _average(a: float, b: float) -> float:
    total = a + b
    # Halve before adding only if the sum overflows; summing first preserves tiny values.
    return total * 0.5 if isfinite(total) else a * 0.5 + b * 0.5


def _measurement(record: DistanceMeasurementRecord) -> DistanceMeasurement:
    start, end = record.start.as_tuple(), record.end.as_tuple()
    if start == end:
        raise GeometryError("Distance measurement endpoints must be distinct")
    distance_m = world_to_metric(dist(start, end), dimension=1)
    midpoint = tuple(_average(a, b) for a, b in zip(start, end, strict=True))
    if not all(map(isfinite, midpoint)):
        raise GeometryError("Measurement midpoint exceeds the finite world-coordinate range")
    return DistanceMeasurement(
        id=record.id,
        project_id=record.project_id,
        start=start,
        end=end,
        tint=record.tint,
        distance_m=distance_m,
        midpoint=midpoint,
    )


class DistanceMeasurementService:
    def __init__(self, repository: DistanceMeasurementRepository) -> None:
        self.repository = repository

    async def list(self, project_id: str) -> tuple[list[DistanceMeasurement], int]:
        records, revision = await self.repository.list(project_id)
        return [_measurement(record) for record in records], revision

    async def get(self, project_id: str, measurement_id: str) -> tuple[DistanceMeasurement, int]:
        record, revision = await self.repository.get(project_id, measurement_id)
        return _measurement(record), revision

    async def create(
        self, project_id: str, data: DistanceMeasurementCreate, expected: int
    ) -> tuple[DistanceMeasurement, int]:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = DistanceMeasurementRecord(
                id=new_id(),
                project_id=project_id,
                start=Vector3(*data.start),
                end=Vector3(*data.end),
                tint=data.tint,
            )
            result = _measurement(record)
            session.add(record)
        return result, revision

    async def update(
        self,
        project_id: str,
        measurement_id: str,
        changes: DistanceMeasurementUpdate,
        expected: int,
    ) -> tuple[DistanceMeasurement, int]:
        if not changes:
            raise GeometryError("Specify at least one distance measurement field to change")
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = await self.repository.get_in_write(session, project_id, measurement_id)
            if "start" in changes:
                record.start = Vector3(*changes["start"])
            if "end" in changes:
                record.end = Vector3(*changes["end"])
            if "tint" in changes:
                record.tint = changes["tint"]
            result = _measurement(record)
        return result, revision

    async def delete(self, project_id: str, measurement_id: str, expected: int) -> int:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = await self.repository.get_in_write(session, project_id, measurement_id)
            await SceneObjectRepository.retire_timeline_targets(
                session, project_id, {timeline_target_key("distance_measurement", measurement_id)}
            )
            await session.delete(record)
        return revision
