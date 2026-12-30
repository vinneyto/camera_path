from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse

from camera_path.routers.auth import (
    AuthenticatedRoute,
)
from camera_path.routers.contract import (
    ERROR_RESPONSES,
)
from camera_path.routers.resource_events import ResourceEventResponse

router = APIRouter(route_class=AuthenticatedRoute)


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
