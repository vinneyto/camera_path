from __future__ import annotations

import asyncio

from sqlalchemy import delete, func, inspect, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import (
    OBJECT_EFFECT_FIELDS,
    AimTimeline,
    CameraTrack,
    DepthOfFieldTimeline,
    LidarTimeline,
    OrientationTimeline,
    Project,
    ProjectMetadata,
    StoredProjectTimeline,
)
from camera_path.persistence.database import create_engine_and_session_factory
from camera_path.persistence.records import (
    AnchorRecord,
    Base,
    ProjectRecord,
    ProjectTimelineRecord,
    TrajectorySegmentRecord,
)
from camera_path.repositories.aim_timeline import AimTimelineRepository
from camera_path.repositories.anchor import AnchorRepository
from camera_path.repositories.camera_track import CameraTrackRepository
from camera_path.repositories.chat_message import ChatMessageRepository
from camera_path.repositories.depth_of_field_timeline import (
    DepthOfFieldTimelineRepository,
)
from camera_path.repositories.exceptions import ProjectNotFoundError, RevisionConflictError
from camera_path.repositories.lidar_timeline import LidarTimelineRepository
from camera_path.repositories.orientation_timeline import (
    OrientationTimelineRepository,
)
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.repositories.scene_point import ScenePointRepository
from camera_path.repositories.speed_timeline import SpeedTimelineRepository
from camera_path.repositories.trajectory import TrajectoryRepository
from camera_path.viewport_appearance import ViewportAppearance


class ProjectRepository:
    """Compatibility aggregate assembled from normalized resource repositories."""

    def __init__(self, database_url: str) -> None:
        self.engine, self.session_factory = create_engine_and_session_factory(database_url)
        self._initialized = False
        self._initialize_lock = asyncio.Lock()

    async def initialize(self) -> None:
        if self._initialized:
            return
        async with self._initialize_lock:
            if self._initialized:
                return
            async with self.engine.begin() as connection:
                if await connection.run_sync(
                    lambda conn: inspect(conn).has_table("project_clouds")
                ):
                    raise RuntimeError(
                        "Legacy scene database: run alembic upgrade head before starting"
                    )
                await connection.run_sync(Base.metadata.create_all)
            self._initialized = True

    async def close(self) -> None:
        await self.engine.dispose()

    async def create(self, project: Project) -> Project:
        await self.initialize()
        async with self.session_factory.begin() as session:
            session.add(
                ProjectRecord(
                    id=project.id,
                    name=project.name,
                    revision=project.revision,
                    viewport_appearance=project.viewport_appearance.to_storage(),
                    trajectory_objects=[
                        curve.model_dump(mode="json") for curve in project.trajectory_objects
                    ]
                    or None,
                )
            )
            await session.flush()
            await self._insert_resources(session, project)
        return project.model_copy(deep=True)

    async def get(self, project_id: str, *, include_chat: bool = True) -> Project:
        await self.initialize()
        async with self.session_factory() as session:
            project = await self._load(session, project_id, include_chat=include_chat)
            return project.model_copy(deep=True)

    async def list(self) -> list[Project]:
        await self.initialize()
        async with self.session_factory() as session:
            ids = list(await session.scalars(select(ProjectRecord.id).order_by(ProjectRecord.id)))
            return [await self._load(session, project_id) for project_id in ids]

    async def get_revision(self, project_id: str) -> int | None:
        await self.initialize()
        async with self.session_factory() as session:
            return await session.scalar(
                select(ProjectRecord.revision).where(ProjectRecord.id == project_id)
            )

    async def list_metadata(self) -> list[ProjectMetadata]:
        await self.initialize()
        async with self.session_factory() as session:
            rows = (await session.execute(self._metadata_query().order_by(ProjectRecord.id))).all()
            return [self._metadata(row._mapping) for row in rows]

    async def get_metadata(self, project_id: str) -> ProjectMetadata:
        await self.initialize()
        async with self.session_factory() as session:
            return await self.read_metadata(session, project_id)

    @classmethod
    async def read_metadata(cls, session: AsyncSession, project_id: str) -> ProjectMetadata:
        row = (
            await session.execute(cls._metadata_query().where(ProjectRecord.id == project_id))
        ).one_or_none()
        if row is None:
            raise ProjectNotFoundError(project_id)
        return cls._metadata(row._mapping)

    @staticmethod
    def _metadata(values) -> ProjectMetadata:
        data = dict(values)
        data["viewport_appearance"] = ViewportAppearance.from_storage(data["viewport_appearance"])
        return ProjectMetadata.model_validate(data)

    @staticmethod
    def readable_project_names():
        # Project metadata is public today. Keep catalogue/detail and embedded
        # comment references on the same read scope if visibility changes.
        return select(ProjectRecord.id, ProjectRecord.name).select_from(ProjectRecord)

    @classmethod
    def publicly_readable_ids(cls):
        return cls.readable_project_names().with_only_columns(
            ProjectRecord.id, maintain_column_froms=True
        )

    @classmethod
    def _metadata_query(cls):
        anchors = (
            select(AnchorRecord.project_id, func.count().label("anchor_count"))
            .group_by(AnchorRecord.project_id)
            .subquery()
        )
        segments = (
            select(TrajectorySegmentRecord.project_id, func.count().label("segment_count"))
            .group_by(TrajectorySegmentRecord.project_id)
            .subquery()
        )
        return (
            cls.readable_project_names()
            .add_columns(
                ProjectRecord.revision,
                ProjectRecord.cover_version,
                ProjectRecord.bbox,
                ProjectRecord.viewport_appearance,
                func.coalesce(anchors.c.anchor_count, 0).label("anchor_count"),
                func.coalesce(segments.c.segment_count, 0).label("segment_count"),
            )
            .outerjoin(anchors, anchors.c.project_id == ProjectRecord.id)
            .outerjoin(segments, segments.c.project_id == ProjectRecord.id)
        )

    async def delete(self, project_id: str, *, expected_revision: int | None = None) -> None:
        await self.initialize()
        async with self.session_factory.begin() as session:
            statement = delete(ProjectRecord).where(ProjectRecord.id == project_id)
            if expected_revision is not None:
                statement = statement.where(ProjectRecord.revision == expected_revision)
            result = await session.execute(statement)
            if result.rowcount == 1:
                return
            if expected_revision is not None:
                current = await session.scalar(
                    select(ProjectRecord.revision).where(ProjectRecord.id == project_id)
                )
                if current is not None:
                    raise RevisionConflictError(
                        f"expected revision {expected_revision}, current revision is {current}"
                    )
            raise ProjectNotFoundError(project_id)

    async def commit(
        self, draft: Project, expected_revision: int, *, clear_clouds: bool = False
    ) -> Project:
        await self.initialize()
        async with self.session_factory.begin() as session:
            next_revision = expected_revision + 1
            changed = await session.execute(
                update(ProjectRecord)
                .where(
                    ProjectRecord.id == draft.id,
                    ProjectRecord.revision == expected_revision,
                )
                .values(name=draft.name, revision=next_revision)
            )
            if changed.rowcount != 1:
                current = await session.scalar(
                    select(ProjectRecord.revision).where(ProjectRecord.id == draft.id)
                )
                if current is None:
                    raise ProjectNotFoundError(draft.id)
                raise RevisionConflictError(
                    f"expected revision {expected_revision}, current revision is {current}"
                )
            committed = draft.model_copy(deep=True)
            committed.revision = next_revision
            previous = await self._load(session, draft.id)
            if clear_clouds:
                await SceneObjectRepository.clear_project(session, draft.id)
            committed.bbox = None if clear_clouds else previous.bbox
            committed.viewport_appearance = previous.viewport_appearance
            await self._sync_project_changes(session, previous, committed)
        return committed.model_copy(deep=True)

    async def _load(
        self, session: AsyncSession, project_id: str, *, include_chat: bool = True
    ) -> Project:
        record = await session.get(ProjectRecord, project_id)
        if record is None:
            raise ProjectNotFoundError(project_id)

        overlay = await session.get(ProjectTimelineRecord, project_id)
        timeline = StoredProjectTimeline.from_storage(overlay.data) if overlay else None
        visibility_target_kinds = (
            await SceneObjectRepository.visibility_target_kinds(
                session, project_id, {track.target.key for track in timeline.visibility_tracks}
            )
            if timeline and timeline.visibility_tracks
            else {}
        )
        effect_target_kinds = (
            await SceneObjectRepository.effect_target_kinds(
                session,
                project_id,
                {
                    track.target.key
                    for field in OBJECT_EFFECT_FIELDS
                    for track in getattr(timeline, field)
                },
            )
            if timeline
            else {}
        )
        anchors = await AnchorRepository(session).list(project_id)
        scene_points = await ScenePointRepository(session).list(project_id)
        segments = await TrajectoryRepository(session).get(project_id)
        motion_profile = await SpeedTimelineRepository(session).get(project_id)
        aim = await AimTimelineRepository(session).get(project_id)
        orientation = await OrientationTimelineRepository(session).get(project_id)
        depth_of_field = await DepthOfFieldTimelineRepository(session).get(project_id)
        lidar = await LidarTimelineRepository(session).get(project_id)
        chat_history = await ChatMessageRepository(session).list(project_id) if include_chat else []

        return Project(
            timeline=timeline,
            trajectory_objects=record.trajectory_objects or [],
            visibility_target_kinds=visibility_target_kinds,
            effect_target_kinds=effect_target_kinds,
            id=record.id,
            name=record.name,
            cover_version=record.cover_version,
            bbox=record.bbox,
            viewport_appearance=ViewportAppearance.from_storage(record.viewport_appearance),
            revision=record.revision,
            anchors=anchors,
            scene_points=scene_points,
            segments=segments,
            motion_profile=motion_profile,
            camera_track=CameraTrack(
                default_aim=aim.default_aim,
                keyframes=aim.keyframes,
                world_up=aim.world_up,
                default_orientation=orientation.default_orientation,
                orientation_keyframes=orientation.keyframes,
                depth_of_field_keyframes=depth_of_field.keyframes,
                lidar_keyframe=lidar.lidar_keyframe,
            ),
            chat_history=chat_history,
        )

    @staticmethod
    async def _insert_resources(session: AsyncSession, project: Project) -> None:
        await CameraTrackRepository(session).create(project.id, project.camera_track)

        await AnchorRepository(session).replace(project.id, project.anchors)
        await ScenePointRepository(session).replace(project.id, project.scene_points)
        await TrajectoryRepository(session).replace(project.id, project.segments)
        await SpeedTimelineRepository(session).replace(project.id, project.motion_profile)
        await AimTimelineRepository(session).replace(
            project.id,
            AimTimeline(
                default_aim=project.camera_track.default_aim,
                keyframes=project.camera_track.keyframes,
                world_up=project.camera_track.world_up,
            ),
        )
        await OrientationTimelineRepository(session).replace(
            project.id,
            OrientationTimeline(
                default_orientation=project.camera_track.default_orientation,
                keyframes=project.camera_track.orientation_keyframes,
            ),
        )
        await DepthOfFieldTimelineRepository(session).replace(
            project.id,
            DepthOfFieldTimeline(keyframes=project.camera_track.depth_of_field_keyframes),
        )
        await LidarTimelineRepository(session).replace(
            project.id, LidarTimeline(lidar_keyframe=project.camera_track.lidar_keyframe)
        )
        await ChatMessageRepository(session).replace(project.id, project.chat_history)

    @staticmethod
    async def _sync_project_changes(session: AsyncSession, before: Project, after: Project) -> None:
        """Compatibility for aggregate clients; services write named resources."""
        project_id = after.id
        # New targets must exist before segment anchors and camera references are written.
        if before.anchors != after.anchors:
            await AnchorRepository(session).replace(
                project_id,
                {
                    **before.anchors,
                    **after.anchors,
                },
            )
        if before.scene_points != after.scene_points:
            await ScenePointRepository(session).replace(
                project_id,
                {
                    **before.scene_points,
                    **after.scene_points,
                },
            )
        await session.flush()

        if before.camera_track.default_aim != after.camera_track.default_aim or (
            before.camera_track.world_up != after.camera_track.world_up
        ):
            await CameraTrackRepository(session).set_aim(
                project_id, after.camera_track.default_aim, after.camera_track.world_up
            )
        if before.camera_track.default_orientation != after.camera_track.default_orientation:
            await CameraTrackRepository(session).set_orientation(
                project_id, after.camera_track.default_orientation
            )
        if before.segments != after.segments:
            await TrajectoryRepository(session).replace(project_id, after.segments)
        if before.motion_profile != after.motion_profile:
            await SpeedTimelineRepository(session).replace(project_id, after.motion_profile)
        if before.camera_track.keyframes != after.camera_track.keyframes:
            await AimTimelineRepository(session).replace(
                project_id,
                AimTimeline(
                    default_aim=after.camera_track.default_aim,
                    world_up=after.camera_track.world_up,
                    keyframes=after.camera_track.keyframes,
                ),
            )
        if before.camera_track.orientation_keyframes != after.camera_track.orientation_keyframes:
            await OrientationTimelineRepository(session).replace(
                project_id,
                OrientationTimeline(
                    default_orientation=after.camera_track.default_orientation,
                    keyframes=after.camera_track.orientation_keyframes,
                ),
            )
        if (
            before.camera_track.depth_of_field_keyframes
            != after.camera_track.depth_of_field_keyframes
        ):
            await DepthOfFieldTimelineRepository(session).replace(
                project_id,
                DepthOfFieldTimeline(keyframes=after.camera_track.depth_of_field_keyframes),
            )
        await session.flush()
        if before.anchors != after.anchors:
            await AnchorRepository(session).replace(project_id, after.anchors)
        if before.scene_points != after.scene_points:
            await ScenePointRepository(session).replace(project_id, after.scene_points)
        if before.camera_track.lidar_keyframe != after.camera_track.lidar_keyframe:
            await LidarTimelineRepository(session).replace(
                project_id, LidarTimeline(lidar_keyframe=after.camera_track.lidar_keyframe)
            )
        if before.chat_history != after.chat_history:
            await ChatMessageRepository(session).replace(project_id, after.chat_history)
