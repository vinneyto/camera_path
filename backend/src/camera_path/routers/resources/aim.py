from __future__ import annotations

from fastapi import APIRouter, Response, status

from camera_path.models.camera import (
    AimTimeline,
    CameraKeyframe,
    CameraKeyframeCreate,
    CameraKeyframeUpdate,
    CameraTrackUpdate,
)
from camera_path.models.project import Project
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


def _aim(project: Project) -> AimTimeline:
    return AimTimeline(
        default_aim=project.camera_track.default_aim,
        keyframes=project.camera_track.keyframes,
        world_up=project.camera_track.world_up,
    )


@router.delete(
    "/projects/{project_id}/camera",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete the aim timeline",
    description="Remove aim keyframes and restore camera aim defaults, preserving other timelines.",
    operation_id="deleteAimTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_aim_timeline(
    project_id: str, service: TimelineServiceDep, _guard: MutationGuard
) -> Response:
    try:
        return _deleted(await service.delete_aim_timeline(project_id))
    except KeyError as error:
        raise _not_found(error) from error


@router.get(
    "/projects/{project_id}/camera",
    response_model=AimTimeline,
    tags=["Timelines"],
    summary="Get the aim timeline",
    description="Return camera aim defaults and keyframes.",
    operation_id="getAimTimeline",
)
async def get_aim_timeline(
    project_id: str, service: ProjectServiceDep, response: Response
) -> AimTimeline:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return _aim(project)


@router.patch(
    "/projects/{project_id}/camera",
    response_model=AimTimeline,
    tags=["Timelines"],
    summary="Update the aim timeline",
    description="Update aim defaults and return the changed timeline.",
    operation_id="updateCameraTrack",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_aim_timeline(
    project_id: str,
    data: CameraTrackUpdate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> AimTimeline:
    project = await service.update_camera_track(project_id, data)
    _with_revision(response, project)
    return _aim(project)


# Remaining aim/orientation/depth-of-field mutations retain their existing paths but return
# the changed keyframe or timeline rather than an aggregate Project.
@router.post(
    "/projects/{project_id}/camera/keyframes",
    response_model=CameraKeyframe,
    status_code=status.HTTP_201_CREATED,
    tags=["Timelines"],
    summary="Create an aim keyframe",
    description="Create and return a camera aim keyframe.",
    operation_id="createCameraAimKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_aim_keyframe(
    project_id: str,
    data: CameraKeyframeCreate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> CameraKeyframe:
    project = await service.add_camera_keyframe(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.camera_track.keyframes.values()))


@router.patch(
    "/projects/{project_id}/camera/keyframes/{keyframe_id}",
    response_model=CameraKeyframe,
    tags=["Timelines"],
    summary="Update an aim keyframe",
    description="Update and return a camera aim keyframe.",
    operation_id="updateCameraAimKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_aim_keyframe(
    project_id: str,
    keyframe_id: str,
    data: CameraKeyframeUpdate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> CameraKeyframe:
    try:
        project = await service.update_camera_keyframe(project_id, keyframe_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.camera_track.keyframes[keyframe_id]


@router.delete(
    "/projects/{project_id}/camera/keyframes/{keyframe_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete an aim keyframe",
    description="Delete a camera aim keyframe.",
    operation_id="deleteCameraAimKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_aim_keyframe(
    project_id: str,
    keyframe_id: str,
    service: TimelineServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        return _deleted(await service.delete_camera_keyframe(project_id, keyframe_id))
    except KeyError as error:
        raise _not_found(error) from error
