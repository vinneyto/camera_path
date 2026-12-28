from collections.abc import AsyncIterator
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy.exc import SQLAlchemyError
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import Message, Receive, Scope, Send

from camera_path.routers.auth import (
    AuthenticatedRoute,
    ClientActor,
    CommentClientActor,
    EditorActor,
    ProjectDataActor,
    authenticate_comment_client_before_body,
    authenticated,
    client_authenticated,
    comment_client_authenticated,
    project_data_authenticated,
)
from camera_path.routers.contract import MUTATION_ERROR_RESPONSES, set_revision_etag
from camera_path.routers.dependencies import (
    MutationGuard,
    PreconditionRequiredError,
    parse_if_match,
)
from camera_path.routers.library import COMMENT_FILE_RESPONSES, comment_file_response
from camera_path.services.comment_annotations import (
    MAX_ANNOTATED_REQUEST_BYTES,
    CommentAnnotationCreate,
)
from camera_path.services.comment_files import MAX_COMMENT_SUBMISSION_BYTES
from camera_path.services.comment_message_mutations import CommentMessageMutations
from camera_path.services.comment_pins import (
    CommentPin,
    CommentPinCreate,
    CommentPins,
    CommentPinUpdate,
    CommentText,
)
from camera_path.services.comment_threads import (
    CommentActor,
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
from camera_path.services.public_comment_thread import (
    PUBLIC_ANNOTATION_PATH,
    PUBLIC_FILE_PATH,
    PUBLIC_THREAD_PATH,
    PublicCommentThread,
    present_public_thread,
)


async def protect_comment_queries() -> AsyncIterator[None]:
    # A raw driver exception can include SQL parameters containing private messages.
    try:
        yield
    except SQLAlchemyError as error:
        raise HTTPException(500, "Comment storage failed") from error


class CommentPinRoute(AuthenticatedRoute):
    async def handle(self, scope: Scope, receive: Receive, send: Send) -> None:
        if self.operation_id != "getCommentThreadCreateReceipt":
            await super().handle(scope, receive, send)
            return

        async def send_private(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "private, no-store"
            await send(message)

        try:
            # Includes the standard auth and validation error responses.
            await super().handle(scope, receive, send_private)
        except StarletteHTTPException as error:
            # Method errors can be raised before FastAPI's request handler.
            error.headers = {**(error.headers or {}), "Cache-Control": "private, no-store"}
            raise

    def get_route_handler(self):
        handler = super().get_route_handler()
        submission = self.operation_id in {"createCommentThread", "appendCommentThreadMessage"}
        if not submission and self.operation_id != "attachCommentAnnotation":
            return handler

        async def bounded_body(request: Request) -> Response:
            if submission:
                # FastAPI reads JSON before solving its authentication dependencies.
                await authenticate_comment_client_before_body(request)

            limit = MAX_COMMENT_SUBMISSION_BYTES if submission else MAX_ANNOTATED_REQUEST_BYTES
            received = 0

            async def receive():
                nonlocal received
                message = await request.receive()
                received += len(message.get("body", b""))
                if received > limit:
                    raise HTTPException(413, f"Comment request exceeds {limit // 1024**2} MiB")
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
THREAD_SUBMISSION_ERRORS = {
    **MUTATION_ERROR_RESPONSES,
    413: {"description": "The comment request exceeds 25 MiB."},
    502: {"description": "Private file storage is unavailable; no partial submission is saved."},
}
MESSAGE_PATH = "/{pin_id}/thread/messages/{message_id}"
ANNOTATION_PATH = MESSAGE_PATH + "/annotation"
COMMENT_REVISION_HEADER = {
    "ETag": {
        "description": "Revision of the returned project snapshot.",
        "schema": {"type": "string", "examples": ['"4"']},
    },
}


def get_message_mutations(threads: Threads) -> CommentMessageMutations:
    return CommentMessageMutations(threads)


MessageMutations = Annotated[CommentMessageMutations, Depends(get_message_mutations)]


class CommentThreadMessageUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: CommentText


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
    summary="List a project's comment pins",
    description=(
        "List the project's world-space comment pins, first public notes and workflow status. "
        "Applied scene-diff markers are omitted without removing their private threads."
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
    summary="Create a comment pin",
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
    actor: ClientActor,
) -> CommentPin:
    pin, revision = await service.create(
        project_id, parse_if_match(request.headers["If-Match"]), data, author_id=actor.user_id
    )
    set_revision_etag(response, revision)
    return pin


@router.patch(
    "/{pin_id}",
    operation_id="updateCommentPin",
    summary="Edit a comment pin",
    description="Update the world-space position, scene object association, or first note of "
    "an active comment pin. Omit fields to keep them unchanged; set scene_object_id to null "
    "to clear the association. An assigned scene object must belong to this project. The pin "
    "and its messages keep their IDs. Use the reviewed project revision in If-Match.",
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
    if not data:
        raise HTTPException(422, "Provide at least one field to update the comment pin")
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
    summary="Delete a comment pin and its thread",
    description="Delete the active comment pin and its messages from this project. Agent keys "
    "require a destructive grant. A prior submission receipt cannot restore a deleted pin.",
    status_code=204,
    responses={**MUTATION_ERROR_RESPONSES, 204: {"headers": COMMENT_REVISION_HEADER}},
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
    "Timestamps are Unix milliseconds; the original time of a migrated comment is unknown. "
    "A project reference is returned only while the target is readable.",
    responses={404: {"description": "Project or pin not found."}},
)
@comment_client_authenticated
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
    ANNOTATION_PATH,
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
@comment_client_authenticated
async def get_comment_annotation_image(
    project_id: str, pin_id: str, message_id: str, threads: Threads, thumbnail: bool = False
) -> Response:
    raw = await threads.annotations.image(project_id, pin_id, message_id, thumbnail=thumbnail)
    return comment_screenshot_response(raw)


def comment_screenshot_response(raw: bytes) -> Response:
    return Response(
        raw,
        media_type="image/png",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


def set_private_revision(response: Response, revision: int) -> None:
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"


@router.get(
    PUBLIC_THREAD_PATH,
    operation_id="getPublicCommentThread",
    summary="Read a public project's saved comment conversation",
    description="Return the active thread in posting order with its public media URLs and "
    "attribution as an agent where applicable. Editor identities and screenshot replay data "
    "are not included. No editor session or share token is needed.",
    responses={404: {"description": "Project or active comment pin not found."}},
)
async def get_public_comment_thread(
    project_id: str, pin_id: str, response: Response, threads: Threads
) -> PublicCommentThread:
    try:
        thread, revision = await threads.get(project_id, pin_id, public=True)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_private_revision(response, revision)
    return present_public_thread(project_id, thread)


@router.get(
    PUBLIC_ANNOTATION_PATH,
    operation_id="getPublicCommentScreenshot",
    summary="Read an active public comment's screenshot",
    description="Return the saved annotated PNG, or its reduced thumbnail, only when linked "
    "to the exact message in the active thread of this publicly readable project.",
    response_class=Response,
    responses={
        200: {"content": {"image/png": {"schema": {"type": "string", "format": "binary"}}}},
        404: {"description": "No active screenshot in the requested public thread scope."},
        502: {"description": "Private image storage is unavailable."},
    },
)
async def get_public_comment_screenshot(
    project_id: str, pin_id: str, message_id: str, threads: Threads, thumbnail: bool = False
) -> Response:
    raw = await threads.annotations.image(
        project_id, pin_id, message_id, thumbnail=thumbnail, public=True
    )
    return comment_screenshot_response(raw)


@router.get(
    PUBLIC_FILE_PATH,
    operation_id="getPublicCommentAttachment",
    summary="Read an active public comment's original attachment",
    description="The asset and file must be saved with the exact message of the active pin "
    "in this publicly readable project. Originals are downloads; thumbnail=true returns "
    "the safe reduced PNG for raster images only. Does not grant Library access.",
    response_class=Response,
    responses=COMMENT_FILE_RESPONSES,
)
async def get_public_comment_attachment(
    project_id: str,
    pin_id: str,
    message_id: str,
    asset_id: str,
    file_id: str,
    threads: Threads,
    thumbnail: bool = False,
) -> Response:
    raw, filename = await threads.files.read(
        asset_id, file_id, thumbnail=thumbnail, public_scope=(project_id, pin_id, message_id)
    )
    return comment_file_response(raw, filename, thumbnail=thumbnail)


@router.patch(
    MESSAGE_PATH,
    operation_id="updateCommentThreadMessage",
    summary="Edit a comment thread message",
    description="Edit the text of the named message in this active pin. Editing the first "
    "message also changes the public first-note projection; editing a reply never changes it. "
    "The message ID, original author and screenshot are unchanged. Requires If-Match.",
    responses={**MUTATION_ERROR_RESPONSES, 200: {"headers": COMMENT_REVISION_HEADER}},
)
@comment_client_authenticated
async def update_comment_thread_message(
    project_id: str,
    pin_id: str,
    message_id: str,
    data: CommentThreadMessageUpdate,
    response: Response,
    service: MessageMutations,
    expected: ThreadRevision,
) -> CommentThreadSubmission:
    try:
        saved, revision = await service.edit(project_id, pin_id, message_id, expected, data.text)
    except KeyError as error:
        raise HTTPException(404, "Comment message not found") from error
    set_private_revision(response, revision)
    return saved


@router.delete(
    MESSAGE_PATH,
    operation_id="deleteCommentThreadMessage",
    summary="Delete a comment thread message",
    description="Delete the named reply or solution from the active pin and revoke access to "
    "its screenshot. Removing the current solution reopens the pin. Delete the pin instead "
    "to remove its first note. Requires If-Match and a destructive grant for keys. An earlier "
    "submission receipt cannot recreate the deleted message.",
    status_code=204,
    responses={**MUTATION_ERROR_RESPONSES, 204: {"headers": COMMENT_REVISION_HEADER}},
)
@comment_client_authenticated
async def delete_comment_thread_message(
    project_id: str,
    pin_id: str,
    message_id: str,
    service: MessageMutations,
    expected: ThreadRevision,
) -> Response:
    try:
        revision = await service.delete(project_id, pin_id, message_id, expected)
    except KeyError as error:
        raise HTTPException(404, "Comment message not found") from error
    response = Response(status_code=204)
    set_private_revision(response, revision)
    return response


@router.post(
    ANNOTATION_PATH,
    operation_id="attachCommentAnnotation",
    summary="Attach a private screenshot to a comment message",
    description="Store one annotated PNG and its thumbnail as a private Library screenshot "
    "on the named active message. This accepts image data, not an existing Library asset ID. "
    "Requires If-Match; remove an existing screenshot before attaching another.",
    status_code=201,
    responses={
        **THREAD_SUBMISSION_ERRORS,
        413: {"description": "The screenshot request exceeds 9 MiB."},
        201: {"headers": COMMENT_REVISION_HEADER},
    },
)
@comment_client_authenticated
async def attach_comment_annotation(
    project_id: str,
    pin_id: str,
    message_id: str,
    data: CommentAnnotationCreate,
    response: Response,
    service: MessageMutations,
    expected: ThreadRevision,
) -> CommentThreadSubmission:
    try:
        saved, revision = await service.attach(project_id, pin_id, message_id, expected, data)
    except KeyError as error:
        raise HTTPException(404, "Comment message not found") from error
    set_private_revision(response, revision)
    return saved


@router.delete(
    ANNOTATION_PATH,
    operation_id="removeCommentAnnotation",
    summary="Remove a private screenshot from a comment message",
    description="Remove the attachment from the named active message and revoke access to the "
    "screenshot and its thumbnail. The message and pin are unchanged. Requires If-Match and "
    "a destructive grant for keys.",
    status_code=204,
    responses={**MUTATION_ERROR_RESPONSES, 204: {"headers": COMMENT_REVISION_HEADER}},
)
@comment_client_authenticated
async def remove_comment_annotation(
    project_id: str,
    pin_id: str,
    message_id: str,
    service: MessageMutations,
    expected: ThreadRevision,
) -> Response:
    try:
        revision = await service.detach(project_id, pin_id, message_id, expected)
    except KeyError as error:
        raise HTTPException(404, "Comment screenshot not found") from error
    response = Response(status_code=204)
    set_private_revision(response, revision)
    return response


@router.get(
    "/thread-receipts/{client_message_id}",
    operation_id="getCommentThreadCreateReceipt",
    summary="Check an editor's original comment creation",
    description="Find the active pin created by this editor with the exact client message ID. "
    "A missing receipt or inactive pin never creates or replays a comment.",
    responses={
        200: {"headers": COMMENT_REVISION_HEADER},
        404: {"description": "No active creation receipt for this editor and project."},
    },
)
@authenticated
async def get_comment_thread_create_receipt(
    project_id: str,
    client_message_id: UUID,
    response: Response,
    threads: Threads,
    actor: EditorActor,
) -> CommentPin:
    try:
        pin, revision = await threads.get_create_receipt(project_id, client_message_id, actor=actor)
    except KeyError as error:
        raise HTTPException(404, "Comment receipt not found") from error
    set_private_revision(response, revision)
    return pin


@router.post(
    "/thread",
    operation_id="createCommentThread",
    summary="Create a pin with its first thread message",
    description="Create a pin, its first message, optional private original files, and "
    "optional screenshot and project reference atomically. "
    "For an After preview hit, link the exact matching shared draft and derive the original "
    "scene object if unambiguous. The submitted world position is unchanged. "
    "Retry the identical body with the same client_message_id and original or current If-Match "
    "to get the stored IDs and current state without a second write.",
    status_code=201,
    responses=THREAD_SUBMISSION_ERRORS,
)
@comment_client_authenticated
async def create_comment_thread(
    project_id: str,
    data: CommentThreadCreate,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
    actor: CommentClientActor,
) -> CommentThreadSubmission:
    return await submit_thread(project_id, None, data, response, threads, expected, actor)


@router.post(
    "/{pin_id}/thread",
    operation_id="appendCommentThreadMessage",
    summary="Append a message to a comment thread",
    description="Append a message with optional originals, screenshot and project reference "
    "atomically to an active pin. The server "
    "derives attribution from the authenticated client. Retry as the same actor with the "
    "identical body, client_message_id and original or current If-Match.",
    status_code=201,
    responses=THREAD_SUBMISSION_ERRORS,
)
@comment_client_authenticated
async def append_comment_thread_message(
    project_id: str,
    pin_id: str,
    data: CommentThreadMessageCreate,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
    actor: CommentClientActor,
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
@comment_client_authenticated
async def set_comment_thread_workflow(
    project_id: str,
    pin_id: str,
    data: CommentWorkflow,
    response: Response,
    threads: Threads,
    expected: ThreadRevision,
    actor: CommentClientActor,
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
    actor: CommentActor,
) -> CommentThreadSubmission:
    try:
        submitted, revision = await threads.submit(project_id, pin_id, expected, data, actor=actor)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"
    return submitted
