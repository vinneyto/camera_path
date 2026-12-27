from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status

from camera_path.routers.auth import (
    AuthenticatedRoute,
    client_authenticated,
    destructive_client_operation,
)
from camera_path.routers.contract import MUTATION_ERROR_RESPONSES, set_revision_etag
from camera_path.routers.dependencies import MutationGuard, parse_if_match
from camera_path.services.scene_objects import (
    SceneObject,
    SceneObjectCreate,
    SceneObjectGroupCreate,
    SceneObjectService,
    SceneObjectUpdate,
)

router = APIRouter(
    route_class=AuthenticatedRoute,
    prefix="/projects/{project_id}/scene-objects",
    tags=["Scene objects"],
)


def get_service(request: Request) -> SceneObjectService:
    return request.app.state.scene_object_service


Service = Annotated[SceneObjectService, Depends(get_service)]

_PROJECT_REVISION_HEADER = {
    "ETag": {
        "description": "Project revision after the operation commits.",
        "schema": {"type": "string", "examples": ['"4"']},
    }
}


@router.get(
    "",
    response_model=list[SceneObject],
    operation_id="listSceneObjects",
    summary="List scene objects",
    description="List instances and resolve library download URLs.",
)
async def list_scene_objects(
    project_id: str, request: Request, response: Response, service: Service
) -> list[SceneObject]:
    clouds, revision = await service.list(project_id, request)
    set_revision_etag(response, revision)
    return clouds


@router.post(
    "",
    response_model=SceneObject,
    status_code=201,
    operation_id="createSceneObject",
    summary="Add a scene object",
    description=(
        "Place a model, primitive, or light, or use a ready Library panorama PNG as the skybox."
    ),
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_scene_object(
    project_id: str,
    data: SceneObjectCreate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> SceneObject:
    cloud, revision = await service.add(
        project_id,
        data,
        parse_if_match(request.headers["If-Match"]),
        request,
    )
    set_revision_etag(response, revision)
    return cloud


@router.post(
    "/group",
    response_model=SceneObject,
    status_code=status.HTTP_201_CREATED,
    operation_id="groupSceneObjects",
    summary="Group saved scene objects",
    description=(
        "Create a transform-only container for two or more saved spatial objects. Move only "
        "top-level selections, preserving world affine transforms and effective visibility. "
        "Use the nearest common containing ancestor or root. Refetch the list for moved members."
    ),
    responses={
        **MUTATION_ERROR_RESPONSES,
        201: {"description": "The saved group.", "headers": _PROJECT_REVISION_HEADER},
    },
)
@client_authenticated
async def group_scene_objects(
    project_id: str,
    data: SceneObjectGroupCreate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> SceneObject:
    group, revision = await service.group(
        project_id, data, parse_if_match(request.headers["If-Match"]), request
    )
    set_revision_etag(response, revision)
    return group


@router.post(
    "/{object_id}/ungroup",
    status_code=status.HTTP_204_NO_CONTENT,
    operation_id="ungroupSceneObjects",
    summary="Ungroup a scene container",
    description=(
        "Remove only the group and promote its direct children to its parent or root. Preserve "
        "world affine transforms, effective visibility and subtrees. Refetch the scene list."
    ),
    responses={
        **MUTATION_ERROR_RESPONSES,
        204: {"description": "The group was removed.", "headers": _PROJECT_REVISION_HEADER},
    },
)
@destructive_client_operation
async def ungroup_scene_objects(
    project_id: str, object_id: str, request: Request, service: Service, _guard: MutationGuard
) -> Response:
    revision = await service.ungroup(
        project_id, object_id, parse_if_match(request.headers["If-Match"])
    )
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_revision_etag(response, revision)
    return response


@router.patch(
    "/{object_id}",
    response_model=SceneObject,
    operation_id="updateSceneObject",
    summary="Update a scene object",
    description=(
        "Change name, transform, parent, visibility, order, light settings, "
        "or the Library asset of a skybox. Changing parent alone retains the local transform. "
        "Matrix-backed objects require local_matrix instead of legacy TRS edits."
    ),
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_scene_object(
    project_id: str,
    object_id: str,
    data: SceneObjectUpdate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> SceneObject:
    cloud, revision = await service.update(
        project_id, object_id, data, parse_if_match(request.headers["If-Match"]), request
    )
    set_revision_etag(response, revision)
    return cloud


@router.delete(
    "/{object_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    operation_id="deleteSceneObject",
    summary="Remove a scene object",
    description="Detach an instance without deleting its library file.",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_scene_object(
    project_id: str, object_id: str, request: Request, service: Service, _guard: MutationGuard
) -> Response:
    revision = await service.remove(
        project_id, object_id, parse_if_match(request.headers["If-Match"])
    )
    return Response(status_code=204, headers={"ETag": f'"{revision}"'})
