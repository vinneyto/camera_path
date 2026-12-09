from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, Header, Request

from camera_path.chat_agent import ChatAgent
from camera_path.models import ChatMessage, ChatResult
from camera_path.repositories import RevisionConflictError
from camera_path.routers.auth import AuthServiceDep, Credentials, require_editor
from camera_path.services import (
    AnchorService,
    ChatService,
    HistoryService,
    ProjectService,
    ScenePointService,
    TimelineService,
    TrajectoryService,
)
from camera_path.services.chat import ChatMessageConflictError

_ETAG_PATTERN = re.compile(r'^(?:W/)?"(?P<revision>\d+)"$')


class PreconditionRequiredError(RuntimeError):
    pass


def get_project_service(request: Request) -> ProjectService:
    return request.app.state.project_service


def get_anchor_service(request: Request) -> AnchorService:
    return request.app.state.anchor_service


def get_scene_point_service(request: Request) -> ScenePointService:
    return request.app.state.scene_point_service


def get_trajectory_service(request: Request) -> TrajectoryService:
    return request.app.state.trajectory_service


def get_timeline_service(request: Request) -> TimelineService:
    return request.app.state.timeline_service


def get_chat_service(request: Request) -> ChatService:
    return request.app.state.chat_service


def get_history_service(request: Request) -> HistoryService:
    return request.app.state.history_service


async def get_agent(request: Request, auth: AuthServiceDep, credentials: Credentials) -> ChatAgent:
    hermes = request.app.state.hermes_chat_agent
    if hermes is not None and request.path_params["project_id"] in hermes.profiles:
        await require_editor(auth, credentials)
        return hermes
    return request.app.state.trajectory_agent


ProjectServiceDep = Annotated[ProjectService, Depends(get_project_service)]
AnchorServiceDep = Annotated[AnchorService, Depends(get_anchor_service)]
ScenePointServiceDep = Annotated[ScenePointService, Depends(get_scene_point_service)]
TrajectoryServiceDep = Annotated[TrajectoryService, Depends(get_trajectory_service)]
TimelineServiceDep = Annotated[TimelineService, Depends(get_timeline_service)]
ChatServiceDep = Annotated[ChatService, Depends(get_chat_service)]
HistoryServiceDep = Annotated[HistoryService, Depends(get_history_service)]
Agent = Annotated[ChatAgent, Depends(get_agent)]


def project_etag(revision: int) -> str:
    return f'"{revision}"'


def parse_if_match(value: str) -> int:
    match = _ETAG_PATTERN.fullmatch(value.strip())
    if match is None:
        raise RevisionConflictError("If-Match must contain a project revision ETag")
    return int(match.group("revision"))


def project_mutation_lock(request: Request, project_id: str) -> asyncio.Lock:
    locks: dict[str, asyncio.Lock] = request.app.state.project_mutation_locks
    return locks.setdefault(project_id, asyncio.Lock())


async def guard_project_mutation(
    request: Request,
    project_id: str,
    service: ProjectServiceDep,
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> AsyncIterator[None]:
    async with project_mutation_lock(request, project_id):
        if request.url.path.startswith("/api/v1/"):
            if if_match is None:
                raise PreconditionRequiredError("If-Match is required for this mutation")
            project = await service.get_project(project_id)
            expected_revision = parse_if_match(if_match)
            if expected_revision != project.revision:
                raise RevisionConflictError(
                    f"expected revision {expected_revision}, current revision is {project.revision}"
                )
            request.state.project_write_revision = expected_revision
        yield


MutationGuard = Annotated[None, Depends(guard_project_mutation)]


async def prepare_chat_request(
    request: Request,
    project_id: str,
    data: ChatMessage,
    trajectory: TrajectoryServiceDep,
    auth: AuthServiceDep,
    credentials: Credentials,
    _guard: MutationGuard,
) -> tuple[ChatMessage, ChatResult | None]:
    try:
        saved = await request.app.state.hermes_turns.replay(
            project_id, data, getattr(request.state, "project_write_revision", None)
        )
    except ChatMessageConflictError:
        await require_editor(auth, credentials)
        raise
    if saved is None:
        return data, None
    await require_editor(auth, credentials)
    project, reply = saved
    return data, ChatResult(
        answer=reply.content, project=project, compiled=trajectory.compile_draft(project)
    )


ChatRequest = Annotated[tuple[ChatMessage, ChatResult | None], Depends(prepare_chat_request)]
