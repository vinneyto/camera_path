"""Event work routes. Mount only in the private Unix-socket application."""

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import ValidationError
from starlette.requests import ClientDisconnect

from camera_path.routers.comment_events import PRIVATE_HEADERS
from camera_path.routers.comment_pins import protect_comment_queries
from camera_path.services.comment_event_work import WorkError, WorkReply, WorkStart

MAX_WORK_REQUEST = 32 * 1024  # Also permits a fully JSON-escaped 2,000-character reply.
router = APIRouter(
    prefix="/internal/comment-events",
    include_in_schema=False,
    dependencies=[Depends(protect_comment_queries)],
)


async def perform(
    request: Request,
    response: Response,
    event_id: str,
    payload: type[WorkStart | WorkReply],
):
    work = request.app.state.comment_event_work
    if not work.authorizes(request.headers.getlist("authorization")):
        raise HTTPException(
            401,
            "work_credentials_required",
            headers={
                **PRIVATE_HEADERS,
                "WWW-Authenticate": "Bearer",
            },
        )
    content_types = request.headers.getlist("content-type")
    if (
        len(content_types) != 1
        or content_types[0].split(";", 1)[0].strip().lower() != "application/json"
    ):
        raise HTTPException(415, "expected_json", headers=PRIVATE_HEADERS)
    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_WORK_REQUEST:
                raise HTTPException(413, "work_request_too_large", headers=PRIVATE_HEADERS)
            body.extend(chunk)
        data = payload.model_validate_json(body)
    except (ValidationError, ClientDisconnect):
        # No model output or user-supplied values in validation errors/logs.
        raise HTTPException(422, "invalid_work_request", headers=PRIVATE_HEADERS) from None
    try:
        result = await work.perform(event_id, data)
    except WorkError as error:
        headers = PRIVATE_HEADERS | ({"Retry-After": "1"} if error.status == 425 else {})
        raise HTTPException(error.status, error.code, headers=headers) from None
    except ValidationError:
        # A corrupt saved view or scene descriptor must not expose stored values to logs.
        raise HTTPException(500, "invalid_saved_context", headers=PRIVATE_HEADERS) from None
    response.headers.update(PRIVATE_HEADERS)
    return result


@router.post("/{event_id}/work/start")
async def start(request: Request, response: Response, event_id: str):
    return await perform(request, response, event_id, WorkStart)


@router.post("/{event_id}/work/reply")
async def reply(request: Request, response: Response, event_id: str):
    return await perform(request, response, event_id, WorkReply)
