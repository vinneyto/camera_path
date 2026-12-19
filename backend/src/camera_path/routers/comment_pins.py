from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from sqlalchemy.exc import SQLAlchemyError

from camera_path.routers.auth import (
    AuthenticatedRoute,
    ClientPrincipal,
    ProjectDataActor,
    authenticated,
    client_authenticated,
    project_data_authenticated,
    require_editor,
)
from camera_path.routers.contract import MUTATION_ERROR_RESPONSES, set_revision_etag
from camera_path.routers.dependencies import (
    MutationGuard,
    PreconditionRequiredError,
    parse_if_match,
)
from camera_path.services.api_keys import ApprovedLocalAgent
from camera_path.services.comment_annotations import MAX_ANNOTATED_REQUEST_BYTES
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


class CommentPinRoute(AuthenticatedRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        if self.operation_id not in {"createCommentThread", "appendCommentThreadMessage"}:
            return handler

        async def bounded_body(request: Request) -> Response:
            received = 0

            async def receive():
                nonlocal received
                message = await request.receive()
                received += len(message.get("body", b""))
                if received > MAX_ANNOTATED_REQUEST_BYTES:
                    raise HTTPException(413, "Comment submission exceeds 9 MiB")
                return message

            return await handler(Request(request.scope, receive))

        return bounded_body


router = APIRouter(
    prefix="/projects/{project_id}/comment-pins",
    tags=["Comment pins"],
    route_class=CommentPinRoute,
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
EditorUsername = Annotated[str, Depends(require_editor)]
THREAD_SUBMISSION_ERRORS = {
    **MUTATION_ERROR_RESPONSES,
    413: {"description": "The comment request exceeds 9 MiB."},
    502: {"description": "Private image storage is unavailable; no partial submission is saved."},
}


def get_conversion_service(request: Request) -> MarkerConversions:
    return request.app.state.marker_conversions


@router.post(
    "/convert",
    operation_id="convertSceneMarker",
    summary="Convert a comment pin or anchor",
    description="Swap the active marker type at the same base. "
    "Raising archives the thread and uses positive world Y; collapsing restores the thread "
    "and is forbidden while the anchor is referenced by a trajectory. Retry with the identical "
    "payload, conversion ID and original or current If-Match to get the historical receipt "
    "without repeating the swap. The ETag always reports the current project revision.",
    responses=MUTATION_ERROR_RESPONSES,
)
@project_data_authenticated
async def convert_scene_marker(
    project_id: str,
    data: MarkerConversion,
    response: Response,
    service: Annotated[MarkerConversions, Depends(get_conversion_service)],
    expected: ThreadRevision,
    actor: ProjectDataActor,
) -> MarkerConversionReceipt:
    try:
        receipt, revision = await service.convert(project_id, expected, data, actor=actor)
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
    client: ClientPrincipal,
    _guard: MutationGuard,
) -> CommentPin:
    pin, revision = await service.create(
        project_id, parse_if_match(request.headers["If-Match"]), data,
        editor_authored=client.editor_username is not None,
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
    description="Read the pin (including workflow status) and its private messages in posting "
    "order. "
    "Timestamps are Unix milliseconds; the original time of a migrated comment is unknown.",
    responses={404: {"description": "Project or pin not found."}},
)
@project_data_authenticated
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


@router.get(
    "/{pin_id}/thread/messages/{message_id}/annotation",
    operation_id="getCommentAnnotationImage",
    summary="Read a private comment screenshot or thumbnail",
    description="Read the saved private PNG. Project, pin, and message "
    "must match the Library screenshot's owner. Set thumbnail=true for the reduced PNG.",
    response_class=Response,
    responses={
        200: {"content": {"image/png": {"schema": {"type": "string", "format": "binary"}}}},
        404: {"description": "No screenshot in the requested project, pin, and message scope."},
        502: {"description": "Private image storage is unavailable."},
    },
)
@project_data_authenticated
async def get_comment_annotation_image(
    project_id: str, pin_id: str, message_id: str, threads: Threads, thumbnail: bool = False
) -> Response:
    raw = await threads.annotations.image(project_id, pin_id, message_id, thumbnail=thumbnail)
    return Response(
        raw,
        media_type="image/png",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.post(
    "/thread",
    operation_id="createCommentThread",
    summary="Create a pin with its first thread message",
    description="Create a pin, its first message and optional private screenshot atomically. "
    "Retry the identical body with the same client_message_id and original or current If-Match "
    "to get the stored IDs and current state without a second write.",
    status_code=201,
    responses=THREAD_SUBMISSION_ERRORS,
)
@authenticated
async def create_comment_thread(
    project_id: str,
    data: CommentThreadCreate,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
    editor: EditorUsername,
) -> CommentThreadSubmission:
    return await submit_thread(project_id, None, data, response, threads, expected, editor)


@router.post(
    "/{pin_id}/thread",
    operation_id="appendCommentThreadMessage",
    summary="Append a message to a comment thread",
    description="Append a message and optional private annotation. Approved local-agent replies "
    "are attributed to the agent and do not send owner events. Retry as the same actor with the "
    "identical body, client_message_id and original or current If-Match.",
    status_code=201,
    responses=THREAD_SUBMISSION_ERRORS,
)
@project_data_authenticated
async def append_comment_thread_message(
    project_id: str,
    pin_id: str,
    data: CommentThreadMessageCreate,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
    actor: ProjectDataActor,
) -> CommentThreadSubmission:
    return await submit_thread(project_id, pin_id, data, response, threads, expected, actor)


@router.put(
    "/{pin_id}/thread/workflow",
    operation_id="setCommentThreadWorkflow",
    summary="Record a comment thread workflow status or solution",
    description="Record workflow state without invoking an agent. "
    "Completing a thread requires a solution and atomically appends that private message. "
    "A new ordinary follow-up is required before changing a completed thread again.",
    responses=MUTATION_ERROR_RESPONSES,
)
@project_data_authenticated
async def set_comment_thread_workflow(
    project_id: str,
    pin_id: str,
    data: CommentWorkflow,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
    actor: ProjectDataActor,
) -> CommentPin:
    try:
        pin, revision = await threads.set_workflow(project_id, pin_id, expected, data, actor=actor)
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
    actor: str | ApprovedLocalAgent,
) -> CommentThreadSubmission:
    try:
        submitted, revision = await threads.submit(
            project_id, pin_id, expected, data, actor=actor
        )
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"
    return submitted
