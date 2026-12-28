"""Resolve granular edits against the canonical project and persist only changed tracks."""

from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import (
    AimTimeline,
    CameraKeyframe,
    CameraOrientation,
    CameraOrientationKeyframe,
    DepthOfFieldKeyframe,
    DepthOfFieldTimeline,
    LidarKeyframe,
    LidarTimeline,
    LookAtPointAim,
    MotionProfile,
    OrientationTimeline,
    Project,
    ScenePointDepthOfFieldFocus,
    SpeedKeyframe,
)
from camera_path.repositories.aim_timeline import AimTimelineRepository
from camera_path.repositories.camera_track import CameraTrackRepository
from camera_path.repositories.depth_of_field_timeline import DepthOfFieldTimelineRepository
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.lidar_timeline import LidarTimelineRepository
from camera_path.repositories.orientation_timeline import OrientationTimelineRepository
from camera_path.repositories.speed_timeline import SpeedTimelineRepository
from camera_path.services.scene_diff_operations import (
    TIMELINE_COMMANDS,
    ProposalLidarTimeline,
    SceneDiffAddKeyframe,
    SceneDiffAddTimeline,
    SceneDiffOperation,
    SceneDiffRemoveKeyframe,
    SceneDiffRemoveTimeline,
    SceneDiffSetTrajectory,
)

KEYFRAME_MODELS = {
    "aim": CameraKeyframe,
    "orientation": CameraOrientationKeyframe,
    "depth_of_field": DepthOfFieldKeyframe,
    "speed": SpeedKeyframe,
}


def aim_timeline(project: Project) -> AimTimeline:
    camera = project.camera_track
    return AimTimeline(
        default_aim=camera.default_aim, world_up=camera.world_up, keyframes=camera.keyframes
    )


def orientation_timeline(project: Project) -> OrientationTimeline:
    camera = project.camera_track
    return OrientationTimeline(
        default_orientation=camera.default_orientation, keyframes=camera.orientation_keyframes
    )


def referenced_points(project: Project) -> set[str]:
    camera = project.camera_track
    return {
        aim.scene_point_id
        for aim in [camera.default_aim, *(key.aim for key in camera.keyframes.values())]
        if isinstance(aim, LookAtPointAim)
    } | {
        key.focus.scene_point_id
        for key in camera.depth_of_field_keyframes.values()
        if isinstance(key.focus, ScenePointDepthOfFieldFocus)
    }


class TimelineFold:
    def __init__(self, draft: Project):
        self.draft = draft
        self.keys = {
            "aim": draft.camera_track.keyframes,
            "orientation": draft.camera_track.orientation_keyframes,
            "depth_of_field": draft.camera_track.depth_of_field_keyframes,
            "speed": draft.motion_profile.keyframes,
        }
        # Even if an earlier operation removes an entry, a later add cannot
        # reinterpret the reviewed ID as a different entry in the same fold.
        self.reserved = {(kind, id_) for kind, keys in self.keys.items() for id_ in keys}
        if lidar := draft.camera_track.lidar_keyframe:
            self.reserved.add(("lidar", lidar.id))

    def present(self, kind: str) -> bool:
        if kind == "lidar":
            return self.draft.camera_track.lidar_keyframe is not None
        if self.keys[kind]:
            return True
        if kind == "aim":
            return aim_timeline(self.draft) != AimTimeline()
        if kind == "orientation":
            return self.draft.camera_track.default_orientation != CameraOrientation()
        if kind == "speed":
            return self.draft.motion_profile.default_speed != 1.0
        return False

    def execute(
        self,
        op: SceneDiffAddTimeline
        | SceneDiffRemoveTimeline
        | SceneDiffAddKeyframe
        | SceneDiffRemoveKeyframe,
    ) -> None:
        if isinstance(op, SceneDiffRemoveKeyframe):
            keys = self.keys[op.timeline]
            if op.keyframe_id not in keys:
                raise ReferenceConflictError(f"Keyframe is not in the {op.timeline} timeline")
            del keys[op.keyframe_id]
            return
        if isinstance(op, SceneDiffRemoveTimeline):
            kind = op.timeline.kind
            if not self.present(kind):
                raise ReferenceConflictError(f"The {kind} timeline is not present")
            camera = self.draft.camera_track
            if kind == "lidar":
                if camera.lidar_keyframe.id != op.timeline.id:
                    raise ReferenceConflictError("The LiDAR timeline is not the named entry")
                camera.lidar_keyframe = None
                return
            self.keys[kind].clear()
            if kind == "aim":
                defaults = AimTimeline()
                camera.default_aim, camera.world_up = defaults.default_aim, defaults.world_up
            elif kind == "orientation":
                camera.default_orientation = CameraOrientation()
            elif kind == "speed":
                self.draft.motion_profile.default_speed = MotionProfile().default_speed
            return

        adding_timeline = isinstance(op, SceneDiffAddTimeline)
        item = op.timeline if adding_timeline else op.keyframe
        kind = item.kind
        if self.present(kind) == adding_timeline:
            condition = "already present" if adding_timeline else "not present"
            raise ReferenceConflictError(f"The {kind} timeline is {condition}")
        if (kind, item.id) in self.reserved:
            raise ReferenceConflictError("A new timeline entry must use a fresh ID")
        self.reserved.add((kind, item.id))
        values = item.model_dump(exclude={"kind"})
        if isinstance(item, ProposalLidarTimeline):
            self.draft.camera_track.lidar_keyframe = LidarKeyframe(**values)
            return
        if any(other.path_position == item.path_position for other in self.keys[kind].values()):
            raise ReferenceConflictError(f"The {kind} timeline already has a key at that position")
        key = KEYFRAME_MODELS[kind](**values)
        point = getattr(key, "aim", None) or getattr(key, "focus", None)
        if isinstance(point, (LookAtPointAim, ScenePointDepthOfFieldFocus)) and (
            point.scene_point_id not in self.draft.scene_points
        ):
            raise ReferenceConflictError(
                "The keyframe must reference a saved scene point in this project"
            )
        self.keys[kind][key.id] = key


def fold_trajectory(before: Project, operations: list[SceneDiffOperation]) -> Project:
    # Anchors and scene points are read-only inputs. Copy only the state the
    # ordered fold may mutate so unrelated resources stay untouched.
    draft = before.model_copy(
        update={
            "camera_track": before.camera_track.model_copy(deep=True),
            "motion_profile": before.motion_profile.model_copy(deep=True),
        }
    )
    fold = TimelineFold(draft)
    for index, op in enumerate(operations, 1):
        if isinstance(op, SceneDiffSetTrajectory):
            draft.segments = op.segments
        elif isinstance(op, TIMELINE_COMMANDS):
            try:
                if not draft.segments:
                    raise ReferenceConflictError(
                        "A timeline edit requires a saved or earlier proposed route"
                    )
                fold.execute(op)
            except ReferenceConflictError as error:
                raise ReferenceConflictError(f"Operation {index}: {error.args[0]}") from error
    return draft


async def persist_timeline_changes(session: AsyncSession, before: Project, after: Project) -> None:
    project_id = before.id
    old, new = before.camera_track, after.camera_track
    track = CameraTrackRepository(session)
    if old.default_aim != new.default_aim or old.world_up != new.world_up:
        await track.set_aim(project_id, new.default_aim, new.world_up)
    if old.default_orientation != new.default_orientation:
        await track.set_orientation(project_id, new.default_orientation)
    if old.keyframes != new.keyframes:
        await AimTimelineRepository(session).replace(project_id, aim_timeline(after))
    if old.orientation_keyframes != new.orientation_keyframes:
        await OrientationTimelineRepository(session).replace(
            project_id, orientation_timeline(after)
        )
    if old.depth_of_field_keyframes != new.depth_of_field_keyframes:
        await DepthOfFieldTimelineRepository(session).replace(
            project_id, DepthOfFieldTimeline(keyframes=new.depth_of_field_keyframes)
        )
    if old.lidar_keyframe != new.lidar_keyframe:
        await LidarTimelineRepository(session).replace(
            project_id, LidarTimeline(lidar_keyframe=new.lidar_keyframe)
        )
    if before.motion_profile != after.motion_profile:
        await SpeedTimelineRepository(session).replace(project_id, after.motion_profile)
