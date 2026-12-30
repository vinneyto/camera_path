from __future__ import annotations

from fastapi import APIRouter, Response, status

from camera_path.models.trajectory import (
    MotionProfile,
    MotionProfileUpdate,
    SpeedKeyframe,
    SpeedKeyframeCreate,
    SpeedKeyframeUpdate,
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
    "/projects/{project_id}/motion",
    response_model=MotionProfile,
    tags=["Timelines"],
    summary="Get the speed timeline",
    description="Return default speed and speed keyframes.",
    operation_id="getSpeedTimeline",
)
async def get_speed_timeline(
    project_id: str, service: ProjectServiceDep, response: Response
) -> MotionProfile:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return project.motion_profile


@router.delete(
    "/projects/{project_id}/motion",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete the speed timeline",
    description="Remove speed keyframes and restore default speed, preserving other timelines.",
    operation_id="deleteSpeedTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_speed_timeline(
    project_id: str, service: TimelineServiceDep, _guard: MutationGuard
) -> Response:
    try:
        return _deleted(await service.delete_speed_timeline(project_id))
    except KeyError as error:
        raise _not_found(error) from error


@router.patch(
    "/projects/{project_id}/motion",
    response_model=MotionProfile,
    tags=["Timelines"],
    summary="Update the speed timeline",
    description="Update default speed and return the changed timeline.",
    operation_id="updateMotionProfile",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_motion_profile(
    project_id: str,
    data: MotionProfileUpdate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> MotionProfile:
    project = await service.update_motion_profile(project_id, data)
    _with_revision(response, project)
    return project.motion_profile


@router.post(
    "/projects/{project_id}/motion/keyframes",
    response_model=SpeedKeyframe,
    status_code=status.HTTP_201_CREATED,
    tags=["Timelines"],
    summary="Create a speed keyframe",
    description="Create and return a speed keyframe.",
    operation_id="createSpeedKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_speed_keyframe(
    project_id: str,
    data: SpeedKeyframeCreate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> SpeedKeyframe:
    project = await service.add_speed_keyframe(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.motion_profile.keyframes.values()))


@router.patch(
    "/projects/{project_id}/motion/keyframes/{keyframe_id}",
    response_model=SpeedKeyframe,
    tags=["Timelines"],
    summary="Update a speed keyframe",
    description="Update and return a speed keyframe.",
    operation_id="updateSpeedKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_speed_keyframe(
    project_id: str,
    keyframe_id: str,
    data: SpeedKeyframeUpdate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> SpeedKeyframe:
    try:
        project = await service.update_speed_keyframe(project_id, keyframe_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.motion_profile.keyframes[keyframe_id]


@router.delete(
    "/projects/{project_id}/motion/keyframes/{keyframe_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete a speed keyframe",
    description="Delete a speed keyframe.",
    operation_id="deleteSpeedKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_speed_keyframe(
    project_id: str,
    keyframe_id: str,
    service: TimelineServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        return _deleted(await service.delete_speed_keyframe(project_id, keyframe_id))
    except KeyError as error:
        raise _not_found(error) from error
