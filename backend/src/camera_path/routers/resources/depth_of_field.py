from __future__ import annotations

from fastapi import APIRouter, Response, status

from camera_path.models.camera import (
    DepthOfFieldKeyframe,
    DepthOfFieldKeyframeCreate,
    DepthOfFieldKeyframeUpdate,
    DepthOfFieldTimeline,
)
from camera_path.routers.auth import (
    AuthenticatedRoute,
    client_authenticated,
)
from camera_path.routers.contract import (
    MUTATION_ERROR_RESPONSES,
)
from camera_path.routers.dependencies import (
    MutationGuard,
    ProjectServiceDep,
    TimelineServiceDep,
)
from camera_path.routers.resources.common import _deleted, _not_found, _with_revision

router = APIRouter(route_class=AuthenticatedRoute)


@router.get(
    "/projects/{project_id}/camera/depth-of-field",
    response_model=DepthOfFieldTimeline,
    tags=["Timelines"],
    summary="Get the depth-of-field timeline",
    description="Return depth-of-field keyframes.",
    operation_id="getDepthOfFieldTimeline",
)
async def get_depth_of_field_timeline(
    project_id: str, service: ProjectServiceDep, response: Response
) -> DepthOfFieldTimeline:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return DepthOfFieldTimeline(keyframes=project.camera_track.depth_of_field_keyframes)


@router.post(
    "/projects/{project_id}/camera/depth-of-field",
    response_model=DepthOfFieldTimeline,
    tags=["Timelines"],
    summary="Create the default depth-of-field timeline",
    description="Initialize an absent timeline with default focus settings at the path start. "
    "Preserve an existing timeline without adding or replacing keyframes.",
    operation_id="createDepthOfFieldTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_depth_of_field_timeline(
    project_id: str,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> DepthOfFieldTimeline:
    project = await service.create_depth_of_field_timeline(project_id)
    _with_revision(response, project)
    return DepthOfFieldTimeline(keyframes=project.camera_track.depth_of_field_keyframes)


@router.delete(
    "/projects/{project_id}/camera/depth-of-field",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete the depth-of-field timeline",
    description=(
        "Remove every depth-of-field keyframe while preserving the trajectory and other timelines."
    ),
    operation_id="deleteDepthOfFieldTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_depth_of_field_timeline(
    project_id: str,
    service: TimelineServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        return _deleted(await service.delete_depth_of_field_timeline(project_id))
    except KeyError as error:
        raise _not_found(error) from error


@router.post(
    "/projects/{project_id}/camera/depth-of-field/keyframes",
    response_model=DepthOfFieldKeyframe,
    status_code=status.HTTP_201_CREATED,
    tags=["Timelines"],
    summary="Create a depth-of-field keyframe",
    description="Create and return a depth-of-field keyframe.",
    operation_id="createDepthOfFieldKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_depth_of_field_keyframe(
    project_id: str,
    data: DepthOfFieldKeyframeCreate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> DepthOfFieldKeyframe:
    project = await service.add_depth_of_field_keyframe(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.camera_track.depth_of_field_keyframes.values()))


@router.patch(
    "/projects/{project_id}/camera/depth-of-field/keyframes/{keyframe_id}",
    response_model=DepthOfFieldKeyframe,
    tags=["Timelines"],
    summary="Update a depth-of-field keyframe",
    description="Update and return a depth-of-field keyframe.",
    operation_id="updateDepthOfFieldKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_depth_of_field_keyframe(
    project_id: str,
    keyframe_id: str,
    data: DepthOfFieldKeyframeUpdate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> DepthOfFieldKeyframe:
    try:
        project = await service.update_depth_of_field_keyframe(project_id, keyframe_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.camera_track.depth_of_field_keyframes[keyframe_id]


@router.delete(
    "/projects/{project_id}/camera/depth-of-field/keyframes/{keyframe_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete a depth-of-field keyframe",
    description="Delete a depth-of-field keyframe.",
    operation_id="deleteDepthOfFieldKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_depth_of_field_keyframe(
    project_id: str,
    keyframe_id: str,
    service: TimelineServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        return _deleted(await service.delete_depth_of_field_keyframe(project_id, keyframe_id))
    except KeyError as error:
        raise _not_found(error) from error
