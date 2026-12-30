from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response, status

from camera_path.models.scene import ScenePoint, ScenePointCreate, ScenePointUpdate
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
    ScenePointServiceDep,
)
from camera_path.routers.resources.common import _deleted, _not_found, _with_revision

router = APIRouter(route_class=AuthenticatedRoute)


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
