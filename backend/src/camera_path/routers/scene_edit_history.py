from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field

from camera_path.routers.auth import AuthenticatedRoute, ClientActor, client_authenticated
from camera_path.routers.contract import MUTATION_ERROR_RESPONSES, set_revision_etag
from camera_path.routers.dependencies import MutationGuard
from camera_path.services.api_keys import AgentKeyPrincipal
from camera_path.services.scene_history import Direction, SceneHistory, SceneHistoryService

router = APIRouter(
    route_class=AuthenticatedRoute,
    prefix="/projects/{project_id}/scene-history",
    tags=["Scene history"],
)


def get_scene_history(request: Request) -> SceneHistoryService:
    return SceneHistoryService(
        request.app.state.project_repository, request.app.state.scene_object_service.events
    )


Service = Annotated[SceneHistoryService, Depends(get_scene_history)]


class ReplaySceneEdit(BaseModel):
    entry_id: int = Field(ge=1)
    direction: Direction


@router.get("", operation_id="getSceneHistory", summary="Get your scene edit history")
@client_authenticated
async def list_scene_history(
    project_id: str, actor: ClientActor, service: Service, response: Response
) -> SceneHistory:
    result = await service.list(project_id, actor.user_id)
    set_revision_etag(response, result.revision)
    return result


@router.post(
    "/replay",
    operation_id="replaySceneEdit",
    summary="Undo or redo your latest scene edit",
    responses={
        **MUTATION_ERROR_RESPONSES,
        403: {"description": "The replay requires destructive permission."},
    },
)
@client_authenticated
async def replay_scene_edit(
    project_id: str,
    data: ReplaySceneEdit,
    request: Request,
    response: Response,
    actor: ClientActor,
    service: Service,
    _guard: MutationGuard,
) -> SceneHistory:
    result = await service.apply(
        project_id,
        actor.user_id,
        request.state.project_write_revision,
        data.entry_id,
        data.direction,
        destructive=not isinstance(actor, AgentKeyPrincipal) or actor.allow_destructive,
        editor=not isinstance(actor, AgentKeyPrincipal),
    )
    set_revision_etag(response, result.revision)
    return result
