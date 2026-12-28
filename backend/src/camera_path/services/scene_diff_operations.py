"""Finite, typed scene-diff payloads and in-transaction application (no HTTP dispatch)."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    model_validator,
    with_config,
)
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from typing_extensions import TypedDict

from camera_path.models import (
    AnchorCreate,
    CameraKeyframeCreate,
    CameraOrientationKeyframeCreate,
    DepthOfFieldKeyframeCreate,
    LidarSettings,
    SpeedKeyframeCreate,
    SpiralSegment,
    SplineSegment,
)
from camera_path.persistence.marker_conversions import ArchivedCommentThreadRecord
from camera_path.persistence.records import CommentPinRecord, SceneObjectRecord
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.job_pass_models import JobDefinition
from camera_path.services.scene_lights import SceneLight
from camera_path.services.scene_objects import Quaternion, Scale3, Vec3, require_scene_model_file
from camera_path.services.scene_primitives import ScenePrimitive
from camera_path.viewport_appearance import ViewportBackgroundPatch, ViewportVignettePatch

SceneId = Annotated[str, Field(min_length=1, max_length=128)]
NewPlacementId = Annotated[
    str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
]
Name = Annotated[str, Field(min_length=1, max_length=200, pattern=r"\S")]
ORIGIN = (0.0, 0.0, 0.0)
IDENTITY = (0.0, 0.0, 0.0, 1.0)
UNIT = (1.0, 1.0, 1.0)


class SceneDiffObject(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SceneDiffAsset(SceneDiffObject):
    asset_id: SceneId
    file_id: SceneId


class SceneDiffModelData(SceneDiffObject):
    name: Name
    asset: SceneDiffAsset | None = None
    primitive: ScenePrimitive | None = None
    parent_id: SceneId | None = None
    visible: StrictBool = True
    position: Vec3 = ORIGIN
    quaternion: Quaternion = IDENTITY
    scale: Scale3 = UNIT

    @model_validator(mode="after")
    def one_model_source(self):
        if (self.asset is None) == (self.primitive is None):
            raise ValueError("Specify exactly one of asset and primitive")
        return self


class SceneDiffLightData(SceneDiffObject):
    name: Name
    light: SceneLight
    visible: StrictBool = True
    position: Vec3 | None = None

    @model_validator(mode="after")
    def point_position(self):
        if self.position is not None and self.light.type != "point":
            raise ValueError("Only point lights have a position")
        return self


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class SceneDiffModelChanges(TypedDict, total=False):
    name: Name
    asset: SceneDiffAsset
    parent_id: SceneId | None
    visible: StrictBool
    position: Vec3
    quaternion: Quaternion
    scale: Scale3


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class SceneDiffLightChanges(TypedDict, total=False):
    name: Name
    visible: StrictBool
    position: Vec3
    light: SceneLight


def require_changes(values):
    if not values:
        raise ValueError("Specify at least one field to update")
    return values


class SceneDiffCreateModel(SceneDiffObject):
    op: Literal["create_model"]
    object_id: NewPlacementId
    data: SceneDiffModelData


class SceneDiffUpdateModel(SceneDiffObject):
    op: Literal["update_model"]
    object_id: SceneId
    changes: Annotated[SceneDiffModelChanges, AfterValidator(require_changes)]


class SceneDiffDeleteModel(SceneDiffObject):
    op: Literal["delete_model"]
    object_id: SceneId


class SceneDiffCreateLight(SceneDiffObject):
    op: Literal["create_light"]
    object_id: NewPlacementId
    data: SceneDiffLightData


class SceneDiffUpdateLight(SceneDiffObject):
    op: Literal["update_light"]
    object_id: SceneId
    changes: Annotated[SceneDiffLightChanges, AfterValidator(require_changes)]


class SceneDiffDeleteLight(SceneDiffObject):
    op: Literal["delete_light"]
    object_id: SceneId


class SceneDiffCreateAnchor(SceneDiffObject):
    op: Literal["create_anchor"]
    data: AnchorCreate = Field(description="New scene anchor. Its ID is assigned only on Apply.")


class SceneDiffSetSkybox(SceneDiffObject):
    op: Literal["set_skybox"]
    object_id: SceneId = Field(description="Existing skybox ID, or a fresh UUIDv4 when adding one.")
    asset: SceneDiffAsset | None = Field(
        description="Primary Library panorama file; null removes the skybox."
    )
    visible: StrictBool = True


class SceneDiffSetViewportBackground(SceneDiffObject):
    op: Literal["set_viewport_background"]
    changes: ViewportBackgroundPatch = Field(description="Patch theme colors; null clears a color.")


class SceneDiffSetViewportVignette(SceneDiffObject):
    op: Literal["set_viewport_vignette"]
    changes: ViewportVignettePatch | None = Field(
        description="Patch vignette fields or reset with null."
    )


def distinct_members(ids: list[str]) -> list[str]:
    if len(set(ids)) != len(ids):
        raise ValueError("Select distinct scene object IDs")
    return ids


class SceneDiffGroupObjects(SceneDiffObject):
    op: Literal["group_objects"]
    object_id: NewPlacementId = Field(description="Fresh placement ID for the new group.")
    object_ids: Annotated[
        list[SceneId], Field(min_length=2, max_length=256), AfterValidator(distinct_members)
    ]
    name: Name = "Group"


class SceneDiffUngroupObjects(SceneDiffObject):
    op: Literal["ungroup_objects"]
    object_id: SceneId = Field(description="Group to remove after promoting its direct children.")


GlbIndex = Annotated[int, Field(strict=True, ge=0, le=2_147_483_647)]


class SceneDiffDecomposeGlb(SceneDiffObject):
    op: Literal["decompose_glb"]
    object_id: SceneId = Field(
        description="Exact GLB placement to retain as a transform-only group."
    )
    scene_index: GlbIndex | None = None
    wrapper_node_index: GlbIndex | None = None


STRUCTURAL_COMMANDS = (SceneDiffGroupObjects, SceneDiffUngroupObjects, SceneDiffDecomposeGlb)


class ProposalSplineSegment(SplineSegment):
    model_config = ConfigDict(extra="forbid")
    id: NewPlacementId
    kind: Literal["spline"]
    anchor_ids: list[SceneId] = Field(min_length=2, max_length=16)


class ProposalSpiralSegment(SpiralSegment):
    model_config = ConfigDict(extra="forbid")
    id: NewPlacementId
    kind: Literal["spiral"]
    start_anchor_id: SceneId
    center_anchor_id: SceneId
    end_anchor_id: SceneId


ProposalSegment = Annotated[
    ProposalSplineSegment | ProposalSpiralSegment, Field(discriminator="kind")
]


class SceneDiffSetTrajectory(SceneDiffObject):
    op: Literal["set_trajectory"]
    segments: list[ProposalSegment] = Field(
        min_length=1, max_length=16, description="Ordered replacement route using saved anchors."
    )

    @model_validator(mode="after")
    def unique_segment_ids(self):
        distinct_members([segment.id for segment in self.segments])
        return self


class ProposalPipelineDefinition(JobDefinition):
    project_id: UUID


class SceneDiffSetPipelineDraft(SceneDiffObject):
    op: Literal["set_pipeline_draft"]
    mode: Literal["create", "replace"]
    job_id: UUID
    definition: ProposalPipelineDefinition = Field(
        description="Pass definition for this project. Never queues a job."
    )


class ProposalKeyframeId(SceneDiffObject):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    id: NewPlacementId = Field(description="Fresh canonical UUIDv4 to persist for this entry.")


class ProposalAimKeyframe(CameraKeyframeCreate, ProposalKeyframeId):
    kind: Literal["aim"]


class ProposalOrientationKeyframe(CameraOrientationKeyframeCreate, ProposalKeyframeId):
    kind: Literal["orientation"]


class ProposalDepthOfFieldKeyframe(DepthOfFieldKeyframeCreate, ProposalKeyframeId):
    kind: Literal["depth_of_field"]


class ProposalSpeedKeyframe(SpeedKeyframeCreate, ProposalKeyframeId):
    kind: Literal["speed"]


class ProposalLidarTimeline(LidarSettings, ProposalKeyframeId):
    kind: Literal["lidar"]


KeyedTimelineKind = Literal["aim", "orientation", "depth_of_field", "speed"]
ProposalKeyframe = (
    ProposalAimKeyframe
    | ProposalOrientationKeyframe
    | ProposalDepthOfFieldKeyframe
    | ProposalSpeedKeyframe
)


class KeyedTimelineTarget(SceneDiffObject):
    kind: KeyedTimelineKind


class LidarTimelineTarget(SceneDiffObject):
    kind: Literal["lidar"]
    id: SceneId = Field(description="Exact ID of the saved LiDAR presence entry.")


class SceneDiffAddTimeline(SceneDiffObject):
    op: Literal["add_timeline"]
    timeline: ProposalKeyframe | ProposalLidarTimeline = Field(
        discriminator="kind",
        description="Add an absent track with its first keyframe, or static LiDAR settings.",
    )


class SceneDiffRemoveTimeline(SceneDiffObject):
    op: Literal["remove_timeline"]
    timeline: KeyedTimelineTarget | LidarTimelineTarget = Field(
        discriminator="kind",
        description="Remove only this project-scoped track, including its own keys and defaults.",
    )


class SceneDiffAddKeyframe(SceneDiffObject):
    op: Literal["add_keyframe"]
    keyframe: ProposalKeyframe = Field(
        discriminator="kind", description="Add a keyframe to a currently present keyed track."
    )


class SceneDiffRemoveKeyframe(SceneDiffObject):
    op: Literal["remove_keyframe"]
    timeline: KeyedTimelineKind
    keyframe_id: SceneId = Field(description="Exact keyframe ID in the named project track.")


TIMELINE_COMMANDS = (
    SceneDiffAddTimeline,
    SceneDiffRemoveTimeline,
    SceneDiffAddKeyframe,
    SceneDiffRemoveKeyframe,
)
SINGLE_CAMERA_COMMANDS = (SceneDiffSetTrajectory, SceneDiffSetPipelineDraft)
CAMERA_COMMANDS = (*SINGLE_CAMERA_COMMANDS, *TIMELINE_COMMANDS)


SceneDiffPlacementOperation = (
    SceneDiffCreateModel
    | SceneDiffUpdateModel
    | SceneDiffDeleteModel
    | SceneDiffCreateLight
    | SceneDiffUpdateLight
    | SceneDiffDeleteLight
    | SceneDiffSetSkybox
    | SceneDiffSetViewportBackground
    | SceneDiffSetViewportVignette
    | SceneDiffGroupObjects
    | SceneDiffUngroupObjects
    | SceneDiffDecomposeGlb
)
SceneDiffOperation = Annotated[
    SceneDiffPlacementOperation
    | SceneDiffCreateAnchor
    | SceneDiffSetTrajectory
    | SceneDiffSetPipelineDraft
    | SceneDiffAddTimeline
    | SceneDiffRemoveTimeline
    | SceneDiffAddKeyframe
    | SceneDiffRemoveKeyframe,
    Field(discriminator="op"),
]


async def require_scene_diff_model(session: AsyncSession, asset: SceneDiffAsset) -> None:
    try:
        await require_scene_model_file(session, asset.asset_id, asset.file_id)
    except (KeyError, ValueError) as error:
        raise ReferenceConflictError(error.args[0]) from error


async def require_unreferenced(session: AsyncSession, object_id: str) -> None:
    # The canonical detach path uses ON DELETE SET NULL. A proposal must not silently
    # sever active, applied or suspended pin links (including pre-0063 archives).
    for link in (CommentPinRecord, ArchivedCommentThreadRecord):
        if await session.scalar(
            select(link.scene_object_id).where(link.scene_object_id == object_id).limit(1)
        ):
            raise ReferenceConflictError("Scene object is referenced by a comment thread")


async def remove_unreferenced_placement(
    session: AsyncSession, repository: SceneObjectRepository, project_id: str, object_id: str
) -> None:
    await require_unreferenced(session, object_id)
    await repository.remove(session, project_id, object_id, refresh_bounds=False)


class SceneDiffExecutor:
    def __init__(self, repository: SceneObjectRepository):
        self.repository = repository

    async def execute(
        self,
        session: AsyncSession,
        project_id: str,
        op: SceneDiffPlacementOperation,
    ) -> bool:
        """Apply one command under the caller's lock, returning whether model bounds are dirty."""
        if isinstance(op, SceneDiffGroupObjects):
            try:
                await self.repository.group(
                    session,
                    project_id,
                    op.object_ids,
                    group_id=op.object_id,
                    name=op.name.strip(),
                    refresh_bounds=False,
                )
            except ValueError as error:
                raise ReferenceConflictError(str(error)) from error
            return True
        target = await session.get(SceneObjectRecord, op.object_id, populate_existing=True)
        if isinstance(op, (SceneDiffCreateModel, SceneDiffCreateLight)):
            if target is not None:
                raise ReferenceConflictError("Scene object ID is already in use")
            await self._create(session, project_id, op)
            return isinstance(op, SceneDiffCreateModel)
        if target is None or target.project_id != project_id or target.is_skybox:
            raise ReferenceConflictError("Model or light not found in this project")
        if isinstance(op, SceneDiffUngroupObjects):
            await require_unreferenced(session, target.id)
            try:
                await self.repository.ungroup(session, project_id, target.id, refresh_bounds=False)
            except ValueError as error:
                raise ReferenceConflictError(str(error)) from error
            return True
        if target.is_group:
            raise ReferenceConflictError("Model and light operations cannot target a scene group")
        is_model = isinstance(op, (SceneDiffUpdateModel, SceneDiffDeleteModel))
        if (target.light is None) != is_model:
            raise ReferenceConflictError("Operation does not match the scene object kind")
        if isinstance(op, (SceneDiffDeleteModel, SceneDiffDeleteLight)):
            await remove_unreferenced_placement(session, self.repository, project_id, target.id)
        else:
            changes = op.model_dump(mode="json")["changes"]
            if (
                target.light is not None
                and "light" in changes
                and target.light["type"] != changes["light"]["type"]
            ):
                raise ReferenceConflictError(
                    "Light settings must match the existing scene light type"
                )
            replacement = None
            if asset := changes.pop("asset", None):
                if target.library_asset_id is None:
                    raise ReferenceConflictError(
                        "Only a Library model can replace its Library asset"
                    )
                await require_scene_diff_model(session, SceneDiffAsset.model_validate(asset))
                replacement = (asset["asset_id"], asset["file_id"])
            await self.repository.update(
                session,
                project_id,
                target.id,
                changes,
                replacement=replacement,
                replace_model_asset=True,
                refresh_bounds=False,
            )
        return is_model

    async def _create(self, session, project_id, op: SceneDiffCreateModel | SceneDiffCreateLight):
        data = op.data
        asset = primitive = light = parent = None
        if isinstance(data, SceneDiffModelData):
            asset, parent = data.asset, data.parent_id
            if asset is not None:
                await require_scene_diff_model(session, asset)
            if data.primitive is not None:
                primitive = data.primitive.model_dump_json()
            transform = {
                "position": data.position,
                "quaternion": data.quaternion,
                "scale": data.scale,
            }
        else:
            light = data.light.model_dump(mode="json")
            position = data.position or ((2.0, 3.0, 2.0) if data.light.type == "point" else ORIGIN)
            transform = {"position": position}
        await self.repository.add(
            session,
            project_id,
            asset.asset_id if asset else None,
            asset.file_id if asset else None,
            data.name,
            parent,
            transform,
            primitive=primitive,
            light=light,
            placement_id=op.object_id,
            name=data.name,
            visible=data.visible,
            refresh_bounds=False,
        )
