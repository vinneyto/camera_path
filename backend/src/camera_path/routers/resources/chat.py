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
from camera_path.models.chat import ChatMessage, ChatResponse
from camera_path.models.chat_history import ChatHistoryMessage
from camera_path.repositories import ProjectNotFoundError
from camera_path.request_logging import log_request_failure
from camera_path.routers.auth import (
    AuthenticatedRoute,
    ClientDestructivePermission,
    client_authenticated,
)
from camera_path.routers.contract import (
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    Agent,
    ChatRequest,
    ChatServiceDep,
    MutationGuard,
    ProjectServiceDep,
)
from camera_path.routers.resources.common import _deleted, _with_revision

router = APIRouter(route_class=AuthenticatedRoute)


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
