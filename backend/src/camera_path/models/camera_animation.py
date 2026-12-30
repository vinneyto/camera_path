"""Independent seconds-based camera animation (no legacy path-relative assumptions)."""

from math import hypot
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator

from camera_path.models.common import Interpolation
from camera_path.models.timeline_tracks import SecondsKeyframe

WorldPoint = tuple[FiniteFloat, FiniteFloat, FiniteFloat]
TrajectoryId = Annotated[str, Field(min_length=1, max_length=128)]


class AnimationValue(BaseModel):
    model_config = ConfigDict(extra="forbid")


class WorldPosition(AnimationValue):
    kind: Literal["world"]
    position: WorldPoint


class TrajectoryReference(AnimationValue):
    kind: Literal["trajectory"]
    trajectory_id: TrajectoryId
    u: FiniteFloat = Field(ge=0, le=1)


class QuaternionOrientation(AnimationValue):
    kind: Literal["quaternion"]
    quaternion: tuple[FiniteFloat, FiniteFloat, FiniteFloat, FiniteFloat]

    @model_validator(mode="after")
    def unit_quaternion(self):
        if abs(hypot(*self.quaternion) - 1) > 1e-6:
            raise ValueError("quaternion must have unit length")
        return self


class WorldLookAt(AnimationValue):
    kind: Literal["look_at"]
    target: WorldPoint


PositionValue = Annotated[WorldPosition | TrajectoryReference, Field(discriminator="kind")]
OrientationValue = Annotated[
    QuaternionOrientation | TrajectoryReference | WorldLookAt, Field(discriminator="kind")
]


class AnimationKey(SecondsKeyframe):
    interpolation_to_next: Interpolation = "linear"


class CameraPositionKeyframe(AnimationKey):
    value: PositionValue


class CameraRotationKeyframe(AnimationKey):
    value: OrientationValue


class CameraFovKeyframe(AnimationKey):
    fov_degrees: FiniteFloat = Field(gt=0, lt=180)


class CameraPositionTrack(AnimationValue):
    kind: Literal["camera_position"]
    keys: list[CameraPositionKeyframe] = Field(min_length=1, max_length=4096)


class CameraRotationTrack(AnimationValue):
    kind: Literal["camera_orientation"]
    keys: list[CameraRotationKeyframe] = Field(min_length=1, max_length=4096)


class CameraFovTrack(AnimationValue):
    kind: Literal["camera_fov"]
    keys: list[CameraFovKeyframe] = Field(min_length=1, max_length=4096)
