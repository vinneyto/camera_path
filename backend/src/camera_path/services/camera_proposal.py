"""Read-only resolution and in-transaction persistence for camera proposal commands."""

import json
from datetime import datetime
from hashlib import sha256
from math import isfinite
from typing import Literal
from uuid import UUID

from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import (
    CompiledProjectTimeline,
    CompiledTrajectory,
    LidarTimeline,
    Project,
    SplineSegment,
)
from camera_path.persistence.enums import JobStatus
from camera_path.persistence.records import (
    AnchorRecord,
    JobRecord,
    ProjectTimelineRecord,
    TrajectorySegmentRecord,
)
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.trajectory import TrajectoryRepository
from camera_path.services.camera_timeline_proposal import (
    fold_trajectory,
    persist_timeline_changes,
    referenced_points,
)
from camera_path.services.job_pass_models import JobDefinition, ReplaceAnchorPass
from camera_path.services.library_metadata import LibraryError
from camera_path.services.pass_jobs import PassJobService
from camera_path.services.scene_diff_operations import (
    TIMELINE_COMMANDS,
    SceneDiffObject,
    SceneDiffOperation,
    SceneDiffSetPipelineDraft,
    SceneDiffSetTrajectory,
)
from camera_path.services.scene_diff_projection import MAX_PROJECTION_BYTES
from camera_path.services.trajectory import TrajectoryService
from camera_path.trajectory.compiler import GeometryError
from camera_path.trajectory.project_timeline import compile_timeline


def encoded(value) -> bytes:
    return json.dumps(
        value, ensure_ascii=True, separators=(",", ":"), sort_keys=True, allow_nan=False
    ).encode()


class ProjectedCompiledTrajectory(CompiledTrajectory):
    # LiDAR is not a compiler input. Carry its exact static setting with the
    # compiled side so the lanes and renderer switch together. Omit for legacy
    # route-only proposals (which leave the canonical LiDAR query in charge).
    lidar_timeline: LidarTimeline | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class ProjectedTrajectory(SceneDiffObject):
    before: ProjectedCompiledTrajectory
    after: ProjectedCompiledTrajectory


class ProjectedPipelineDraft(SceneDiffObject):
    job_id: UUID
    name: str | None
    definition: JobDefinition


class ProjectedPipeline(SceneDiffObject):
    before: ProjectedPipelineDraft | None
    after: ProjectedPipelineDraft


class CameraProposalProjection(SceneDiffObject):
    scene_revision: int
    trajectory: ProjectedTrajectory | None
    pipeline: ProjectedPipeline | None


class StoredCameraProposal(SceneDiffObject):
    version: Literal[1] = 1
    basis: str
    trajectory: ProjectedTrajectory | None
    pipeline: ProjectedPipeline | None

    def present(
        self, revision: int, timeline: CompiledProjectTimeline | None
    ) -> CameraProposalProjection:
        route = self.trajectory
        fields = {"revision": revision, **({"timeline": timeline} if timeline else {})}
        return CameraProposalProjection(
            scene_revision=revision,
            trajectory=ProjectedTrajectory(
                before=route.before.model_copy(update=fields),
                after=route.after.model_copy(update=fields),
            )
            if route
            else None,
            pipeline=self.pipeline,
        )


def camera_commands(operations: list[SceneDiffOperation]):
    return (
        next((op for op in operations if isinstance(op, SceneDiffSetTrajectory)), None),
        next((op for op in operations if isinstance(op, SceneDiffSetPipelineDraft)), None),
    )


def anchor_ids(segments):
    return {
        id_
        for item in segments
        for id_ in (
            item.anchor_ids
            if isinstance(item, SplineSegment)
            else (
                item.start_anchor_id,
                item.center_anchor_id,
                item.end_anchor_id,
            )
        )
    }


class CameraProposalResolver:
    def __init__(self, trajectory: TrajectoryService, jobs: PassJobService):
        self.trajectory = trajectory
        self.jobs = jobs

    async def present(
        self, session: AsyncSession, project_id: str, stored: StoredCameraProposal, revision: int
    ) -> CameraProposalProjection:
        timeline = None
        if stored.trajectory is not None and await session.get(ProjectTimelineRecord, project_id):
            project = await self.trajectory.repository._load(
                session, project_id, include_chat=False
            )
            timeline = compile_timeline(project)
        return stored.present(revision, timeline)

    async def resolve(
        self,
        session: AsyncSession,
        project_id: str,
        operations: list[SceneDiffOperation],
        stored: StoredCameraProposal | None = None,
    ) -> StoredCameraProposal:
        result, _ = await self._resolve(session, project_id, operations, stored)
        return result

    async def _resolve(
        self,
        session: AsyncSession,
        project_id: str,
        operations: list[SceneDiffOperation],
        stored: StoredCameraProposal | None = None,
    ) -> tuple[StoredCameraProposal, tuple[Project, Project] | None]:
        route, pipeline = camera_commands(operations)
        edits_tracks = any(isinstance(op, TIMELINE_COMMANDS) for op in operations)
        dependencies = []
        trajectory_states = None
        authored_states = None
        pipeline_states = None
        if route or edits_tracks:
            project = await self.trajectory.repository._load(
                session, project_id, include_chat=False
            )
            if route:
                foreign_segment = await session.scalar(
                    select(TrajectorySegmentRecord.id)
                    .where(
                        TrajectorySegmentRecord.id.in_([item.id for item in route.segments]),
                        TrajectorySegmentRecord.project_id != project_id,
                    )
                    .limit(1)
                )
                if foreign_segment:
                    raise ReferenceConflictError(
                        "The trajectory references unavailable segment IDs"
                    )
            before = project.model_copy(update={"revision": 0})
            after = (
                fold_trajectory(before, operations)
                if edits_tracks
                else before.model_copy(update={"segments": route.segments})
            )
            authored_states = (before, after) if edits_tracks else None
            needed = anchor_ids([*before.segments, *after.segments])
            if not needed.issubset(project.anchors):
                raise ReferenceConflictError(
                    "The trajectory references unavailable anchors or segment IDs"
                )
            points = referenced_points(before) | referenced_points(after)
            # Keep unrelated comments, assets and unused anchors out of the fence.
            # Retain the exact dependency shape of existing route-only proposals.
            dependencies.append(
                [
                    self.trajectory.compile_tolerance,
                    [item.model_dump(mode="json") for item in project.segments],
                    before.camera_track.model_dump(
                        mode="json", exclude=set() if edits_tracks else {"lidar_keyframe"}
                    ),
                    project.motion_profile.model_dump(mode="json"),
                    {
                        id_: project.anchors[id_].model_dump(mode="json", exclude={"label"})
                        for id_ in needed
                    },
                    {
                        id_: project.scene_points[id_].position
                        for id_ in points
                        if id_ in project.scene_points
                    },
                ]
            )
            if stored is None:
                try:
                    compiled = self.trajectory.compile_draft(after)
                    if not (
                        compiled.position_segments
                        and isfinite(compiled.total_length)
                        and isfinite(compiled.duration_seconds)
                        and compiled.total_length > 0
                        and compiled.duration_seconds > 0
                    ):
                        raise GeometryError(
                            "The proposed route must have a playable length and duration"
                        )
                    trajectory_states = ProjectedTrajectory(
                        before=project_compiled(
                            self.trajectory.compile_draft(before), before, edits_tracks
                        ),
                        after=project_compiled(compiled, after, edits_tracks),
                    )
                except (ValueError, KeyError, OverflowError) as error:
                    raise ReferenceConflictError(
                        f"Cannot compile the trajectory: {error}"
                    ) from error
        if pipeline:
            baseline, created_at = await self.pipeline_baseline(session, project_id, pipeline)
            dependencies.append(
                [
                    baseline.model_dump(mode="json", by_alias=True) if baseline else None,
                    created_at.isoformat() if created_at else None,
                ]
            )
            try:
                await self.jobs._validate_definition(
                    session, pipeline.definition, ["definition", "passes"]
                )
            except LibraryError as error:
                raise ReferenceConflictError(
                    "The pass definition contains invalid or unavailable inputs"
                ) from error
            for item in pipeline.definition.passes:
                if not isinstance(item, ReplaceAnchorPass):
                    continue
                if str(item.input.project_id) != project_id or not await session.scalar(
                    select(AnchorRecord.id).where(
                        AnchorRecord.project_id == project_id,
                        AnchorRecord.id == str(item.input.anchor_id),
                    )
                ):
                    raise ReferenceConflictError(
                        "A placement pass must reference a saved anchor in this project"
                    )
            pipeline_states = ProjectedPipeline(
                before=baseline,
                after=ProjectedPipelineDraft(
                    job_id=pipeline.job_id,
                    name=baseline.name if baseline else None,
                    definition=pipeline.definition,
                ),
            )
        try:
            basis = sha256(encoded(dependencies)).hexdigest()
            if stored is not None:
                if basis != stored.basis:
                    raise ReferenceConflictError("The saved trajectory or pipeline draft changed")
                return stored, authored_states
            result = StoredCameraProposal(
                basis=basis, trajectory=trajectory_states, pipeline=pipeline_states
            )
            if len(encoded(result.model_dump(mode="json", by_alias=True))) > MAX_PROJECTION_BYTES:
                raise ReferenceConflictError("The resolved camera proposal is too large")
            return result, authored_states
        except ValueError as error:
            raise ReferenceConflictError(
                "The camera proposal contains non-finite settings"
            ) from error

    @staticmethod
    async def pipeline_baseline(
        session: AsyncSession,
        project_id: str,
        command: SceneDiffSetPipelineDraft,
    ) -> tuple[ProjectedPipelineDraft | None, datetime | None]:
        if str(command.definition.project_id) != project_id:
            raise ReferenceConflictError("The pass definition must belong to this project")
        row = await session.get(JobRecord, str(command.job_id))
        if command.mode == "create" and row is None:
            return None, None
        if (
            command.mode != "replace"
            or row is None
            or row.status != JobStatus.DRAFT
            or not row.definition
            or row.definition.get("project_id") != project_id
        ):
            raise ReferenceConflictError(
                "The project pipeline draft or requested ID is not available"
            )
        return ProjectedPipelineDraft(
            job_id=command.job_id,
            name=row.name,
            definition=JobDefinition.model_validate(row.definition),
        ), row.created_at

    async def apply(
        self,
        session: AsyncSession,
        project_id: str,
        operations: list[SceneDiffOperation],
        stored: StoredCameraProposal,
    ) -> None:
        # Recompile against exactly the inputs under the project writer lock; do not
        # trust a persisted projection if the compiler/settings changed on rollout.
        observed, authored_states = await self._resolve(session, project_id, operations)
        if encoded(observed.model_dump(mode="json", by_alias=True)) != encoded(
            stored.model_dump(mode="json", by_alias=True)
        ):
            raise ReferenceConflictError("The camera proposal no longer resolves as reviewed")
        route, pipeline = camera_commands(operations)
        if route:
            await TrajectoryRepository(session).replace(project_id, route.segments)
        if authored_states is not None:
            await persist_timeline_changes(session, *authored_states)
        if pipeline:
            if pipeline.mode == "create":
                self.jobs.add_draft(session, str(pipeline.job_id), pipeline.definition)
            else:
                job = await self.jobs._load(session, pipeline.job_id)
                await self.jobs.apply_definition(session, job, pipeline.definition)
            await session.flush()


def project_compiled(
    compiled: CompiledTrajectory, authored: Project, edits_tracks: bool
) -> ProjectedCompiledTrajectory:
    return ProjectedCompiledTrajectory(
        # Version 1 stores only the legacy comparison inputs. The independent
        # project clock is attached from the exact live read at presentation.
        **compiled.model_dump(exclude={"timeline"}),
        lidar_timeline=LidarTimeline(lidar_keyframe=authored.camera_track.lidar_keyframe)
        if edits_tracks
        else None,
    )
