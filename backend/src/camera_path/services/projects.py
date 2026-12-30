from sqlalchemy import delete, select

from camera_path.models import (
    AimTimeline,
    DepthOfFieldTimeline,
    LidarTimeline,
    OrientationTimeline,
    Project,
    ProjectCreate,
    ProjectMetadata,
    ProjectUpdate,
    StoredProjectTimeline,
    new_id,
)
from camera_path.persistence.comment_scene_diff import SceneProposalRecord
from camera_path.persistence.records import CommentPinRecord, ProjectRecord, ProjectTimelineRecord
from camera_path.repositories import ProjectRepository
from camera_path.repositories.aim_timeline import AimTimelineRepository
from camera_path.repositories.anchor import AnchorRepository
from camera_path.repositories.area_measurement import AreaMeasurementRepository
from camera_path.repositories.camera_track import CameraTrackRepository
from camera_path.repositories.chat_message import ChatMessageRepository
from camera_path.repositories.depth_of_field_timeline import DepthOfFieldTimelineRepository
from camera_path.repositories.distance_measurement import DistanceMeasurementRepository
from camera_path.repositories.lidar_timeline import LidarTimelineRepository
from camera_path.repositories.orientation_timeline import OrientationTimelineRepository
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.repositories.scene_point import ScenePointRepository
from camera_path.repositories.scene_text_label import SceneTextLabelRepository
from camera_path.repositories.speed_timeline import SpeedTimelineRepository
from camera_path.repositories.trajectory import TrajectoryRepository
from camera_path.services.base import ServiceBase
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.undo_manager import clear_project_history


class ProjectService(ServiceBase):
    def __init__(self, repository: ProjectRepository, events: CommentEventHub | None = None):
        super().__init__(repository)
        self.events = events or CommentEventHub()

    async def create_project(self, data: ProjectCreate) -> Project:
        timeline = (
            StoredProjectTimeline(
                duration_seconds=data.timeline_duration_seconds, camera_progress=None
            )
            if data.timeline_duration_seconds is not None
            else None
        )
        project = Project(id=new_id(), name=data.name, timeline=timeline)
        await self.repository.initialize()
        async with self.repository.session_factory.begin() as session:
            session.add(ProjectRecord(id=project.id, name=project.name, revision=0))
            await session.flush()
            if timeline is not None:
                session.add(
                    ProjectTimelineRecord(project_id=project.id, data=timeline.to_storage())
                )
            await CameraTrackRepository(session).create(project.id, project.camera_track)
            await SpeedTimelineRepository(session).replace(project.id, project.motion_profile)
        return project

    async def list_projects(self) -> list[Project]:
        return await self.repository.list()

    async def list_project_metadata(self) -> list[ProjectMetadata]:
        return await self.repository.list_metadata()

    async def get_project_metadata(self, project_id: str) -> ProjectMetadata:
        return await self.repository.get_metadata(project_id)

    async def get_project(self, project_id: str) -> Project:
        return await self.repository.get(project_id)

    async def update_project(
        self, project_id: str, data: ProjectUpdate, *, expected_revision: int | None = None
    ) -> Project:
        draft = await self.repository.get(project_id)
        expected = draft.revision if expected_revision is None else expected_revision
        if "name" in data:
            draft.name = data["name"]
        async with self._transaction(draft, expected) as session:
            record = await session.get(ProjectRecord, project_id)
            record.name = draft.name
            if "viewport_appearance" in data:
                draft.viewport_appearance = draft.viewport_appearance.with_changes(
                    data["viewport_appearance"]
                )
                record.viewport_appearance = draft.viewport_appearance.to_storage()
        return draft

    async def delete_project(
        self, project_id: str, *, expected_revision: int | None = None
    ) -> None:
        await self.repository.delete(project_id, expected_revision=expected_revision)

    async def reset_project(
        self, project_id: str, *, expected_revision: int | None = None
    ) -> Project:
        current = await self.repository.get(project_id)
        expected = current.revision if expected_revision is None else expected_revision
        draft = Project(
            id=current.id,
            name=current.name,
            revision=current.revision,
            cover_version=current.cover_version,
            viewport_appearance=current.viewport_appearance,
        )
        async with self._transaction(draft, expected) as session:
            # A reset is not replayable; no editor may cross it in either direction.
            await clear_project_history(session, project_id)
            visible_ids = (
                await session.scalars(
                    select(CommentPinRecord.id)
                    .where(
                        CommentPinRecord.project_id == project_id,
                        CommentPinRecord.suspended_by_anchor_id.is_(None),
                    )
                    .order_by(CommentPinRecord.id)
                )
            ).all()
            await SceneObjectRepository.clear_project(session, project_id)
            await DistanceMeasurementRepository.clear_project(session, project_id)
            await AreaMeasurementRepository.clear_project(session, project_id)
            await SceneTextLabelRepository.clear_project(session, project_id)
            await session.execute(
                delete(CommentPinRecord).where(CommentPinRecord.project_id == project_id)
            )
            await session.execute(
                delete(SceneProposalRecord).where(SceneProposalRecord.project_id == project_id)
            )
            await CameraTrackRepository(session).set_aim(
                project_id, draft.camera_track.default_aim, draft.camera_track.world_up
            )
            await CameraTrackRepository(session).set_orientation(
                project_id, draft.camera_track.default_orientation
            )
            await AimTimelineRepository(session).replace(project_id, AimTimeline())
            await OrientationTimelineRepository(session).replace(project_id, OrientationTimeline())
            await DepthOfFieldTimelineRepository(session).replace(
                project_id, DepthOfFieldTimeline()
            )
            await LidarTimelineRepository(session).replace(project_id, LidarTimeline())
            await TrajectoryRepository(session).replace(project_id, [])
            record = await session.get(ProjectRecord, project_id)
            record.trajectory_objects = None
            await session.execute(
                delete(ProjectTimelineRecord).where(ProjectTimelineRecord.project_id == project_id)
            )
            await session.flush()
            await AnchorRepository(session).replace(project_id, {})
            await ScenePointRepository(session).replace(project_id, {})
            await SpeedTimelineRepository(session).replace(project_id, draft.motion_profile)
            await ChatMessageRepository(session).clear(project_id)
        if visible_ids:
            self.events.publish_committed(
                *(CommentEvent.comment("deleted", project_id, pin_id) for pin_id in visible_ids)
            )
        return draft
