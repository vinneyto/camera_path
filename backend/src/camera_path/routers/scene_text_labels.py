from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status

from camera_path.routers.auth import AuthenticatedRoute, client_authenticated
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import MutationGuard
from camera_path.services.scene_text_labels import (
    LabelChanges,
    SceneTextLabel,
    SceneTextLabelCreate,
    SceneTextLabelService,
)

router = APIRouter(
    route_class=AuthenticatedRoute,
    prefix="/projects/{project_id}/scene-text-labels",
    tags=["Scene text labels"],
)

REVISION_HEADER = {
    "ETag": {
        "description": "Project revision for this result.",
        "schema": {"type": "string", "examples": ['"4"']},
    },
}


def get_service(request: Request) -> SceneTextLabelService:
    return request.app.state.scene_text_label_service


Service = Annotated[SceneTextLabelService, Depends(get_service)]


@router.get(
    "",
    response_model=list[SceneTextLabel],
    operation_id="listSceneTextLabels",
    summary="List scene text labels",
    description="List saved standalone text labels at the current project revision.",
    responses={200: {"headers": REVISION_HEADER}, 404: ERROR_RESPONSES[404]},
)
async def list_scene_text_labels(
    project_id: str, response: Response, service: Service
) -> list[SceneTextLabel]:
    labels, revision = await service.list(project_id)
    set_revision_etag(response, revision)
    return labels


@router.get(
    "/{label_id}",
    response_model=SceneTextLabel,
    operation_id="getSceneTextLabel",
    summary="Get a scene text label",
    description="Read saved text, world-space position and layout at the current project revision.",
    responses={200: {"headers": REVISION_HEADER}, 404: ERROR_RESPONSES[404]},
)
async def get_scene_text_label(
    project_id: str, label_id: str, response: Response, service: Service
) -> SceneTextLabel:
    label, revision = await service.get(project_id, label_id)
    set_revision_etag(response, revision)
    return label


@router.post(
    "",
    response_model=SceneTextLabel,
    status_code=status.HTTP_201_CREATED,
    operation_id="createSceneTextLabel",
    summary="Create a scene text label",
    description=(
        "Save standalone text at a world-space point without creating scene geometry. "
        "Defaults to plain text, single-line, fit to content and no vertical scrolling."
    ),
    responses={201: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def create_scene_text_label(
    project_id: str,
    data: SceneTextLabelCreate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> SceneTextLabel:
    label, revision = await service.create(project_id, data, request.state.project_write_revision)
    set_revision_etag(response, revision)
    return label


@router.patch(
    "/{label_id}",
    response_model=SceneTextLabel,
    operation_id="updateSceneTextLabel",
    summary="Update a scene text label",
    description=(
        "Change position, text or layout without changing the saved ID. Omitted fields are "
        "preserved; null clears the width or height. Changing layout never rewrites text."
    ),
    responses={200: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def update_scene_text_label(
    project_id: str,
    label_id: str,
    data: LabelChanges,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> SceneTextLabel:
    label, revision = await service.update(
        project_id, label_id, data, request.state.project_write_revision
    )
    set_revision_etag(response, revision)
    return label


@router.delete(
    "/{label_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    operation_id="deleteSceneTextLabel",
    summary="Delete a scene text label",
    description="Delete the standalone label without changing other scene resources.",
    responses={204: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def delete_scene_text_label(
    project_id: str, label_id: str, request: Request, service: Service, _guard: MutationGuard
) -> Response:
    revision = await service.delete(project_id, label_id, request.state.project_write_revision)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_revision_etag(response, revision)
    return response
