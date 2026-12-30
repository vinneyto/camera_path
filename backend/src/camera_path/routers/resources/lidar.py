from __future__ import annotations

from fastapi import APIRouter, Response, status

from camera_path.models.camera import LidarSettings, LidarTimeline
from camera_path.routers.auth import (
    AuthenticatedRoute,
    client_authenticated,
)
from camera_path.routers.contract import (
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    MutationGuard,
    TimelineServiceDep,
)
from camera_path.routers.resources.common import _deleted, _with_revision

router = APIRouter(route_class=AuthenticatedRoute)


@router.get(
    "/projects/{project_id}/camera/lidar",
    response_model=LidarTimeline,
    tags=["Timelines"],
    summary="Get the LiDAR timeline",
    description="Return the optional presence keyframe and static angular configuration.",
    operation_id="getLidarTimeline",
)
async def get_lidar_timeline(
    project_id: str, service: TimelineServiceDep, response: Response
) -> LidarTimeline:
    timeline, revision = await service.get_lidar(project_id)
    set_revision_etag(response, revision)
    return timeline


@router.patch(
    "/projects/{project_id}/camera/lidar",
    response_model=LidarTimeline,
    tags=["Timelines"],
    summary="Enable or configure the LiDAR timeline",
    description=(
        "Upsert one presence keyframe at position zero. "
        "Parameters are static for the whole trajectory."
    ),
    operation_id="setLidarTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def set_lidar_timeline(
    project_id: str,
    data: LidarSettings,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> LidarTimeline:
    project = await service.set_lidar(project_id, data)
    _with_revision(response, project)
    return LidarTimeline(lidar_keyframe=project.camera_track.lidar_keyframe)


@router.delete(
    "/projects/{project_id}/camera/lidar",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Remove the LiDAR timeline",
    description="Remove the presence keyframe and disable the sensor for the whole trajectory.",
    operation_id="deleteLidarTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_lidar_timeline(
    project_id: str,
    service: TimelineServiceDep,
    _guard: MutationGuard,
) -> Response:
    return _deleted(await service.set_lidar(project_id, None))
