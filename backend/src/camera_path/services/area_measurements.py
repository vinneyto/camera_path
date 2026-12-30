from typing import Annotated

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, with_config
from sqlalchemy.orm.attributes import flag_modified
from typing_extensions import TypedDict

from camera_path.models import new_id, timeline_target_key
from camera_path.persistence.records import AreaMeasurementRecord
from camera_path.repositories.area_measurement import AreaMeasurementRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.measurement_types import Coordinate, Tint, WorldPoint
from camera_path.services.measurement_units import world_to_metric
from camera_path.services.planar_measurement_geometry import (
    MAX_PLANAR_RING_VERTICES,
    PLANAR_RELATIVE_TOLERANCE,
    measure_planar_ring,
)
from camera_path.services.revisions import advance_project_revision
from camera_path.trajectory import GeometryError


def _admit_area_coordinate(value: object) -> object:
    # Leave floats and invalid non-integers (including bool) to the existing strict validator.
    if type(value) is not int:
        return value
    try:
        coordinate = float(value)
        # Python compares the float to the full integer without rounding the integer again.
        if coordinate == value:
            return coordinate
    except OverflowError:
        pass
    raise ValueError("Integer coordinate must be exactly representable in binary64")


AreaInputCoordinate = Annotated[Coordinate, BeforeValidator(_admit_area_coordinate)]
AreaInputPoint = tuple[AreaInputCoordinate, AreaInputCoordinate, AreaInputCoordinate]
_VERTICES_FIELD = Field(
    min_length=3,
    max_length=MAX_PLANAR_RING_VERTICES,
    description=(
        "Ordered finite world XYZ vertices of one simple, implicitly closed ring. "
        "Do not repeat the first vertex. Concavity and either winding are allowed; "
        "holes, edge touches, intersections and overlap are not allowed. "
        f"Planarity tolerance is {PLANAR_RELATIVE_TOLERANCE:g} times the ring extent "
        "(farthest distance from the lexicographically first vertex)."
    ),
)
InputVertices = Annotated[list[AreaInputPoint], _VERTICES_FIELD]
Vertices = Annotated[list[WorldPoint], _VERTICES_FIELD]
Index = Annotated[int, Field(ge=0, lt=MAX_PLANAR_RING_VERTICES)]


class AreaMeasurementCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    vertices: InputVertices
    tint: Tint | None = Field(default=None, description="Optional #RRGGBB display tint.")


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class AreaMeasurementUpdate(TypedDict, total=False):
    vertices: InputVertices
    tint: Annotated[Tint | None, Field(description="Use null to clear the display tint.")]


class AreaMeasurement(BaseModel):
    id: str
    project_id: str
    vertices: Vertices
    tint: Tint | None
    triangles: list[tuple[Index, Index, Index]] = Field(
        description="Server-computed triples of zero-based indices into vertices, in ring winding.",
        json_schema_extra={"readOnly": True},
    )
    area_m2: Coordinate = Field(
        gt=0,
        description="Server-computed 3D triangle area sum in nominal (uncalibrated) square metres.",
        json_schema_extra={"readOnly": True},
    )
    anchor: WorldPoint = Field(
        description="Server-computed world point whose projection is strictly inside the outline.",
        json_schema_extra={"readOnly": True},
    )


def _set_vertices(record: AreaMeasurementRecord, vertices: list[WorldPoint]) -> None:
    try:
        geometry = measure_planar_ring(vertices)
    except ValueError as error:
        raise GeometryError(str(error)) from error
    record.vertices = [list(vertex) for vertex in vertices]
    record.triangles = [list(triangle) for triangle in geometry.triangles]
    record.area_world_sq = geometry.area_world_sq
    record.anchor = list(geometry.anchor)


def _measurement(record: AreaMeasurementRecord) -> AreaMeasurement:
    area_m2 = world_to_metric(record.area_world_sq, dimension=2)
    if area_m2 <= 0:
        raise GeometryError("Measurement area is outside the positive metric range")
    return AreaMeasurement.model_validate(
        {
            "id": record.id,
            "project_id": record.project_id,
            "vertices": record.vertices,
            "tint": record.tint,
            "triangles": record.triangles,
            "area_m2": area_m2,
            "anchor": record.anchor,
        }
    )


class AreaMeasurementService:
    def __init__(self, repository: AreaMeasurementRepository) -> None:
        self.repository = repository

    async def list(self, project_id: str) -> tuple[list[AreaMeasurement], int]:
        records, revision = await self.repository.list(project_id)
        return [_measurement(record) for record in records], revision

    async def get(self, project_id: str, measurement_id: str) -> tuple[AreaMeasurement, int]:
        record, revision = await self.repository.get(project_id, measurement_id)
        return _measurement(record), revision

    async def create(
        self, project_id: str, data: AreaMeasurementCreate, expected: int
    ) -> tuple[AreaMeasurement, int]:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = AreaMeasurementRecord(id=new_id(), project_id=project_id, tint=data.tint)
            _set_vertices(record, data.vertices)
            result = _measurement(record)
            session.add(record)
        return result, revision

    async def update(
        self, project_id: str, measurement_id: str, changes: AreaMeasurementUpdate, expected: int
    ) -> tuple[AreaMeasurement, int]:
        if not changes:
            raise GeometryError("Specify at least one area measurement field to change")
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = await self.repository.get_in_write(session, project_id, measurement_id)
            if "vertices" in changes:
                _set_vertices(record, changes["vertices"])
                # ORM equality treats -0.0 and 0.0 as equal, but their JSON differs.
                flag_modified(record, "vertices")
                flag_modified(record, "anchor")
            if "tint" in changes:
                record.tint = changes["tint"]
            result = _measurement(record)
        return result, revision

    async def delete(self, project_id: str, measurement_id: str, expected: int) -> int:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = await self.repository.get_in_write(session, project_id, measurement_id)
            await SceneObjectRepository.retire_timeline_targets(
                session, project_id, {timeline_target_key("area_measurement", measurement_id)}
            )
            await session.delete(record)
        return revision
