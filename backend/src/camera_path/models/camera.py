from __future__ import annotations

from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    Field,
    FiniteFloat,
)

from camera_path.models.common import (
    Interpolation,
    Vec3,
    new_id,
)


class FollowPathAim(BaseModel):
    kind: Literal["follow_path"] = "follow_path"
    direction: Literal["forward", "backward"] = "forward"


class LookAtPointAim(BaseModel):
    kind: Literal["look_at_point"] = "look_at_point"
    scene_point_id: str


CameraAim = Annotated[FollowPathAim | LookAtPointAim, Field(discriminator="kind")]


class CameraKeyframeCreate(BaseModel):
    path_position: float = Field(ge=0.0, le=1.0)
    aim: CameraAim
    interpolation_to_next: Interpolation = "smoothstep"


class CameraKeyframe(CameraKeyframeCreate):
    id: str = Field(default_factory=new_id)


class CameraKeyframeUpdate(BaseModel):
    path_position: float | None = Field(default=None, ge=0.0, le=1.0)
    aim: CameraAim | None = None
    interpolation_to_next: Interpolation | None = None


class CameraOrientation(BaseModel):
    yaw_deg: FiniteFloat = 0.0
    pitch_deg: FiniteFloat = 0.0
    roll_deg: FiniteFloat = 0.0


class CameraOrientationKeyframeCreate(BaseModel):
    path_position: float = Field(ge=0.0, le=1.0)
    orientation: CameraOrientation
    interpolation_to_next: Interpolation = "smoothstep"


class CameraOrientationKeyframe(CameraOrientationKeyframeCreate):
    id: str = Field(default_factory=new_id)


class CameraOrientationKeyframeUpdate(BaseModel):
    path_position: float | None = Field(default=None, ge=0.0, le=1.0)
    orientation: CameraOrientation | None = None
    interpolation_to_next: Interpolation | None = None


class CenterWeightedDepthOfFieldFocus(BaseModel):
    kind: Literal["center_weighted_9"] = "center_weighted_9"


class ScenePointDepthOfFieldFocus(BaseModel):
    kind: Literal["scene_point"] = "scene_point"
    scene_point_id: str


DepthOfFieldFocus = Annotated[
    CenterWeightedDepthOfFieldFocus | ScenePointDepthOfFieldFocus,
    Field(discriminator="kind"),
]


class DepthOfFieldKeyframeCreate(BaseModel):
    path_position: float = Field(ge=0.0, le=1.0)
    focus: DepthOfFieldFocus = Field(default_factory=CenterWeightedDepthOfFieldFocus)
    focus_range_scale: float = Field(default=0.25, gt=0.0)
    bokeh_scale: float = Field(default=6.0, ge=0.0)


class DepthOfFieldKeyframe(DepthOfFieldKeyframeCreate):
    id: str = Field(default_factory=new_id)


class DepthOfFieldKeyframeUpdate(BaseModel):
    path_position: float | None = Field(default=None, ge=0.0, le=1.0)
    focus: DepthOfFieldFocus | None = None
    focus_range_scale: float | None = Field(default=None, gt=0.0)
    bokeh_scale: float | None = Field(default=None, ge=0.0)


class LidarSettings(BaseModel):
    """Static angular sampling configuration; no interpolated sensor parameters."""

    model_config = {"extra": "forbid"}
    vertical_fov_deg: FiniteFloat = Field(default=60.0, gt=0.0, lt=180.0)
    horizontal_resolution: int = Field(default=512, ge=1, le=4096, strict=True)
    vertical_resolution: int = Field(default=32, ge=1, le=256, strict=True)


class LidarKeyframe(LidarSettings):
    id: str = Field(default_factory=new_id)
    path_position: Literal[0.0] = 0.0


class LidarTimeline(BaseModel):
    lidar_keyframe: LidarKeyframe | None = None


class CameraTrack(BaseModel):
    default_aim: CameraAim = Field(default_factory=FollowPathAim)
    keyframes: dict[str, CameraKeyframe] = Field(default_factory=dict)
    default_orientation: CameraOrientation = Field(default_factory=CameraOrientation)
    orientation_keyframes: dict[str, CameraOrientationKeyframe] = Field(default_factory=dict)
    depth_of_field_keyframes: dict[str, DepthOfFieldKeyframe] = Field(default_factory=dict)
    lidar_keyframe: LidarKeyframe | None = None
    world_up: Vec3 = (0.0, 1.0, 0.0)


class CameraTrackUpdate(BaseModel):
    default_aim: CameraAim | None = None
    world_up: Vec3 | None = None


class AimTimeline(BaseModel):
    default_aim: CameraAim = Field(default_factory=FollowPathAim)
    keyframes: dict[str, CameraKeyframe] = Field(default_factory=dict)
    world_up: Vec3 = (0.0, 1.0, 0.0)


class OrientationTimeline(BaseModel):
    default_orientation: CameraOrientation = Field(default_factory=CameraOrientation)
    keyframes: dict[str, CameraOrientationKeyframe] = Field(default_factory=dict)


class DepthOfFieldTimeline(BaseModel):
    keyframes: dict[str, DepthOfFieldKeyframe] = Field(default_factory=dict)
