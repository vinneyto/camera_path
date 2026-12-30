from __future__ import annotations

from fastapi import APIRouter, Response, status

from camera_path.models.trajectory import (
    CompiledTrajectory,
    SpiralSegment,
    SpiralSegmentCreate,
    SplineSegment,
    SplineSegmentCreate,
    Trajectory,
)
from camera_path.routers.auth import (
    AuthenticatedRoute,
    client_authenticated,
)
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    MutationGuard,
    ProjectServiceDep,
    TrajectoryServiceDep,
)
from camera_path.routers.resources.common import _deleted, _not_found, _with_revision

router = APIRouter(route_class=AuthenticatedRoute)


@router.get(
    "/projects/{project_id}/trajectory",
    response_model=Trajectory,
    tags=["Trajectory"],
    summary="Get the editable trajectory",
    description="Return authored trajectory segments; compiled geometry is a separate resource.",
    operation_id="getTrajectory",
)
async def get_trajectory(
    project_id: str, service: ProjectServiceDep, response: Response
) -> Trajectory:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return Trajectory(segments=project.segments)


@router.delete(
    "/projects/{project_id}/trajectory",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Trajectory"],
    summary="Clear the trajectory",
    description="Clear trajectory and timeline resources.",
    operation_id="clearTrajectory",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def clear_trajectory(
    project_id: str, service: TrajectoryServiceDep, _guard: MutationGuard
) -> Response:
    return _deleted(await service.clear_trajectory(project_id))


@router.post(
    "/projects/{project_id}/segments/spline",
    response_model=SplineSegment,
    status_code=status.HTTP_201_CREATED,
    tags=["Trajectory"],
    summary="Create a spline segment",
    description="Append a spline segment and return it.",
    operation_id="createSplineSegment",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_spline(
    project_id: str,
    data: SplineSegmentCreate,
    service: TrajectoryServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> SplineSegment:
    project = await service.add_spline(project_id, data)
    _with_revision(response, project)
    return project.segments[-1]


@router.post(
    "/projects/{project_id}/segments/spiral",
    response_model=SpiralSegment,
    status_code=status.HTTP_201_CREATED,
    tags=["Trajectory"],
    summary="Create a spiral segment",
    description="Append a spiral segment and return it.",
    operation_id="createSpiralSegment",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_spiral(
    project_id: str,
    data: SpiralSegmentCreate,
    service: TrajectoryServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> SpiralSegment:
    project = await service.add_spiral(project_id, data)
    _with_revision(response, project)
    return project.segments[-1]


@router.delete(
    "/projects/{project_id}/segments/{segment_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Trajectory"],
    summary="Delete a trajectory segment",
    description="Delete one authored segment.",
    operation_id="deleteTrajectorySegment",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_segment(
    project_id: str,
    segment_id: str,
    service: TrajectoryServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        return _deleted(await service.delete_segment(project_id, segment_id))
    except KeyError as error:
        raise _not_found(error) from error


@router.get(
    "/projects/{project_id}/trajectory/compiled",
    response_model=CompiledTrajectory,
    tags=["Trajectory"],
    summary="Compile a trajectory",
    description="Return derived playback geometry without persisting it.",
    operation_id="getCompiledTrajectory",
    responses=ERROR_RESPONSES,
)
async def get_compiled_trajectory(
    project_id: str, service: TrajectoryServiceDep, response: Response
) -> CompiledTrajectory:
    compiled = await service.compile(project_id)
    set_revision_etag(response, compiled.revision)
    return compiled
