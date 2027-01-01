"""Directed, time-independent curve geometry saved under a project."""

from collections.abc import Sequence
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from pydantic import BaseModel, ConfigDict, Field, model_validator

from camera_path.models.camera_animation import TrajectoryId, WorldPoint

# Project-wide limits, independent of the per-object schema bounds. The
# compiler also enforces a separate adaptive sample budget.
MAX_TRAJECTORY_OBJECTS = 128
MAX_TRAJECTORY_SEGMENTS = 256
MAX_TRAJECTORY_ARC_SAMPLES = 32_768


def legacy_trajectory_v1_id(project_id: str) -> str:
    """The project-scoped identity used by the legacy trajectory v1 migration."""
    return str(uuid5(NAMESPACE_URL, f"camera-path:trajectory:v1:{project_id}"))


class BezierControls(BaseModel):
    model_config = ConfigDict(extra="forbid")

    p0: WorldPoint
    p1: WorldPoint
    p2: WorldPoint
    p3: WorldPoint


class TrajectoryObjectCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: TrajectoryId
    name: str = Field(min_length=1, max_length=128)
    segments: list[BezierControls] = Field(min_length=1, max_length=MAX_TRAJECTORY_SEGMENTS)

    @model_validator(mode="after")
    def connected_curve(self):
        for left, right in zip(self.segments, self.segments[1:], strict=False):
            if left.p3 != right.p0:
                raise ValueError("trajectory segments must be connected in start-to-end order")
        for segment in self.segments:
            if segment.p0 == segment.p1 == segment.p2 == segment.p3:
                raise ValueError("trajectory segments must have positive length")
        return self


class TrajectoryObject(TrajectoryObjectCreate):
    # Archived migration inputs are not writable through curve authoring.
    legacy_source: dict[str, Any] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


def validate_trajectory_object_budget(curves: Sequence[TrajectoryObjectCreate]) -> None:
    if len(curves) > MAX_TRAJECTORY_OBJECTS:
        raise ValueError(f"Project trajectory objects exceed {MAX_TRAJECTORY_OBJECTS}")
    if sum(len(curve.segments) for curve in curves) > MAX_TRAJECTORY_SEGMENTS:
        raise ValueError(f"Project trajectory segments exceed {MAX_TRAJECTORY_SEGMENTS}")


class TrajectoryObjectsReplace(BaseModel):
    model_config = ConfigDict(extra="forbid")
    trajectory_objects: list[TrajectoryObjectCreate] = Field(
        max_length=MAX_TRAJECTORY_OBJECTS,
        description=(
            f"At most {MAX_TRAJECTORY_SEGMENTS} cubic segments and "
            f"{MAX_TRAJECTORY_ARC_SAMPLES} compiled arc samples across the project."
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def raw_geometry_budget(cls, value: Any) -> Any:
        # Reject oversized JSON collections before creating nested Pydantic
        # models. Malformed shapes still get normal field validation.
        if isinstance(value, dict) and isinstance(curves := value.get("trajectory_objects"), list):
            if len(curves) > MAX_TRAJECTORY_OBJECTS:
                raise ValueError(f"Project trajectory objects exceed {MAX_TRAJECTORY_OBJECTS}")
            count = sum(
                len(curve["segments"])
                for curve in curves
                if isinstance(curve, dict) and isinstance(curve.get("segments"), list)
            )
            if count > MAX_TRAJECTORY_SEGMENTS:
                raise ValueError(f"Project trajectory segments exceed {MAX_TRAJECTORY_SEGMENTS}")
        return value

    @model_validator(mode="after")
    def project_geometry_budget(self):
        validate_trajectory_object_budget(self.trajectory_objects)
        return self
