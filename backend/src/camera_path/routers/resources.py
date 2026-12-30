from __future__ import annotations

import json
from collections.abc import AsyncGenerator
from typing import Any

from anyio import CancelScope
from fastapi import APIRouter, HTTPException, Request, Response, status
from fastapi.responses import StreamingResponse
from starlette.types import Send

from camera_path.chat_agent import (
    AgentUnavailableError,
    AgentUpstreamError,
    replay_chat_events,
)
from camera_path.models import (
    AimTimeline,
    Anchor,
    AnchorCreate,
    AnchorUpdate,
    CameraKeyframe,
    CameraKeyframeCreate,
    CameraKeyframeUpdate,
    CameraOrientation,
    CameraOrientationKeyframe,
    CameraOrientationKeyframeCreate,
    CameraOrientationKeyframeUpdate,
    CameraTrackUpdate,
    ChatHistoryMessage,
    ChatMessage,
    ChatResponse,
    CompiledTrajectory,
    DepthOfFieldKeyframe,
    DepthOfFieldKeyframeCreate,
    DepthOfFieldKeyframeUpdate,
    DepthOfFieldTimeline,
    LidarSettings,
    LidarTimeline,
    MotionProfile,
    MotionProfileUpdate,
    OrientationTimeline,
    Project,
    ProjectCoverUpdate,
    ProjectCreate,
    ProjectMetadata,
    ProjectTimelineCapability,
    ProjectTimelinePatch,
    ProjectUpdateBody,
    ScenePoint,
    ScenePointCreate,
    ScenePointUpdate,
    SpeedKeyframe,
    SpeedKeyframeCreate,
    SpeedKeyframeUpdate,
    SpiralSegment,
    SpiralSegmentCreate,
    SplineSegment,
    SplineSegmentCreate,
    Trajectory,
)
from camera_path.repositories import ProjectNotFoundError
from camera_path.request_logging import log_request_failure
from camera_path.routers.auth import (
    AuthenticatedRoute,
    ClientDestructivePermission,
    client_authenticated,
    destructive_client_operation,
)
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    Agent,
    AnchorServiceDep,
    ChatRequest,
    ChatServiceDep,
    MutationGuard,
    ProjectServiceDep,
    ScenePointServiceDep,
    TimelineServiceDep,
    TrajectoryServiceDep,
    parse_if_match,
)
from camera_path.routers.resource_events import ResourceEventResponse
from camera_path.services.anchors import AnchorAssetReplacement, AnchorReplacementResult
from camera_path.services.project_covers import get_cover, set_cover

router = APIRouter(route_class=AuthenticatedRoute)


@router.get(
    "/capabilities/project-timeline",
    tags=["Projects"],
    summary="Read project timeline authoring support",
    description=(
        "Advertise the seconds timeline create and patch contract and visibility authoring "
        "support for mixed-version clients."
    ),
    operation_id="getProjectTimelineCapability",
)
async def get_project_timeline_capability(response: Response) -> ProjectTimelineCapability:
    response.headers["Cache-Control"] = "no-store"
    return ProjectTimelineCapability(
        version=1,
        visibility_tracks=True,
        native_visibility_tracks=True,
        fade_in_tracks=True,
        drop_in_tracks=True,
        seconds_camera_aim=True,
    )


def _metadata(project: Project) -> ProjectMetadata:
    return ProjectMetadata(
        id=project.id,
        name=project.name,
        cover_version=project.cover_version,
        bbox=project.bbox,
        viewport_appearance=project.viewport_appearance,
        revision=project.revision,
        anchor_count=len(project.anchors),
        segment_count=len(project.segments),
    )


def _with_revision(response: Response, project: Project):
    set_revision_etag(response, project.revision)


def _deleted(project: Project) -> Response:
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers={"ETag": f'"{project.revision}"'},
    )


def _not_found(error: KeyError) -> HTTPException:
    return HTTPException(status_code=404, detail=str(error))


@router.post(
    "/projects",
    response_model=ProjectMetadata,
    status_code=status.HTTP_201_CREATED,
    tags=["Projects"],
    summary="Create a project",
    description="Create an empty project and return only project metadata.",
    operation_id="createProject",
)
@client_authenticated
async def create_project(
    data: ProjectCreate, service: ProjectServiceDep, response: Response
) -> ProjectMetadata:
    project = await service.create_project(data)
    _with_revision(response, project)
    return _metadata(project)


@router.get(
    "/projects",
    response_model=list[ProjectMetadata],
    tags=["Projects"],
    summary="List projects",
    description="Return project metadata without nested resources.",
    operation_id="listProjects",
)
async def list_projects(service: ProjectServiceDep) -> list[ProjectMetadata]:
    return await service.list_project_metadata()


@router.get(
    "/projects/{project_id}",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Get project metadata",
    description=(
        "Return project metadata including model bounds, viewport appearance and revision ETag."
    ),
    operation_id="getProject",
    responses=ERROR_RESPONSES,
)
async def get_project(
    project_id: str, service: ProjectServiceDep, response: Response
) -> ProjectMetadata:
    project = await service.get_project_metadata(project_id)
    _with_revision(response, project)
    return project


@router.put(
    "/projects/{project_id}/cover",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Set or remove the project cover",
    description="Attach a ready PNG, JPEG or WebP library image up to 20 MiB. Null removes it.",
    operation_id="setProjectCover",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def set_project_cover(
    project_id: str,
    data: ProjectCoverUpdate,
    service: ProjectServiceDep,
    request: Request,
    response: Response,
    _guard: MutationGuard,
) -> ProjectMetadata:
    project = await set_cover(
        service.repository,
        request.app.state.library_service,
        project_id,
        request.state.project_write_revision,
        str(data.asset_id) if data.asset_id else None,
    )
    _with_revision(response, project)
    return project


@router.get(
    "/projects/{project_id}/cover/{version}",
    response_class=Response,
    tags=["Projects"],
    summary="Read the current public project cover",
    description="Return the JPEG copy attached to the public project at this version.",
    operation_id="getProjectCover",
    responses={
        200: {"content": {"image/jpeg": {"schema": {"type": "string", "format": "binary"}}}},
        404: ERROR_RESPONSES[404],
    },
)
async def get_project_cover(project_id: str, version: str, service: ProjectServiceDep) -> Response:
    image = await get_cover(service.repository, project_id, version)
    return Response(
        image,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.patch(
    "/projects/{project_id}",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Update a project",
    description=(
        "Rename a project or patch its viewport appearance. Omitted fields stay unchanged; "
        "null clears an individual theme color or resets the vignette."
    ),
    operation_id="updateProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_project(
    project_id: str,
    data: ProjectUpdateBody,
    service: ProjectServiceDep,
    request: Request,
    response: Response,
    _guard: MutationGuard,
) -> ProjectMetadata:
    project = await service.update_project(
        project_id, data, expected_revision=request.state.project_write_revision
    )
    _with_revision(response, project)
    return _metadata(project)


@router.delete(
    "/projects/{project_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Projects"],
    summary="Delete a project",
    description="Delete a project and all normalized resources.",
    operation_id="deleteProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_project(
    project_id: str, service: ProjectServiceDep, request: Request, _guard: MutationGuard
) -> Response:
    expected_revision = request.state.project_write_revision
    await service.delete_project(project_id, expected_revision=expected_revision)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_revision_etag(response, expected_revision)
    return response


@router.post(
    "/projects/{project_id}/reset",
    response_model=ProjectMetadata,
    tags=["Projects"],
    summary="Reset a project",
    description="Clear resource state while preserving project identity and metadata.",
    operation_id="resetProject",
    responses=MUTATION_ERROR_RESPONSES,
)
@destructive_client_operation
async def reset_project(
    project_id: str,
    service: ProjectServiceDep,
    request: Request,
    response: Response,
    _guard: MutationGuard,
) -> ProjectMetadata:
    project = await service.reset_project(
        project_id, expected_revision=request.state.project_write_revision
    )
    _with_revision(response, project)
    return _metadata(project)


@router.get(
    "/projects/{project_id}/anchors",
    response_model=list[Anchor],
    tags=["Anchors"],
    summary="List anchors",
    description="Return the project's path anchors.",
    operation_id="listAnchors",
)
async def list_anchors(
    project_id: str, service: ProjectServiceDep, response: Response
) -> list[Anchor]:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return list(project.anchors.values())


@router.post(
    "/projects/{project_id}/anchors",
    response_model=Anchor,
    status_code=status.HTTP_201_CREATED,
    tags=["Anchors"],
    summary="Create an anchor",
    description="Create an anchor and return only the changed resource.",
    operation_id="createAnchor",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_anchor(
    project_id: str,
    data: AnchorCreate,
    service: AnchorServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> Anchor:
    project = await service.add_anchor(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.anchors.values()))


@router.patch(
    "/projects/{project_id}/anchors/{anchor_id}",
    response_model=Anchor,
    tags=["Anchors"],
    summary="Update an anchor",
    description="Update an anchor and return only the changed resource.",
    operation_id="updateAnchor",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_anchor(
    project_id: str,
    anchor_id: str,
    data: AnchorUpdate,
    service: AnchorServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> Anchor:
    try:
        project = await service.update_anchor(project_id, anchor_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.anchors[anchor_id]


@router.delete(
    "/projects/{project_id}/anchors/{anchor_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Anchors"],
    summary="Delete an anchor",
    description="Delete an unreferenced anchor.",
    operation_id="deleteAnchor",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_anchor(
    project_id: str,
    anchor_id: str,
    service: AnchorServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        project = await service.delete_anchor(project_id, anchor_id)
    except KeyError as error:
        raise _not_found(error) from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _deleted(project)


@router.post(
    "/projects/{project_id}/anchors/{anchor_id}/replace-with-asset",
    status_code=status.HTTP_201_CREATED,
    tags=["Anchors"],
    operation_id="replaceAnchorWithAsset",
    summary="Replace an anchor with a library asset",
    description="Fit a ready 3DGS asset to an unused anchor and atomically replace the anchor.",
    responses=MUTATION_ERROR_RESPONSES,
)
@destructive_client_operation
async def replace_anchor_with_asset(
    project_id: str,
    anchor_id: str,
    data: AnchorAssetReplacement,
    request: Request,
    response: Response,
    service: AnchorServiceDep,
    _guard: MutationGuard,
) -> AnchorReplacementResult:
    expected = parse_if_match(request.headers["If-Match"])
    try:
        placed = await service.replace_with_asset(project_id, anchor_id, data, expected)
    except KeyError as error:
        raise _not_found(error) from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    set_revision_etag(response, expected + 1)
    return placed


@router.get(
    "/projects/{project_id}/scene-points",
    response_model=list[ScenePoint],
    tags=["Scene points"],
    summary="List scene points",
    description="Return named world-space scene points.",
    operation_id="listScenePoints",
)
async def list_scene_points(
    project_id: str, service: ProjectServiceDep, response: Response
) -> list[ScenePoint]:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return list(project.scene_points.values())


@router.post(
    "/projects/{project_id}/scene-points",
    response_model=ScenePoint,
    status_code=status.HTTP_201_CREATED,
    tags=["Scene points"],
    summary="Create a scene point",
    description="Create a scene point and return only the changed resource.",
    operation_id="createScenePoint",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_scene_point(
    project_id: str,
    data: ScenePointCreate,
    service: ScenePointServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> ScenePoint:
    project = await service.add_scene_point(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.scene_points.values()))


@router.patch(
    "/projects/{project_id}/scene-points/{point_id}",
    response_model=ScenePoint,
    tags=["Scene points"],
    summary="Update a scene point",
    description="Update a scene point and return only the changed resource.",
    operation_id="updateScenePoint",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_scene_point(
    project_id: str,
    point_id: str,
    data: ScenePointUpdate,
    service: ScenePointServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> ScenePoint:
    try:
        project = await service.update_scene_point(project_id, point_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.scene_points[point_id]


@router.delete(
    "/projects/{project_id}/scene-points/{point_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Scene points"],
    summary="Delete a scene point",
    description="Delete a scene point and optionally its referencing keyframes.",
    operation_id="deleteScenePoint",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_scene_point(
    project_id: str,
    point_id: str,
    service: ScenePointServiceDep,
    _guard: MutationGuard,
    cascade: bool = False,
) -> Response:
    try:
        project = await service.delete_scene_point(project_id, point_id, cascade)
    except KeyError as error:
        raise _not_found(error) from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _deleted(project)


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


@router.patch(
    "/projects/{project_id}/timeline",
    response_model=CompiledTrajectory,
    tags=["Timelines"],
    summary="Edit the project timeline in seconds",
    description=(
        "Set the project duration or replace individual seconds tracks without changing saved "
        "route geometry. Omitted fields are unchanged. Null removes camera progress; legacy "
        "selects the corresponding route-relative source. A visibility list replaces all "
        "visibility tracks for saved objects and groups, without changing their saved state; "
        "an empty list removes all of them. Returns the revised compiled snapshot."
    ),
    operation_id="patchProjectTimeline",
    responses={
        **MUTATION_ERROR_RESPONSES,
        403: {"description": "Removing tracks or keys requires a destructive agent grant."},
    },
)
@client_authenticated
async def patch_project_timeline(
    project_id: str,
    data: ProjectTimelinePatch,
    service: TrajectoryServiceDep,
    request: Request,
    response: Response,
    destructive: ClientDestructivePermission,
    _guard: MutationGuard,
) -> CompiledTrajectory:
    compiled = await service.patch_project_timeline(
        project_id, data, request.state.project_write_revision, destructive=destructive
    )
    set_revision_etag(response, compiled.revision)
    return compiled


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


@router.get(
    "/projects/{project_id}/chat/messages",
    response_model=list[ChatHistoryMessage],
    tags=["Chat"],
    summary="List chat messages",
    description="Return the complete chat history for the first API version.",
    operation_id="listChatMessages",
)
async def list_chat_messages(
    project_id: str, service: ProjectServiceDep, response: Response
) -> list[ChatHistoryMessage]:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return project.chat_history


@router.post(
    "/projects/{project_id}/chat/user-messages",
    response_model=ChatHistoryMessage,
    status_code=status.HTTP_201_CREATED,
    tags=["Chat"],
    summary="Save a user chat message",
    description="Persist and return one idempotent user message.",
    operation_id="saveUserChatMessage",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def save_user_message(
    project_id: str,
    data: ChatMessage,
    service: ChatServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> ChatHistoryMessage:
    project = await service.save_user_message(
        project_id, data.id, data.message, data.selected_object_id, data.attachment_ids
    )
    _with_revision(response, project)
    return next(message for message in project.chat_history if message.id == data.id)


@router.delete(
    "/projects/{project_id}/chat",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Chat"],
    summary="Clear chat history",
    description="Delete all chat messages for the project.",
    operation_id="clearProjectChat",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def clear_chat(project_id: str, service: ChatServiceDep, _guard: MutationGuard) -> Response:
    return _deleted(await service.clear_chat(project_id))


@router.post(
    "/projects/{project_id}/chat/messages",
    response_model=ChatResponse,
    tags=["Chat"],
    summary="Send a chat message",
    description="Run the agent and return its answer plus derived compiled trajectory.",
    operation_id="createChatMessage",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_chat_message(
    project_id: str,
    request: Request,
    agent: Agent,
    response: Response,
    allow_destructive: ClientDestructivePermission,
    chat: ChatRequest,
) -> ChatResponse:
    data, saved_result = chat
    try:
        result = saved_result or await agent.handle(
            project_id,
            data.message,
            data.id,
            data.selected_object_id,
            data.attachment_ids,
            request=request,
            allow_destructive=allow_destructive,
        )
    except AgentUnavailableError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    except AgentUpstreamError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    set_revision_etag(response, result.project.revision)
    return ChatResponse(answer=result.answer, compiled=result.compiled)


def _sse(event: str, data: Any) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


class ChatStreamingResponse(StreamingResponse):
    def __init__(self, events: AsyncGenerator[str, None]) -> None:
        super().__init__(
            events,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
        self.events = events

    async def stream_response(self, send: Send) -> None:
        try:
            await super().stream_response(send)
        finally:
            with CancelScope(shield=True):
                await self.events.aclose()


@router.post(
    "/projects/{project_id}/chat/messages/stream",
    tags=["Chat"],
    summary="Stream a chat response",
    description=(
        "Run the agent as SSE. `delta` events contain text, `result` contains the final answer "
        "and compiled trajectory without a full Project snapshot, and `error` reports failure."
    ),
    operation_id="streamChatMessage",
    response_class=StreamingResponse,
    responses={
        200: {
            "description": "Server-sent events named delta, result, or error.",
            "content": {"text/event-stream": {"schema": {"type": "string"}}},
        }
    },
)
@client_authenticated
async def stream_chat_message(
    project_id: str,
    request: Request,
    agent: Agent,
    service: ChatServiceDep,
    allow_destructive: ClientDestructivePermission,
    chat: ChatRequest,
) -> StreamingResponse:
    data, saved_result = chat
    try:
        if saved_result is not None:
            stream = replay_chat_events(saved_result)
        else:
            await service.save_user_message(
                project_id, data.id, data.message, data.selected_object_id, data.attachment_ids
            )
            agent.ensure_available()
            stream = agent.handle_stream(
                project_id,
                data.message,
                data.id,
                data.selected_object_id,
                data.attachment_ids,
                request=request,
                allow_destructive=allow_destructive,
            )
    except AgentUnavailableError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error

    async def events() -> AsyncGenerator[str, None]:
        try:
            async for event in stream:
                if event["type"] == "result":
                    result = event["result"]
                    payload = ChatResponse(
                        answer=result.answer, compiled=result.compiled
                    ).model_dump(mode="json")
                else:
                    payload = {"text": event["text"]}
                yield _sse(event["type"], payload)
        except ProjectNotFoundError:
            yield _sse("error", {"code": "stream_error", "detail": "Project not found."})
        except RuntimeError as error:
            status = 502 if isinstance(error, AgentUpstreamError) else 500
            log_request_failure(request, error, status)
            yield _sse(
                "error",
                {"code": "stream_error", "detail": "Chat response failed. Please try again."},
            )
        finally:
            if close := getattr(stream, "aclose", None):
                with CancelScope(shield=True):
                    await close()

    return ChatStreamingResponse(events())


@router.get(
    "/projects/{project_id}/events",
    tags=["Projects"],
    summary="Stream committed project updates",
    description="Send the current project revision on connection and after committed edits.",
    operation_id="streamProjectUpdates",
    response_class=StreamingResponse,
    responses={
        200: {"content": {"text/event-stream": {"schema": {"type": "string"}}}},
        404: ERROR_RESPONSES[404],
        429: {"description": "Too many concurrent project update streams."},
    },
)
async def stream_project_updates(project_id: str, request: Request) -> StreamingResponse:
    service = request.app.state.project_event_streams
    return ResourceEventResponse(service, await service.subscribe(project_id))
