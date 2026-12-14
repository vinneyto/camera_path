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


@router.get(
    "",
    operation_id="listCommentPins",
    description="List the project's world-space comment pins and their plain-text contents.",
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
    description="Read the pin's ordered conversation and fix statuses as an authenticated editor. "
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
    description="Atomically create a pin, first message and optional start_fixing_now request. "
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
    description="Save a note silently by default, or enqueue a fix with start_fixing_now. "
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
