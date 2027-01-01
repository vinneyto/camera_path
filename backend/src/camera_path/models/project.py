from __future__ import annotations

from typing import Annotated
from uuid import UUID

from pydantic import (
    UUID4,
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    with_config,
)
from typing_extensions import TypedDict

from camera_path.models.camera import (
    CameraTrack,
)
from camera_path.models.chat_history import (
    ChatHistoryMessage,
)
from camera_path.models.common import (
    BoundingBox,
    new_id,
)
from camera_path.models.scene import (
    Anchor,
    ScenePoint,
)
from camera_path.models.timeline import (
    StoredProjectTimeline,
)
from camera_path.models.timeline_tracks import (
    ProjectDuration,
    VisibilityTargetKind,
)
from camera_path.models.trajectory import (
    MotionProfile,
    TrajectorySegment,
)
from camera_path.models.trajectory_object import TrajectoryObject
from camera_path.viewport_appearance import ViewportAppearance, ViewportAppearancePatch

PROJECT_NAME_MAX_LENGTH = 128


class Project(BaseModel):
    # Persisted, but not part of the legacy aggregate wire contract.
    trajectory_objects: list[TrajectoryObject] = Field(default_factory=list, exclude=True)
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
    name: str = Field(
        default="Untitled camera path", min_length=1, max_length=PROJECT_NAME_MAX_LENGTH
    )
    revision: int = 0
    anchors: dict[str, Anchor] = Field(default_factory=dict)
    scene_points: dict[str, ScenePoint] = Field(default_factory=dict)
    segments: list[TrajectorySegment] = Field(default_factory=list)
    camera_track: CameraTrack = Field(default_factory=CameraTrack)
    motion_profile: MotionProfile = Field(default_factory=MotionProfile)
    chat_history: list[ChatHistoryMessage] = Field(default_factory=list)


class ProjectCreate(BaseModel):
    name: str = Field(
        default="Untitled camera path", min_length=1, max_length=PROJECT_NAME_MAX_LENGTH
    )
    timeline_duration_seconds: ProjectDuration | None = Field(
        default=None, description="Start with a seconds timeline and no camera-progress track."
    )


class LegacyProjectRename(BaseModel):
    name: str = Field(min_length=1, max_length=PROJECT_NAME_MAX_LENGTH)


class ProjectDuplicate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: UUID4 = Field(description="Client-generated UUID; reuse it for the same attempt.")
    name: str | None = Field(
        default=None,
        min_length=1,
        max_length=PROJECT_NAME_MAX_LENGTH,
        description="Defaults to the saved source name plus ' (copy)', within 128 characters.",
    )


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class ProjectUpdate(TypedDict, total=False):
    name: Annotated[str, Field(min_length=1, max_length=PROJECT_NAME_MAX_LENGTH)]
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
