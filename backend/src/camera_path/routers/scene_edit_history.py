from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.routers.auth import (
    AuthenticatedRoute,
    AuthServiceDep,
    ClientActor,
    Credentials,
    client_authenticated,
)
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
        request.app.state.project_repository,
        request.app.state.scene_object_service.events,
        request.app.state.comment_scene_diffs,
    )


Service = Annotated[SceneHistoryService, Depends(get_scene_history)]


class ReplaySceneEdit(BaseModel):
    entry_id: int = Field(ge=1)
    direction: Direction


@router.get(
    "",
    operation_id="getSceneHistory",
    summary="Get your scene edit history",
    description="Read your Undo and Redo stacks at the returned project revision.",
)
@client_authenticated
async def list_scene_history(
    project_id: str, actor: ClientActor, service: Service, response: Response
) -> SceneHistory:
    result = await service.list(project_id, actor.user_id)
    set_revision_etag(response, result.revision)
    response.headers["Cache-Control"] = "private, no-store"
    return result


@router.post(
    "/replay",
    operation_id="replaySceneEdit",
    summary="Undo or redo your latest scene edit",
    description=(
        "Replay the exact head of the requested stack against the supplied project revision. "
        "Conflicting edits are rejected without changing the scene or either stack. "
        "An agent key must have destructive permission if this direction removes data; "
        "only an editor session can replay applied comment proposals."
    ),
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
    auth: AuthServiceDep,
    credentials: Credentials,
) -> SceneHistory:
    token = credentials.credentials if credentials else None

    async def authorize(session: AsyncSession):
        if isinstance(actor, AgentKeyPrincipal):
            if token is None:
                raise auth.unauthorized()
            return await request.app.state.api_key_service.agent_principal(token, session=session)
        return await auth.editor_principal(token, session=session)

    result = await service.apply(
        project_id,
        actor.user_id,
        request.state.project_write_revision,
        data.entry_id,
        data.direction,
        authorize=authorize,
    )
    set_revision_etag(response, result.revision)
    response.headers["Cache-Control"] = "private, no-store"
    return result
