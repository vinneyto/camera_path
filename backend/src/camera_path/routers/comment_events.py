"""Relay-only reads; never included in the editor API contract."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from camera_path.routers.comment_pins import Threads, protect_comment_queries
from camera_path.services.comment_events import ReadableEvent, wire_event
from camera_path.services.comment_threads import to_message

PRIVATE_HEADERS = {"Cache-Control": "private, no-store"}
router = APIRouter(
    prefix="/internal/comment-events",
    include_in_schema=False,
    dependencies=[Depends(protect_comment_queries)],
)


def not_found() -> HTTPException:
    return HTTPException(404, "Comment event not found", headers=PRIVATE_HEADERS)


async def resolve_event(request: Request, event_id: str) -> ReadableEvent:
    events = request.app.state.comment_events
    if not events.authorizes(request.headers.getlist("authorization")):
        raise HTTPException(
            401,
            "Comment event credentials required",
            headers={**PRIVATE_HEADERS, "WWW-Authenticate": "Bearer"},
        )
    record = await events.resolve(event_id)
    if record is None:
        raise not_found()
    return record


ResolvedEvent = Annotated[ReadableEvent, Depends(resolve_event)]


@router.get("/{event_id}")
async def get_comment_event(record: ResolvedEvent, response: Response):
    event, message, annotation = record
    response.headers.update(PRIVATE_HEADERS)
    return {"event": wire_event(event), "message": to_message(message, annotation)}


@router.get("/{event_id}/annotation")
async def get_comment_event_annotation(record: ResolvedEvent, threads: Threads) -> Response:
    event, _, annotation = record
    if not event.has_annotation or annotation is None:
        raise not_found()
    raw = await threads.annotations.image(
        event.project_id, event.pin_id, event.message_id, thumbnail=False
    )
    return Response(
        raw,
        media_type="image/png",
        headers={**PRIVATE_HEADERS, "X-Content-Type-Options": "nosniff"},
    )
