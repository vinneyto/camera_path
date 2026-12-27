"""Read-only resolution and in-transaction persistence for camera proposal commands."""

import json
from datetime import datetime
from hashlib import sha256
from math import isfinite
from typing import Literal
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.models import (
    CompiledTrajectory,
    LookAtPointAim,
    ScenePointDepthOfFieldFocus,
    SplineSegment,
)
from camera_path.persistence.enums import JobStatus
from camera_path.persistence.records import AnchorRecord, JobRecord, TrajectorySegmentRecord
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.repositories.trajectory import TrajectoryRepository
from camera_path.services.job_pass_models import JobDefinition, ReplaceAnchorPass
from camera_path.services.library_metadata import LibraryError
from camera_path.services.pass_jobs import PassJobService
from camera_path.services.scene_diff_operations import (
    SceneDiffObject,
    SceneDiffOperation,
    SceneDiffSetPipelineDraft,
    SceneDiffSetTrajectory,
)
from camera_path.services.scene_diff_projection import MAX_PROJECTION_BYTES
from camera_path.services.trajectory import TrajectoryService
from camera_path.trajectory.compiler import GeometryError


def encoded(value) -> bytes:
    return json.dumps(
        value, ensure_ascii=True, separators=(",", ":"), sort_keys=True, allow_nan=False
    ).encode()


class ProjectedTrajectory(SceneDiffObject):
    before: CompiledTrajectory
    after: CompiledTrajectory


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

    def present(self, revision: int) -> CameraProposalProjection:
        route = self.trajectory
        return CameraProposalProjection(
            scene_revision=revision,
            trajectory=ProjectedTrajectory(
                before=route.before.model_copy(update={"revision": revision}),
                after=route.after.model_copy(update={"revision": revision}),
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

    async def resolve(
        self,
        session: AsyncSession,
        project_id: str,
        operations: list[SceneDiffOperation],
        stored: StoredCameraProposal | None = None,
    ) -> StoredCameraProposal:
        route, pipeline = camera_commands(operations)
        dependencies = []
        trajectory_states = None
        pipeline_states = None
        if route:
            project = await self.trajectory.repository._load(
                session, project_id, include_chat=False
            )
            foreign_segment = await session.scalar(
                select(TrajectorySegmentRecord.id)
                .where(
                    TrajectorySegmentRecord.id.in_([item.id for item in route.segments]),
                    TrajectorySegmentRecord.project_id != project_id,
                )
                .limit(1)
            )
            needed = anchor_ids([*project.segments, *route.segments])
            if foreign_segment or not needed.issubset(project.anchors):
                raise ReferenceConflictError(
                    "The trajectory references unavailable anchors or segment IDs"
                )
            camera = project.camera_track
            points = {
                aim.scene_point_id
                for aim in [camera.default_aim, *(key.aim for key in camera.keyframes.values())]
                if isinstance(aim, LookAtPointAim)
            } | {
                key.focus.scene_point_id
                for key in camera.depth_of_field_keyframes.values()
                if isinstance(key.focus, ScenePointDepthOfFieldFocus)
            }
            # Keep unrelated comments, assets and unused anchors out of the fence.
            # Saved timeline state is retained; all inputs to the compiler are pinned.
            dependencies.append(
                [
                    self.trajectory.compile_tolerance,
                    [item.model_dump(mode="json") for item in project.segments],
                    camera.model_dump(mode="json", exclude={"lidar_keyframe"}),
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
                before = project.model_copy(update={"revision": 0})
                after = before.model_copy(update={"segments": route.segments})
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
                        before=self.trajectory.compile_draft(before),
                        after=compiled,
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
                return stored
            result = StoredCameraProposal(
                basis=basis, trajectory=trajectory_states, pipeline=pipeline_states
            )
            if len(encoded(result.model_dump(mode="json", by_alias=True))) > MAX_PROJECTION_BYTES:
                raise ReferenceConflictError("The resolved camera proposal is too large")
            return result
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
        observed = await self.resolve(session, project_id, operations)
        if encoded(observed.model_dump(mode="json", by_alias=True)) != encoded(
            stored.model_dump(mode="json", by_alias=True)
        ):
            raise ReferenceConflictError("The camera proposal no longer resolves as reviewed")
        route, pipeline = camera_commands(operations)
        if route:
            await TrajectoryRepository(session).replace(project_id, route.segments)
        if pipeline:
            if pipeline.mode == "create":
                self.jobs.add_draft(session, str(pipeline.job_id), pipeline.definition)
            else:
                job = await self.jobs._load(session, pipeline.job_id)
                await self.jobs.apply_definition(session, job, pipeline.definition)
            await session.flush()
