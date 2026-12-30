"""Directed, time-independent curve geometry saved under a project."""

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

from camera_path.models.camera_animation import TrajectoryId, WorldPoint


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
    segments: list[BezierControls] = Field(min_length=1, max_length=4096)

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


class TrajectoryObjectsReplace(BaseModel):
    model_config = ConfigDict(extra="forbid")
    trajectory_objects: list[TrajectoryObjectCreate] = Field(max_length=128)
