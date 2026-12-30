from __future__ import annotations

from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    Field,
)

from camera_path.models.camera import (
    CameraOrientation,
    CameraOrientationKeyframe,
    CenterWeightedDepthOfFieldFocus,
    FollowPathAim,
    LookAtPointAim,
    ScenePointDepthOfFieldFocus,
)
from camera_path.models.common import (
    Interpolation,
    Vec3,
    new_id,
)
from camera_path.models.timeline import (
    CompiledProjectTimeline,
)
from camera_path.models.trajectory_object import TrajectoryObject


class SplineSegmentCreate(BaseModel):
    anchor_ids: list[str] = Field(min_length=2)
    tension: float = Field(default=0.0, ge=0.0, le=1.0)


class SplineSegment(SplineSegmentCreate):
    id: str = Field(default_factory=new_id)
    kind: Literal["spline"] = "spline"


class SpiralSegmentCreate(BaseModel):
    start_anchor_id: str
    center_anchor_id: str
    end_anchor_id: str
    turns: float = Field(default=1.0, gt=0.0, le=100.0)
    direction: Literal["cw", "ccw"] = "ccw"
    radial_law: Literal["linear", "smoothstep"] = "smoothstep"
    axial_law: Literal["linear", "smoothstep"] = "smoothstep"


class SpiralSegment(SpiralSegmentCreate):
    id: str = Field(default_factory=new_id)
    kind: Literal["spiral"] = "spiral"


TrajectorySegment = Annotated[SplineSegment | SpiralSegment, Field(discriminator="kind")]


class SpeedKeyframeCreate(BaseModel):
    path_position: float = Field(ge=0.0, le=1.0)
    speed: float = Field(gt=0.0)
    interpolation_to_next: Interpolation = "smoothstep"


class SpeedKeyframe(SpeedKeyframeCreate):
    id: str = Field(default_factory=new_id)


class SpeedKeyframeUpdate(BaseModel):
    path_position: float | None = Field(default=None, ge=0.0, le=1.0)
    speed: float | None = Field(default=None, gt=0.0)
    interpolation_to_next: Interpolation | None = None


class MotionProfile(BaseModel):
    default_speed: float = Field(default=1.0, gt=0.0)
    keyframes: dict[str, SpeedKeyframe] = Field(default_factory=dict)


class MotionProfileUpdate(BaseModel):
    default_speed: float = Field(gt=0.0)


class Trajectory(BaseModel):
    segments: list[TrajectorySegment] = Field(default_factory=list)


class CubicBezier3D(BaseModel):
    source_segment_id: str
    p0: Vec3
    p1: Vec3
    p2: Vec3
    p3: Vec3
    length: float


class ArcLengthSample(BaseModel):
    segment_index: int
    t: float
    distance: float


class ResolvedLookAtPointAim(LookAtPointAim):
    position: Vec3


ResolvedCameraAim = Annotated[FollowPathAim | ResolvedLookAtPointAim, Field(discriminator="kind")]


class ResolvedScenePointDepthOfFieldFocus(ScenePointDepthOfFieldFocus):
    position: Vec3


ResolvedDepthOfFieldFocus = Annotated[
    CenterWeightedDepthOfFieldFocus | ResolvedScenePointDepthOfFieldFocus,
    Field(discriminator="kind"),
]


class CompiledDepthOfFieldKeyframe(BaseModel):
    id: str
    path_position: float
    focus: ResolvedDepthOfFieldFocus
    focus_range_scale: float
    bokeh_scale: float


class CompiledCameraKeyframe(BaseModel):
    id: str
    path_position: float
    aim: ResolvedCameraAim
    interpolation_to_next: Interpolation


class CompiledCameraTrack(BaseModel):
    default_aim: ResolvedCameraAim
    keyframes: list[CompiledCameraKeyframe]
    default_orientation: CameraOrientation
    orientation_keyframes: list[CameraOrientationKeyframe]
    depth_of_field_keyframes: list[CompiledDepthOfFieldKeyframe]
    world_up: Vec3


class CompiledMotionProfile(BaseModel):
    default_speed: float
    keyframes: list[SpeedKeyframe]


class CompiledTrajectoryObject(TrajectoryObject):
    position_segments: list[CubicBezier3D]
    arc_length_table: list[ArcLengthSample]
    total_length: float


class CompiledTrajectory(BaseModel):
    trajectory_objects: list[CompiledTrajectoryObject] = Field(
        default_factory=list, exclude_if=lambda value: not value
    )
    timeline: CompiledProjectTimeline | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    project_id: str
    revision: int
    position_segments: list[CubicBezier3D]
    arc_length_table: list[ArcLengthSample]
    total_length: float
    duration_seconds: float
    motion_profile: CompiledMotionProfile
    camera_track: CompiledCameraTrack
    warnings: list[str] = Field(default_factory=list)
