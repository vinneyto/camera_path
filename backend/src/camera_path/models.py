from __future__ import annotations

from math import isfinite, ulp
from sys import float_info
from typing import Annotated, Any, ClassVar, Literal, Self
from uuid import UUID, uuid4

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    FiniteFloat,
    StrictBool,
    field_validator,
    model_validator,
    with_config,
)
from typing_extensions import TypedDict

from camera_path.viewport_appearance import ViewportAppearance, ViewportAppearancePatch

Vec3 = tuple[float, float, float]
Interpolation = Literal["smoothstep", "linear", "hold"]


class BoundingBox(BaseModel):
    model_config = ConfigDict(extra="forbid")

    min: tuple[FiniteFloat, FiniteFloat, FiniteFloat]
    max: tuple[FiniteFloat, FiniteFloat, FiniteFloat]

    @model_validator(mode="after")
    def validate_order(self):
        if any(lower > upper for lower, upper in zip(self.min, self.max, strict=True)):
            raise ValueError("Bounding box min must not exceed max")
        return self


def new_id() -> str:
    return str(uuid4())


class _AnchorFields(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    surface_position: Vec3
    surface_normal: Vec3 = (0.0, 1.0, 0.0)
    lift: float = 0.0
    lift_axis: Literal["world_up", "surface_normal"] = "world_up"

    @field_validator("surface_normal")
    @classmethod
    def normal_must_be_nonzero(cls, value: Vec3) -> Vec3:
        if sum(component * component for component in value) < 1e-16:
            raise ValueError("surface_normal must be non-zero")
        return value


class AnchorCreate(_AnchorFields):
    # Authoring must be safe to preview. Do not apply these stricter checks to
    # saved rows, which can still be produced by the legacy anchor PATCH contract.
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    @model_validator(mode="after")
    def lifted_position_must_be_finite(self):
        axis = self.surface_normal if self.lift_axis == "surface_normal" else (0.0, 1.0, 0.0)
        if not all(
            isfinite(p + n * self.lift) for p, n in zip(self.surface_position, axis, strict=True)
        ):
            raise ValueError("The lifted anchor position must be finite")
        return self


class Anchor(_AnchorFields):
    id: str = Field(default_factory=new_id)


class AnchorUpdate(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=64)
    surface_position: Vec3 | None = None
    surface_normal: Vec3 | None = None
    lift: float | None = None
    lift_axis: Literal["world_up", "surface_normal"] | None = None

    @field_validator("surface_normal")
    @classmethod
    def normal_must_be_nonzero(cls, value: Vec3 | None) -> Vec3 | None:
        if value is not None and sum(component * component for component in value) < 1e-16:
            raise ValueError("surface_normal must be non-zero")
        return value


class ScenePointCreate(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    position: Vec3


class ScenePoint(ScenePointCreate):
    id: str = Field(default_factory=new_id)


class ScenePointUpdate(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=64)
    position: Vec3 | None = None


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


DropInTracks = Annotated[list[DropInTrack], Field(max_length=512)]
FadeInTracks = Annotated[list[FadeInTrack], Field(max_length=512)]
OBJECT_EFFECT_FIELDS = ("fade_in_tracks", "drop_in_tracks")


class ProjectTimeline(BaseModel):
    """Authored seconds overlay. No row means the legacy virtual timeline."""

    duration_seconds: ProjectDuration
    camera_progress: CameraProgressTrack | Literal["legacy"] | None = "legacy"
    aim: SecondsAimTrack | Literal["legacy"] = Field(
        default="legacy", exclude_if=lambda track: track == "legacy"
    )
    orientation: SecondsOrientationTrack | Literal["legacy"] = "legacy"
    depth_of_field: SecondsDepthOfFieldTrack | Literal["legacy"] = "legacy"
    visibility_tracks: VisibilityTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        description="Visibility tracks for exact saved targets. Absent when there are none.",
    )

    drop_in_tracks: DropInTracks = Field(default_factory=list, exclude_if=lambda tracks: not tracks)
    fade_in_tracks: FadeInTracks = Field(default_factory=list, exclude_if=lambda tracks: not tracks)

    @model_validator(mode="after")
    def validate_key_ranges(self) -> Self:
        targets = {track.target.key for track in self.visibility_tracks}
        if len(targets) != len(self.visibility_tracks):
            raise ValueError("Visibility requires unique targets")
        for track in (
            self.camera_progress,
            self.aim,
            self.orientation,
            self.depth_of_field,
            *self.visibility_tracks,
        ):
            if track is None or track == "legacy":
                continue
            property_name = track.property if isinstance(track, VisibilityTrack) else track.kind
            ids: set[str] = set()
            previous = -1.0
            for key in track.keys:
                if key.id in ids or not previous < key.time_seconds <= self.duration_seconds:
                    raise ValueError(
                        f"{property_name} keys require unique IDs and strictly increasing "
                        "seconds within the project duration"
                    )
                previous = key.time_seconds
                ids.add(key.id)
        for field in OBJECT_EFFECT_FIELDS:
            tracks = getattr(self, field)
            if len({track.target.id for track in tracks}) != len(tracks):
                raise ValueError(f"{field} requires unique targets")
            for track in tracks:
                if not track.fits(self.duration_seconds):
                    raise ValueError(f"{field} requires an interval within the project duration")
        return self


class StoredProjectTimeline(ProjectTimeline):
    # Retain unknown future track fields on reads. Guard writes using model_extra.
    model_config = ConfigDict(extra="allow")

    # Kept in the overlay, not on the saved scene or on the public wire. A
    # proposal can later reuse a placement ID without reusing its timeline binding.
    retired_visibility_target_ids: list[str] = Field(
        default_factory=list, exclude_if=lambda ids: not ids
    )

    retired_effect_target_ids: dict[str, list[str]] = Field(
        default_factory=dict, exclude_if=lambda ids: not ids
    )

    # Older readers validate target kinds inside the original arrays. Keep
    # their compatible subset there and retain the full ordered list in an
    # extension field that older builds already fence against overwriting.
    _extended_storage_tracks: ClassVar[dict[str, str]] = {
        "visibility_tracks": "native_visibility_tracks",
    }

    @classmethod
    def from_storage(cls, data: dict[str, Any]) -> Self:
        decoded = data.copy()
        for field, extension in cls._extended_storage_tracks.items():
            if extension in decoded:
                decoded[field] = decoded.pop(extension)
        return cls.model_validate(decoded)

    def to_storage(self) -> dict[str, Any]:
        encoded = self.model_dump(mode="json")
        for field, extension in self._extended_storage_tracks.items():
            tracks = encoded.get(field, [])
            legacy = [
                track for track in tracks if track["target"]["kind"] in {"placement", "group"}
            ]
            if len(legacy) == len(tracks):
                continue
            encoded[extension] = tracks
            if legacy:
                encoded[field] = legacy
            else:
                encoded.pop(field)
        return encoded

    def stale_effect_targets(self, field: str, target_kinds: dict[str, str]) -> set[str]:
        stale = set(self.retired_effect_target_ids.get(field, []))
        for track in getattr(self, field):
            kind = target_kinds.get(track.target.id)
            placement_kinds = {"mesh"} if field == "fade_in_tracks" else {"mesh", "placement"}
            if not (
                (track.target.kind == "group" and kind == "group")
                or (track.target.kind == "placement" and kind in placement_kinds)
            ):
                stale.add(track.target.id)
        return stale

    def stale_visibility_targets(self, target_kinds: dict[str, VisibilityTargetKind]) -> set[str]:
        return set(self.retired_visibility_target_ids) | {
            track.target.key
            for track in self.visibility_tracks
            if target_kinds.get(track.target.key) != track.target.kind
        }


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ProjectTimelinePatch(TypedDict, total=False):
    duration_seconds: ProjectDuration
    drop_in_tracks: Annotated[
        DropInTracks,
        Field(description="Replace all drop-in tracks; omit to keep them or send [] to clear."),
    ]
    fade_in_tracks: Annotated[
        FadeInTracks,
        Field(description="Replace all fade-in tracks; omit to keep them or send [] to clear."),
    ]
    camera_progress: CameraProgressTrack | Literal["legacy"] | None
    aim: SecondsAimTrack | Literal["legacy"]
    orientation: SecondsOrientationTrack | Literal["legacy"]
    depth_of_field: SecondsDepthOfFieldTrack | Literal["legacy"]
    visibility_tracks: Annotated[
        VisibilityTracks,
        Field(description="Replace all visibility tracks; omit to keep them, or send [] to clear."),
    ]


class CompiledSecondsDepthOfFieldKeyframe(SecondsDepthOfFieldKeyframe):
    focus_position: Vec3 | None = None


class CompiledSecondsDepthOfFieldTrack(SecondsDepthOfFieldTrack):
    keys: list[CompiledSecondsDepthOfFieldKeyframe] = Field(max_length=4096)


class CompiledSecondsAimKeyframe(SecondsAimKeyframe):
    target_position: Vec3 | None = None


class CompiledSecondsAimTrack(SecondsAimTrack):
    keys: list[CompiledSecondsAimKeyframe] = Field(min_length=1, max_length=4096)


class CompiledProjectTimeline(ProjectTimeline):
    aim: CompiledSecondsAimTrack | Literal["legacy"] = Field(
        default="legacy", exclude_if=lambda track: track == "legacy"
    )
    depth_of_field: CompiledSecondsDepthOfFieldTrack | Literal["legacy"] = "legacy"
    stale_drop_in_tracks: DropInTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        json_schema_extra={"readOnly": True},
    )
    stale_fade_in_tracks: FadeInTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        json_schema_extra={"readOnly": True},
    )
    stale_visibility_tracks: VisibilityTracks = Field(
        default_factory=list,
        exclude_if=lambda tracks: not tracks,
        description="Retained tracks for unavailable targets. Never use these for playback.",
        json_schema_extra={"readOnly": True},
    )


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


class ChatSelection(BaseModel):
    scene_object_id: str
    kind: Literal["anchor", "model", "scene_point", "trajectory"]
    resource_id: str
    name: str


class ChatAttachment(BaseModel):
    id: str
    name: str
    format: Literal["png", "jpg", "jpeg", "webp"]
    url: str
    library_asset_id: str | None = None


class ChatHistoryMessage(BaseModel):
    id: str = Field(default_factory=new_id)
    role: Literal["user", "assistant"]
    content: str
    selected_object: ChatSelection | None = None
    attachments: list[ChatAttachment] = Field(default_factory=list)
    job_ids: list[str] = Field(default_factory=list, exclude_if=lambda ids: not ids)


class Project(BaseModel):
    # Persisted, but not part of the legacy aggregate wire contract.
    timeline: StoredProjectTimeline | None = Field(default=None, exclude=True)
    visibility_target_kinds: dict[str, VisibilityTargetKind] = Field(
        default_factory=dict, exclude=True
    )
    effect_target_kinds: dict[str, str] = Field(default_factory=dict, exclude=True)
    cover_version: str | None = None
    bbox: BoundingBox | None = None
    viewport_appearance: ViewportAppearance = Field(
        default_factory=ViewportAppearance, exclude=True
    )
    id: str = Field(default_factory=new_id)
    name: str = Field(default="Untitled camera path", min_length=1, max_length=128)
    revision: int = 0
    anchors: dict[str, Anchor] = Field(default_factory=dict)
    scene_points: dict[str, ScenePoint] = Field(default_factory=dict)
    segments: list[TrajectorySegment] = Field(default_factory=list)
    camera_track: CameraTrack = Field(default_factory=CameraTrack)
    motion_profile: MotionProfile = Field(default_factory=MotionProfile)
    chat_history: list[ChatHistoryMessage] = Field(default_factory=list)


class ProjectTimelineCapability(BaseModel):
    version: Literal[1]
    visibility_tracks: Literal[True] = Field(description="Visibility authoring is supported.")
    native_visibility_tracks: Literal[True]
    fade_in_tracks: Literal[True]
    drop_in_tracks: Literal[True]
    seconds_camera_aim: Literal[True]


class ProjectCreate(BaseModel):
    name: str = Field(default="Untitled camera path", min_length=1, max_length=128)
    timeline_duration_seconds: ProjectDuration | None = Field(
        default=None, description="Start with a seconds timeline and no camera-progress track."
    )


class LegacyProjectRename(BaseModel):
    name: str = Field(min_length=1, max_length=128)


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ProjectUpdate(TypedDict, total=False):
    name: Annotated[str, Field(min_length=1, max_length=128)]
    viewport_appearance: ViewportAppearancePatch


def _require_project_update(values: ProjectUpdate) -> ProjectUpdate:
    if not values:
        raise ValueError("Provide a name or viewport appearance patch")
    return values


ProjectUpdateBody = Annotated[ProjectUpdate, AfterValidator(_require_project_update)]


class ProjectCoverUpdate(BaseModel):
    asset_id: UUID | None


class ProjectMetadata(BaseModel):
    id: str
    name: str
    revision: int
    anchor_count: int
    segment_count: int
    cover_version: str | None = None
    viewport_appearance: ViewportAppearance = Field(default_factory=ViewportAppearance)
    bbox: BoundingBox | None = Field(
        default=None,
        description="Stored world-space bounds of all model instances; null if empty or unknown.",
    )


class Trajectory(BaseModel):
    segments: list[TrajectorySegment] = Field(default_factory=list)


class AimTimeline(BaseModel):
    default_aim: CameraAim = Field(default_factory=FollowPathAim)
    keyframes: dict[str, CameraKeyframe] = Field(default_factory=dict)
    world_up: Vec3 = (0.0, 1.0, 0.0)


class OrientationTimeline(BaseModel):
    default_orientation: CameraOrientation = Field(default_factory=CameraOrientation)
    keyframes: dict[str, CameraOrientationKeyframe] = Field(default_factory=dict)


class DepthOfFieldTimeline(BaseModel):
    keyframes: dict[str, DepthOfFieldKeyframe] = Field(default_factory=dict)


class ChatHistory(BaseModel):
    messages: list[ChatHistoryMessage] = Field(default_factory=list)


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


class CompiledTrajectory(BaseModel):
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


class ChatMessage(BaseModel):
    id: str = Field(default_factory=new_id)
    message: str = Field(min_length=1, max_length=10_000)
    selected_object_id: str | None = Field(default=None, max_length=200)
    attachment_ids: list[str] = Field(default_factory=list, max_length=8)


class ChatResult(BaseModel):
    answer: str
    project: Project
    compiled: CompiledTrajectory


class ChatResponse(BaseModel):
    answer: str
    compiled: CompiledTrajectory


class FieldError(BaseModel):
    location: list[str | int]
    message: str
    type: str


class ErrorResponse(BaseModel):
    code: str
    detail: str
    field_errors: list[FieldError] | None = None
