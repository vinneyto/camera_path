from __future__ import annotations

from fastapi import APIRouter, Response, status

from camera_path.models.camera import (
    CameraOrientation,
    CameraOrientationKeyframe,
    CameraOrientationKeyframeCreate,
    CameraOrientationKeyframeUpdate,
    OrientationTimeline,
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


@router.delete(
    "/projects/{project_id}/camera/orientation",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete the orientation timeline",
    description="Remove orientation keyframes and restore yaw, pitch and roll to zero.",
    operation_id="deleteOrientationTimeline",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_orientation_timeline(
    project_id: str, service: TimelineServiceDep, _guard: MutationGuard
) -> Response:
    try:
        return _deleted(await service.delete_orientation_timeline(project_id))
    except KeyError as error:
        raise _not_found(error) from error


@router.get(
    "/projects/{project_id}/camera/orientation",
    response_model=OrientationTimeline,
    tags=["Timelines"],
    summary="Get the orientation timeline",
    description="Return default camera orientation and orientation keyframes.",
    operation_id="getOrientationTimeline",
)
async def get_orientation_timeline(
    project_id: str, service: ProjectServiceDep, response: Response
) -> OrientationTimeline:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return OrientationTimeline(
        default_orientation=project.camera_track.default_orientation,
        keyframes=project.camera_track.orientation_keyframes,
    )


@router.patch(
    "/projects/{project_id}/camera/orientation",
    response_model=OrientationTimeline,
    tags=["Timelines"],
    summary="Update default orientation",
    description="Update default orientation and return the changed timeline.",
    operation_id="updateCameraOrientation",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_orientation(
    project_id: str,
    data: CameraOrientation,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> OrientationTimeline:
    project = await service.update_default_camera_orientation(project_id, data)
    _with_revision(response, project)
    return OrientationTimeline(
        default_orientation=project.camera_track.default_orientation,
        keyframes=project.camera_track.orientation_keyframes,
    )


@router.post(
    "/projects/{project_id}/camera/orientation/keyframes",
    response_model=CameraOrientationKeyframe,
    status_code=status.HTTP_201_CREATED,
    tags=["Timelines"],
    summary="Create an orientation keyframe",
    description="Create and return an orientation keyframe.",
    operation_id="createCameraOrientationKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_orientation_keyframe(
    project_id: str,
    data: CameraOrientationKeyframeCreate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> CameraOrientationKeyframe:
    project = await service.add_camera_orientation_keyframe(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.camera_track.orientation_keyframes.values()))


@router.patch(
    "/projects/{project_id}/camera/orientation/keyframes/{keyframe_id}",
    response_model=CameraOrientationKeyframe,
    tags=["Timelines"],
    summary="Update an orientation keyframe",
    description="Update and return an orientation keyframe.",
    operation_id="updateCameraOrientationKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_orientation_keyframe(
    project_id: str,
    keyframe_id: str,
    data: CameraOrientationKeyframeUpdate,
    service: TimelineServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> CameraOrientationKeyframe:
    try:
        project = await service.update_camera_orientation_keyframe(project_id, keyframe_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.camera_track.orientation_keyframes[keyframe_id]


@router.delete(
    "/projects/{project_id}/camera/orientation/keyframes/{keyframe_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Timelines"],
    summary="Delete an orientation keyframe",
    description="Delete a camera orientation keyframe.",
    operation_id="deleteCameraOrientationKeyframe",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_orientation_keyframe(
    project_id: str,
    keyframe_id: str,
    service: TimelineServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        return _deleted(await service.delete_camera_orientation_keyframe(project_id, keyframe_id))
    except KeyError as error:
        raise _not_found(error) from error
