import asyncio
from collections.abc import Container
from math import isfinite

from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import (
    DEFAULT_PROJECT_DURATION_SECONDS,
    OBJECT_EFFECT_FIELDS,
    AimTimeline,
    CameraTrack,
    CompiledTrajectory,
    DepthOfFieldTimeline,
    LidarTimeline,
    LookAtPointAim,
    MotionProfile,
    OrientationTimeline,
    Project,
    ProjectTimelinePatch,
    ScenePointDepthOfFieldFocus,
    SpiralSegment,
    SpiralSegmentCreate,
    SplineSegment,
    SplineSegmentCreate,
    StoredProjectTimeline,
    new_id,
)
from camera_path.models.camera_animation import TrajectoryReference
from camera_path.models.trajectory_object import TrajectoryObject, TrajectoryObjectCreate
from camera_path.persistence.records import ProjectRecord, ProjectTimelineRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.aim_timeline import AimTimelineRepository
from camera_path.repositories.anchor import AnchorRepository
from camera_path.repositories.camera_track import CameraTrackRepository
from camera_path.repositories.chat_message import ChatMessageRepository
from camera_path.repositories.depth_of_field_timeline import DepthOfFieldTimelineRepository
from camera_path.repositories.lidar_timeline import LidarTimelineRepository
from camera_path.repositories.orientation_timeline import OrientationTimelineRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.repositories.scene_point import ScenePointRepository
from camera_path.repositories.speed_timeline import SpeedTimelineRepository
from camera_path.repositories.trajectory import TrajectoryRepository
from camera_path.services.api_keys import require_destructive_permission
from camera_path.services.base import ServiceBase
from camera_path.services.revisions import WriteAuthorization, advance_project_revision
from camera_path.services.timeline_removals import (
    CAMERA_TRACK_FIELDS,
    removes_camera_track_content,
    removes_effect_tracks,
    removes_visibility_content,
)
from camera_path.trajectory import GeometryError, compile_project
from camera_path.trajectory.compiler import compile_trajectory_objects


def validate_seconds_point_references(
    previous: StoredProjectTimeline | None,
    updated: StoredProjectTimeline,
    scene_point_ids: Container[str],
) -> None:
    # A retained key can keep its own stale target, but cannot create or
    # transfer a missing reference even if another key still has that target.
    if updated.aim != "legacy":
        previous_aims = (
            {key.id: key.aim for key in previous.aim.keys}
            if previous is not None and previous.aim != "legacy"
            else {}
        )
        for key in updated.aim.keys:
            if (
                isinstance(key.aim, LookAtPointAim)
                and key.aim.scene_point_id not in scene_point_ids
                and previous_aims.get(key.id) != key.aim
            ):
                raise GeometryError("Camera Aim must reference a saved scene point")
    if updated.depth_of_field != "legacy":
        previous_focus = (
            {key.id: key.focus for key in previous.depth_of_field.keys}
            if previous is not None and previous.depth_of_field != "legacy"
            else {}
        )
        for key in updated.depth_of_field.keys:
            if (
                isinstance(key.focus, ScenePointDepthOfFieldFocus)
                and key.focus.scene_point_id not in scene_point_ids
                and previous_focus.get(key.id) != key.focus
            ):
                raise GeometryError("Depth of field must reference a saved scene point")


def validate_trajectory_references(
    timeline: StoredProjectTimeline | None, trajectory_ids: Container[str]
) -> None:
    if timeline is None:
        return
    for track in (timeline.camera_position, timeline.camera_orientation):
        if track is None:
            continue
        for key in track.keys:
            if (
                isinstance(key.value, TrajectoryReference)
                and key.value.trajectory_id not in trajectory_ids
            ):
                raise GeometryError("Camera track must reference a trajectory in the same project")


class TrajectoryService(ServiceBase):
    def __init__(self, repository: ProjectRepository, compile_tolerance: float = 1e-3) -> None:
        super().__init__(repository)
        self.compile_tolerance = compile_tolerance

    def compile_draft(self, project: Project) -> CompiledTrajectory:
        return compile_project(project, tolerance=self.compile_tolerance)

    async def patch_project_timeline(
        self, project_id: str, patch: ProjectTimelinePatch, expected: int, *, destructive: bool
    ) -> CompiledTrajectory:
        if not patch:
            raise GeometryError("Supply at least one timeline field")
        await self.repository.initialize()
        async with self.repository.session_factory.begin() as session:
            await advance_project_revision(session, project_id, expected)
            project = await self.repository._load(session, project_id, include_chat=False)
            if project.timeline is None:
                duration = self.compile_draft(project).duration_seconds
                previous = StoredProjectTimeline(
                    duration_seconds=duration
                    if duration > 0 and isfinite(duration)
                    else DEFAULT_PROJECT_DURATION_SECONDS
                )
            else:
                previous = project.timeline
            if previous.model_extra:
                raise GeometryError("This timeline requires a newer Camera Path API to edit")
            try:
                updated = StoredProjectTimeline.model_validate({**previous.model_dump(), **patch})
            except ValidationError as error:
                raise GeometryError(error.errors()[0]["msg"]) from error
            for name in CAMERA_TRACK_FIELDS:
                if name in patch and removes_camera_track_content(
                    name, getattr(previous, name), getattr(updated, name)
                ):
                    require_destructive_permission(destructive)
            validate_seconds_point_references(previous, updated, project.scene_points)
            validate_trajectory_references(
                updated, {curve.id for curve in project.trajectory_objects}
            )
            if "visibility_tracks" in patch:
                await self._validate_visibility_tracks(
                    session, project, previous, updated, destructive=destructive
                )
            for field in OBJECT_EFFECT_FIELDS:
                if field in patch:
                    await self._validate_effect_tracks(
                        session, project, previous, updated, field, destructive=destructive
                    )
            record = await session.get(ProjectTimelineRecord, project_id)
            payload = updated.to_storage()
            if record is None:
                session.add(ProjectTimelineRecord(project_id=project_id, data=payload))
            else:
                record.data = payload
            project.timeline = updated
            return self.compile_draft(project)

    async def replace_trajectory_objects(
        self,
        project_id: str,
        curves: list[TrajectoryObjectCreate],
        expected: int,
        *,
        destructive: bool,
    ) -> CompiledTrajectory:
        ids = {curve.id for curve in curves}
        if len(ids) != len(curves):
            raise GeometryError("Trajectory IDs must be unique within a project")
        # Bound and warm the derived table before taking the database write
        # transaction. Nothing on disk changes if compilation fails.
        await asyncio.to_thread(compile_trajectory_objects, curves, self.compile_tolerance)
        await self.repository.initialize()
        async with self.repository.session_factory.begin() as session:
            await advance_project_revision(session, project_id, expected)
            project = await self.repository._load(session, project_id, include_chat=False)
            previous = {curve.id: curve for curve in project.trajectory_objects}
            if previous.keys() - ids:
                require_destructive_permission(destructive)
            validate_trajectory_references(project.timeline, ids)
            # Preserve archived migration inputs on retained IDs.
            project.trajectory_objects = [
                TrajectoryObject(
                    **curve.model_dump(),
                    legacy_source=previous[curve.id].legacy_source
                    if curve.id in previous
                    else None,
                )
                for curve in curves
            ]
            compiled = self.compile_draft(project)
            record = await session.get(ProjectRecord, project_id)
            record.trajectory_objects = [
                curve.model_dump(mode="json") for curve in project.trajectory_objects
            ]
            return compiled

    @staticmethod
    async def _validate_visibility_tracks(
        session: AsyncSession,
        project: Project,
        previous: StoredProjectTimeline,
        updated: StoredProjectTimeline,
        *,
        destructive: bool,
    ) -> None:
        before = {track.target.key: track for track in previous.visibility_tracks}
        after = {track.target.key: track for track in updated.visibility_tracks}
        stale = previous.stale_visibility_targets(project.visibility_target_kinds)
        target_kinds = await SceneObjectRepository.visibility_target_kinds(
            session, project.id, after.keys() - stale
        )
        for id_, track in after.items():
            if id_ in stale:
                if track != before[id_]:
                    raise GeometryError("Remove the stale visibility track before reauthoring it")
            elif target_kinds.get(id_) != track.target.kind:
                raise GeometryError(
                    "Visibility must reference a saved scene resource of the selected kind"
                )
        if removes_visibility_content(before, after):
            require_destructive_permission(destructive)
        updated.retired_visibility_target_ids = sorted(stale & after.keys())
        project.visibility_target_kinds = target_kinds

    @staticmethod
    async def _validate_effect_tracks(
        session: AsyncSession,
        project: Project,
        previous: StoredProjectTimeline,
        updated: StoredProjectTimeline,
        field: str,
        *,
        destructive: bool,
    ) -> None:
        before = {track.target.key: track for track in getattr(previous, field)}
        after = {track.target.key: track for track in getattr(updated, field)}
        if removes_effect_tracks(before, after, field=field):
            require_destructive_permission(destructive)
        retired = previous.stale_effect_targets(field, project.effect_target_kinds)
        project.effect_target_kinds.update(
            await SceneObjectRepository.effect_target_kinds(session, project.id, after.keys())
        )
        for id_ in updated.stale_effect_targets(field, project.effect_target_kinds) | (
            retired & after.keys()
        ):
            if id_ in after and (id_ not in retired or after[id_] != before.get(id_)):
                raise GeometryError(
                    f"{field} requires an eligible saved target; "
                    "remove stale tracks before reauthoring"
                )
        if retained := sorted(retired & after.keys()):
            updated.retired_effect_target_ids[field] = retained
        else:
            updated.retired_effect_target_ids.pop(field, None)

    async def save_agent_draft(self, draft: Project, expected: int, *, on_commit=None) -> Project:
        """Commit the resources changed by a multi-command agent turn atomically."""
        return await self._save_draft(draft, expected, include_chat=True, on_commit=on_commit)

    async def save_project_draft(
        self, draft: Project, expected: int, *, authorize_write: WriteAuthorization | None = None
    ) -> Project:
        """Commit a project edit independently of the conversation."""
        return await self._save_draft(
            draft, expected, include_chat=False, authorize_write=authorize_write
        )

    async def _save_draft(
        self,
        draft: Project,
        expected: int,
        *,
        include_chat: bool,
        on_commit=None,
        authorize_write: WriteAuthorization | None = None,
    ) -> Project:
        async with self._transaction(draft, expected) as session:
            if authorize_write is not None:
                await authorize_write(session)
            before = await self.repository._load(session, draft.id, include_chat=include_chat)
            if before.anchors != draft.anchors:
                await AnchorRepository(session).replace(
                    draft.id, {**before.anchors, **draft.anchors}
                )
            if before.scene_points != draft.scene_points:
                await ScenePointRepository(session).replace(
                    draft.id, {**before.scene_points, **draft.scene_points}
                )
            await session.flush()

            if (
                before.camera_track.default_aim != draft.camera_track.default_aim
                or before.camera_track.world_up != draft.camera_track.world_up
            ):
                await CameraTrackRepository(session).set_aim(
                    draft.id, draft.camera_track.default_aim, draft.camera_track.world_up
                )
            if before.camera_track.default_orientation != draft.camera_track.default_orientation:
                await CameraTrackRepository(session).set_orientation(
                    draft.id, draft.camera_track.default_orientation
                )
            if before.segments != draft.segments:
                await TrajectoryRepository(session).replace(draft.id, draft.segments)
            if before.motion_profile != draft.motion_profile:
                await SpeedTimelineRepository(session).replace(draft.id, draft.motion_profile)
            if before.camera_track.keyframes != draft.camera_track.keyframes:
                await AimTimelineRepository(session).replace(
                    draft.id,
                    AimTimeline(
                        default_aim=draft.camera_track.default_aim,
                        world_up=draft.camera_track.world_up,
                        keyframes=draft.camera_track.keyframes,
                    ),
                )
            if (
                before.camera_track.orientation_keyframes
                != draft.camera_track.orientation_keyframes
            ):
                await OrientationTimelineRepository(session).replace(
                    draft.id,
                    OrientationTimeline(
                        default_orientation=draft.camera_track.default_orientation,
                        keyframes=draft.camera_track.orientation_keyframes,
                    ),
                )
            if (
                before.camera_track.depth_of_field_keyframes
                != draft.camera_track.depth_of_field_keyframes
            ):
                await DepthOfFieldTimelineRepository(session).replace(
                    draft.id,
                    DepthOfFieldTimeline(keyframes=draft.camera_track.depth_of_field_keyframes),
                )
            if before.camera_track.lidar_keyframe != draft.camera_track.lidar_keyframe:
                await LidarTimelineRepository(session).replace(
                    draft.id, LidarTimeline(lidar_keyframe=draft.camera_track.lidar_keyframe)
                )
            await session.flush()
            if before.anchors != draft.anchors:
                await AnchorRepository(session).replace(draft.id, draft.anchors)
            if before.scene_points != draft.scene_points:
                await ScenePointRepository(session).replace(draft.id, draft.scene_points)
            if include_chat and before.chat_history != draft.chat_history:
                await ChatMessageRepository(session).replace(draft.id, draft.chat_history)
            if on_commit is not None:
                await on_commit(session)
        return draft

    async def _save_trajectory(
        self, draft: Project, expected: int, *, clear: bool = False
    ) -> Project:
        async with self._transaction(draft, expected) as session:
            await TrajectoryRepository(session).replace(draft.id, draft.segments)
            if clear:
                await SpeedTimelineRepository(session).replace(draft.id, draft.motion_profile)
                await CameraTrackRepository(session).set_aim(
                    draft.id, draft.camera_track.default_aim, draft.camera_track.world_up
                )
                await CameraTrackRepository(session).set_orientation(
                    draft.id, draft.camera_track.default_orientation
                )
                await AimTimelineRepository(session).replace(
                    draft.id,
                    AimTimeline(
                        default_aim=draft.camera_track.default_aim,
                        world_up=draft.camera_track.world_up,
                        keyframes=draft.camera_track.keyframes,
                    ),
                )
                await OrientationTimelineRepository(session).replace(
                    draft.id,
                    OrientationTimeline(
                        default_orientation=draft.camera_track.default_orientation,
                        keyframes=draft.camera_track.orientation_keyframes,
                    ),
                )
                await DepthOfFieldTimelineRepository(session).replace(
                    draft.id,
                    DepthOfFieldTimeline(keyframes=draft.camera_track.depth_of_field_keyframes),
                )
                await LidarTimelineRepository(session).replace(draft.id, LidarTimeline())
        return draft

    async def clear_trajectory(self, project_id: str) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        draft.segments.clear()
        draft.motion_profile = MotionProfile()
        draft.camera_track = CameraTrack()
        return await self._save_trajectory(draft, expected, clear=True)

    async def add_spline(self, project_id: str, data: SplineSegmentCreate) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        draft.segments.append(SplineSegment(id=new_id(), **data.model_dump()))
        return await self._save_trajectory(draft, expected)

    async def add_spiral(self, project_id: str, data: SpiralSegmentCreate) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        draft.segments.append(SpiralSegment(id=new_id(), **data.model_dump()))
        self.compile_draft(draft)
        return await self._save_trajectory(draft, expected)

    async def delete_segment(self, project_id: str, segment_id: str) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision
        before = len(draft.segments)
        draft.segments = [item for item in draft.segments if item.id != segment_id]
        if len(draft.segments) == before:
            raise KeyError(f"segment {segment_id} not found")
        return await self._save_trajectory(draft, expected)

    async def compile(self, project_id: str) -> CompiledTrajectory:
        # Compiled output and its ETag are a single readback resource. SQLite
        # does not begin a transaction on SELECT in legacy transaction mode.
        await self.repository.initialize()
        async with self.repository.session_factory() as session:
            await session.execute(text("BEGIN"))
            project = await self.repository._load(session, project_id, include_chat=False)
        return self.compile_draft(project)
