from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from sqlalchemy.exc import SQLAlchemyError

from camera_path.routers.auth import AuthenticatedRoute, authenticated, client_authenticated
from camera_path.routers.contract import MUTATION_ERROR_RESPONSES, set_revision_etag
from camera_path.routers.dependencies import (
    MutationGuard,
    PreconditionRequiredError,
    parse_if_match,
)
from camera_path.services.comment_pins import (
    CommentPin,
    CommentPinCreate,
    CommentPins,
    CommentPinUpdate,
)
from camera_path.services.comment_threads import (
    CommentThread,
    CommentThreadCreate,
    CommentThreadMessageCreate,
    CommentThreads,
    CommentThreadSubmission,
    CommentWorkflow,
)
from camera_path.services.marker_conversions import (
    MarkerConversion,
    MarkerConversionReceipt,
    MarkerConversions,
)


async def protect_comment_queries() -> AsyncIterator[None]:
    # A raw driver exception can include SQL parameters containing private messages.
    try:
        yield
    except SQLAlchemyError as error:
        raise HTTPException(500, "Comment storage failed") from error


router = APIRouter(
    prefix="/projects/{project_id}/comment-pins",
    tags=["Comment pins"],
    route_class=AuthenticatedRoute,
    dependencies=[Depends(protect_comment_queries)],
)


def get_service(request: Request) -> CommentPins:
    return request.app.state.comment_pins


Service = Annotated[CommentPins, Depends(get_service)]


def get_thread_service(request: Request) -> CommentThreads:
    return request.app.state.comment_threads


def required_revision(if_match: Annotated[str | None, Header(alias="If-Match")] = None) -> int:
    if if_match is None:
        raise PreconditionRequiredError("If-Match is required for this mutation")
    return parse_if_match(if_match)


Threads = Annotated[CommentThreads, Depends(get_thread_service)]
ThreadRevision = Annotated[int, Depends(required_revision)]


def get_conversion_service(request: Request) -> MarkerConversions:
    return request.app.state.marker_conversions


@router.post(
    "/convert",
    operation_id="convertSceneMarker",
    summary="Convert a comment pin or anchor",
    description="Swap the active marker type at the same base as an authenticated editor. "
    "Raising archives the thread and uses positive world Y; collapsing restores the thread "
    "and is forbidden while the anchor is referenced by a trajectory. Retry with the identical "
    "payload, conversion ID and original or current If-Match to get the historical receipt "
    "without repeating the swap. The ETag always reports the current project revision.",
    responses=MUTATION_ERROR_RESPONSES,
)
@authenticated
async def convert_scene_marker(
    project_id: str,
    data: MarkerConversion,
    response: Response,
    service: Annotated[MarkerConversions, Depends(get_conversion_service)],
    expected: ThreadRevision,
) -> MarkerConversionReceipt:
    try:
        receipt, revision = await service.convert(project_id, expected, data)
    except KeyError as error:
        raise HTTPException(404, "Source marker not found") from error
    set_revision_etag(response, revision)
    return receipt


@router.get(
    "",
    operation_id="listCommentPins",
    description=(
        "List the project's world-space comment pins, first public notes and workflow status."
    ),
)
async def list_comment_pins(
    project_id: str, response: Response, service: Service
) -> list[CommentPin]:
    pins, revision = await service.list(project_id)
    set_revision_etag(response, revision)
    return pins


@router.post(
    "",
    operation_id="createCommentPin",
    description="Add a plain-text comment pin at the specified world-space position.",
    status_code=201,
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_comment_pin(
    project_id: str,
    data: CommentPinCreate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> CommentPin:
    pin, revision = await service.create(
        project_id, parse_if_match(request.headers["If-Match"]), data
    )
    set_revision_etag(response, revision)
    return pin


@router.patch(
    "/{pin_id}",
    operation_id="updateCommentPin",
    description="Replace the plain-text content of a comment pin.",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_comment_pin(
    project_id: str,
    pin_id: str,
    data: CommentPinUpdate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> CommentPin:
    try:
        pin, revision = await service.update(
            project_id, pin_id, parse_if_match(request.headers["If-Match"]), data
        )
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    return pin


@router.delete(
    "/{pin_id}",
    operation_id="deleteCommentPin",
    description="Remove a comment pin from its project.",
    status_code=204,
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_comment_pin(
    project_id: str, pin_id: str, request: Request, service: Service, _guard: MutationGuard
) -> Response:
    try:
        revision = await service.delete(
            project_id, pin_id, parse_if_match(request.headers["If-Match"])
        )
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    response = Response(status_code=204)
    set_revision_etag(response, revision)
    return response


@router.get(
    "/{pin_id}/thread",
    operation_id="getCommentThread",
    summary="Read a comment thread",
    description="Read the pin (including workflow status) and its messages in posting order "
    "as an authenticated editor. "
    "Timestamps are Unix milliseconds; the original time of a migrated comment is unknown.",
    responses={404: {"description": "Project or pin not found."}},
)
@authenticated
async def get_comment_thread(
    project_id: str, pin_id: str, response: Response, threads: Threads
) -> CommentThread:
    try:
        thread, revision = await threads.get(project_id, pin_id)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"
    return thread


@router.post(
    "/thread",
    operation_id="createCommentThread",
    summary="Create a pin with its first thread message",
    description="Atomically create a pin and its first plain-text message. "
    "Retry with the same project-scoped client_message_id and original or current If-Match "
    "to get the stored IDs and current state without a second write.",
    status_code=201,
    responses=MUTATION_ERROR_RESPONSES,
)
@authenticated
async def create_comment_thread(
    project_id: str,
    data: CommentThreadCreate,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
) -> CommentThreadSubmission:
    return await submit_thread(project_id, None, data, response, threads, expected)


@router.post(
    "/{pin_id}/thread",
    operation_id="appendCommentThreadMessage",
    summary="Append a message to a comment thread",
    description="Append a plain-text message as an authenticated editor. "
    "Use the same client_message_id and original or current If-Match to safely retry.",
    status_code=201,
    responses=MUTATION_ERROR_RESPONSES,
)
@authenticated
async def append_comment_thread_message(
    project_id: str,
    pin_id: str,
    data: CommentThreadMessageCreate,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
) -> CommentThreadSubmission:
    return await submit_thread(project_id, pin_id, data, response, threads, expected)


@router.put(
    "/{pin_id}/thread/workflow",
    operation_id="setCommentThreadWorkflow",
    summary="Record a comment thread workflow status or solution",
    description="Record workflow state as an authenticated editor without invoking an agent. "
    "Completing a thread requires a solution and atomically appends that private message. "
    "A new ordinary follow-up is required before changing a completed thread again.",
    responses=MUTATION_ERROR_RESPONSES,
)
@authenticated
async def set_comment_thread_workflow(
    project_id: str,
    pin_id: str,
    data: CommentWorkflow,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
) -> CommentPin:
    try:
        pin, revision = await threads.set_workflow(project_id, pin_id, expected, data)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"
    return pin


async def submit_thread(
    project_id: str,
    pin_id: str | None,
    data: CommentThreadMessageCreate,
    response: Response,
    threads: CommentThreads,
    expected: int,
) -> CommentThreadSubmission:
    try:
        submitted, revision = await threads.submit(project_id, pin_id, expected, data)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"
    return submitted
