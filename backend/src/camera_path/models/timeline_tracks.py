from __future__ import annotations

from math import isfinite, ulp
from sys import float_info
from typing import Annotated, Literal, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    StrictBool,
    model_validator,
)

from camera_path.models.camera import (
    CameraAim,
    CameraOrientation,
    CenterWeightedDepthOfFieldFocus,
    DepthOfFieldFocus,
)
from camera_path.models.common import (
    Interpolation,
)

DEFAULT_PROJECT_DURATION_SECONDS = 10.0
ProjectDuration = Annotated[FiniteFloat, Field(gt=0)]


class SecondsKeyframe(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=128)
    time_seconds: FiniteFloat = Field(ge=0)


class CameraProgressKeyframe(SecondsKeyframe):
    progress: FiniteFloat = Field(ge=0, le=1)
    interpolation_to_next: Interpolation = "linear"


class SecondsAimKeyframe(SecondsKeyframe):
    aim: CameraAim
    interpolation_to_next: Interpolation = "smoothstep"


class SecondsOrientationKeyframe(SecondsKeyframe):
    orientation: CameraOrientation
    interpolation_to_next: Interpolation = "smoothstep"


class SecondsDepthOfFieldKeyframe(SecondsKeyframe):
    focus: DepthOfFieldFocus = Field(default_factory=CenterWeightedDepthOfFieldFocus)
    focus_range_scale: FiniteFloat = Field(default=0.25, gt=0)
    bokeh_scale: FiniteFloat = Field(default=6, ge=0)


class CameraProgressTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["camera_progress"]
    enabled: bool = True
    keys: list[CameraProgressKeyframe] = Field(min_length=1, max_length=4096)


class SecondsAimTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["camera_aim"]
    keys: list[SecondsAimKeyframe] = Field(min_length=1, max_length=4096)


class SecondsOrientationTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["camera_orientation"]
    keys: list[SecondsOrientationKeyframe] = Field(max_length=4096)


class SecondsDepthOfFieldTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["depth_of_field"]
    keys: list[SecondsDepthOfFieldKeyframe] = Field(max_length=4096)


NativeAnnotationTargetKind = Literal["text_label", "distance_measurement", "area_measurement"]
VisibilityTargetKind = Literal[
    "placement",
    "group",
    "light",
    "skybox",
    "text_label",
    "distance_measurement",
    "area_measurement",
]


def timeline_target_key(kind: str, id_: str) -> str:
    if kind in ("text_label", "distance_measurement", "area_measurement"):
        return f"{kind}:{id_}"
    return id_


class VisibilityTarget(BaseModel):
    """A typed, exact saved scene resource in the timeline's project."""

    model_config = ConfigDict(extra="forbid")
    kind: VisibilityTargetKind
    id: str = Field(min_length=1, max_length=128)

    @property
    def key(self) -> str:
        return timeline_target_key(self.kind, self.id)


class ObjectEffectTarget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["placement", "group"]
    id: str = Field(min_length=1, max_length=128)

    @property
    def key(self) -> str:
        return timeline_target_key(self.kind, self.id)


class FadeInTarget(ObjectEffectTarget):
    kind: Literal["placement", "group", "text_label", "distance_measurement", "area_measurement"]


class AnnotationFadeTarget(ObjectEffectTarget):
    kind: NativeAnnotationTargetKind


class VisibilityKeyframe(SecondsKeyframe):
    time_seconds: FiniteFloat = Field(ge=0, strict=True)
    value: StrictBool = Field(description="Apply this show/hide value at the exact key time.")


class VisibilityTrack(BaseModel):
    """Transient step track; before the first key there is no visibility override."""

    model_config = ConfigDict(extra="forbid")
    property: Literal["visible"]
    target: VisibilityTarget
    enabled: StrictBool = True
    keys: list[VisibilityKeyframe] = Field(max_length=4096)


VisibilityTracks = Annotated[list[VisibilityTrack], Field(max_length=512)]


class ObjectEffectTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")
    target: ObjectEffectTarget
    enabled: StrictBool = True


class IntervalObjectEffectTrack(ObjectEffectTrack):
    start_seconds: FiniteFloat = Field(ge=0, strict=True)
    duration_seconds: FiniteFloat = Field(gt=0, strict=True)

    def fits(self, duration: float) -> bool:
        end = self.start_seconds + self.duration_seconds
        return (
            isfinite(end)
            and self.start_seconds < min(end, duration)
            and end - duration <= max(ulp(0.0), duration * float_info.epsilon)
        )


class FadeInTrack(IntervalObjectEffectTrack):
    """Fade from transparent to each mesh material's authored opacity."""

    kind: Literal["fade_in"]
    target: FadeInTarget


class FadeOutTrack(IntervalObjectEffectTrack):
    """Fade a native annotation from its authored opacity to transparent."""

    kind: Literal["fade_out"]
    target: AnnotationFadeTarget


class DropInTrack(IntervalObjectEffectTrack):
    """World-space displacement that eases to the saved position."""

    kind: Literal["drop_in"]
    distance_metres: FiniteFloat = Field(ge=0, strict=True)
    direction: tuple[FiniteFloat, FiniteFloat, FiniteFloat] = (0, 1, 0)

    @model_validator(mode="after")
    def validate_direction(self) -> Self:
        if not any(self.direction):
            raise ValueError("Drop-in direction must be non-zero")
        return self


class GroupEffectTarget(VisibilityTarget):
    kind: Literal["group"]


class ExplodeKeyframe(SecondsKeyframe):
    time_seconds: FiniteFloat = Field(ge=0, strict=True)
    spread_metres: FiniteFloat = Field(ge=0, strict=True)
    interpolation_to_next: Interpolation = "linear"


class ExplodeTrack(ObjectEffectTrack):
    """Animate the world-space radial spread of a saved scene group."""

    kind: Literal["explode"]
    target: GroupEffectTarget
    keys: list[ExplodeKeyframe] = Field(max_length=4096)


ExplodeTracks = Annotated[list[ExplodeTrack], Field(max_length=512)]
DropInTracks = Annotated[list[DropInTrack], Field(max_length=512)]
FadeInTracks = Annotated[list[FadeInTrack], Field(max_length=512)]
FadeOutTracks = Annotated[list[FadeOutTrack], Field(max_length=512)]
OBJECT_EFFECT_FIELDS = ("fade_in_tracks", "drop_in_tracks", "explode_tracks", "fade_out_tracks")
