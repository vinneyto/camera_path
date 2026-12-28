from typing import Annotated

from anyio import CancelScope, to_thread
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from camera_path.repositories.exceptions import RevisionConflictError
from camera_path.routers.auth import (
    AuthenticatedRoute,
    authenticate_comment_client,
    authenticated,
    bearer,
    comment_client_authenticated,
    get_auth_service,
    require_editor_actor,
)
from camera_path.routers.comment_pins import protect_comment_queries
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import PreconditionRequiredError, parse_if_match, project_etag
from camera_path.services.comment_scene_diffs import (
    ApplyCommentSceneDiff,
    CommentSceneDiff,
    CommentSceneDiffReceipt,
    CommentSceneDiffs,
    CreateCommentSceneProposal,
    PendingCommentSceneDiffs,
    PublicPendingScenePreviews,
    ReplaceCommentSceneDiff,
)
from camera_path.services.library_storage import LibraryStorage, LibraryStorageError
from camera_path.services.public_scene_preview import PUBLIC_PREVIEW_FILE_PATH, PUBLIC_PREVIEW_PATH

MAX_DIFF_REQUEST_BYTES = 64 * 1024
MAX_APPLY_REQUEST_BYTES = 1024
PIN_SCENE_DIFF = "/comment-pins/{pin_id}/thread/scene-diff"


class SceneDiffRoute(AuthenticatedRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        apply = self.path.endswith("/apply")
        limit = MAX_APPLY_REQUEST_BYTES if apply else MAX_DIFF_REQUEST_BYTES

        async def bounded_body(request: Request) -> Response:
            # Domain auth also runs through the registered FastAPI dependency. Verify
            # before reading/parsing any write body because FastAPI normally parses first.
            if request.method in {"PUT", "POST"}:
                service, credential = get_auth_service(request), await bearer(request)
                if apply:
                    await require_editor_actor(service, credential)
                else:
                    await authenticate_comment_client(
                        request, service, credential.credentials if credential else None
                    )
            received = 0

            async def receive():
                nonlocal received
                message = await request.receive()
                received += len(message.get("body", b""))
                if received > limit:
                    raise HTTPException(413, "Scene diff request is too large")
                return message

            response = await handler(Request(request.scope, receive))
            response.headers["Cache-Control"] = "private, no-store"
            return response

        return bounded_body


router = APIRouter(
    prefix="/projects/{project_id}",
    tags=["Comment pins"],
    route_class=SceneDiffRoute,
    dependencies=[Depends(protect_comment_queries)],
)


def get_service(request: Request) -> CommentSceneDiffs:
    return request.app.state.comment_scene_diffs


Service = Annotated[CommentSceneDiffs, Depends(get_service)]


def reviewed_scene_revision(
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> int:
    if if_match is None:
        raise PreconditionRequiredError("The reviewed scene's If-Match is required")
    tag = if_match.strip()
    if len(tag) > 18 or not tag.startswith('"') or not tag.isascii():
        raise RevisionConflictError("If-Match must contain a strong project revision ETag")
    revision = parse_if_match(tag)
    if tag != project_etag(revision):
        raise RevisionConflictError("If-Match must contain the exact project revision ETag")
    return revision


@router.get(
    "/comment-scene-diffs",
    operation_id="listPendingCommentSceneDiffs",
    summary="List pending comment scene proposals as an editor",
    description="Read one row per active, unapplied proposal, ordered by its first active pin ID, "
    "with its stable proposal ID and all active peer pins, without reading thread history. "
    "The scene revision was observed with the list; use the canonical scene "
    "response's strong ETag for Apply. Structural drafts include their server-resolved After "
    "delta or null if its dependencies changed. Proposal replacement does not change the scene "
    "revision, so this response has no ETag and is not cacheable.",
    responses=ERROR_RESPONSES,
    response_model_exclude_unset=True,
)
@authenticated
async def list_pending_scene_diffs(project_id: str, service: Service) -> PendingCommentSceneDiffs:
    return await service.list_pending(project_id)


@router.post(
    "/comment-scene-diffs",
    operation_id="createCommentSceneProposal",
    status_code=201,
    summary="Create one scene proposal for existing comment pins",
    description="Atomically create an unapplied proposal and link it to 1–64 distinct active "
    "pins in this project. A missing, foreign, or suspended pin rejects the whole request; an "
    "already-linked pin conflicts. Pins retain their positions and saved object associations. "
    "Uses existing private comment authoring credentials and does not change the canonical scene "
    "or require a project ETag.",
    responses={
        **ERROR_RESPONSES,
        409: {"description": "A pin already has a proposal or a structural dependency conflicts."},
        413: {"description": "The request exceeds 64 KiB."},
        503: {"description": "GLB or panorama storage is unavailable; no proposal is created."},
    },
    response_model_exclude_unset=True,
)
@comment_client_authenticated
async def create_scene_proposal(
    project_id: str, data: CreateCommentSceneProposal, service: Service
) -> CommentSceneDiff:
    try:
        return await service.create(project_id, data)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error


@router.get(
    PUBLIC_PREVIEW_PATH,
    operation_id="listPublicPendingScenePreviews",
    summary="Discover a public project's pending scene previews",
    description="Return active unapplied proposals once per stable proposal ID, with active "
    "peer pins, at the observed scene revision, and only the exact ready model or panorama "
    "dependencies for read-only rendering. "
    "This response does not write or authorize applying anything.",
    responses={404: {"description": "Project not publicly readable."}},
    response_model_exclude_unset=True,
)
async def list_public_pending_scene_previews(
    project_id: str, service: Service
) -> PublicPendingScenePreviews:
    return await service.list_pending(project_id, public=True)


class PreviewFileResponse(StreamingResponse):
    def __init__(self, storage: LibraryStorage, key: str, size: int, media_type: str):
        self.storage = storage
        self.key = key
        self.size = size
        super().__init__(
            (),
            media_type=media_type,
            headers={
                "Cache-Control": "private, no-store",
                "Content-Length": str(size),
                "X-Content-Type-Options": "nosniff",
            },
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # A same-origin stream avoids a detached, still usable presigned URL after
        # proposal replacement or removal. Never buffer a model-sized object.
        source = self.storage.open_reader(self.key)
        try:
            with CancelScope(shield=True):
                reader = await to_thread.run_sync(source.__enter__)
        except FileNotFoundError as error:
            raise HTTPException(404, "Pending proposal file not found") from error
        except OSError as error:
            raise LibraryStorageError("Pending proposal file storage unavailable") from error

        async def chunks():
            remaining = self.size
            while remaining:
                chunk = await to_thread.run_sync(reader.read, min(remaining, 256 * 1024))
                if not chunk:
                    raise LibraryStorageError("Pending proposal transfer ended early")
                remaining -= len(chunk)
                yield chunk

        self.body_iterator = chunks()
        try:
            await super().__call__(scope, receive, send)
        finally:
            with CancelScope(shield=True):
                await to_thread.run_sync(source.__exit__, None, None, None)


@router.get(
    PUBLIC_PREVIEW_FILE_PATH,
    operation_id="getPublicScenePreviewFile",
    summary="Stream one file referenced by a current public scene proposal",
    description="Resolve a ready model or panorama only under the exact publicly readable "
    "project, active pin, proposal revision and file referenced by a compatible operation "
    "type. No reusable Library or storage URL is issued.",
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}},
                "image/png": {"schema": {"type": "string", "format": "binary"}},
            }
        },
        404: {"description": "No ready file under the current proposal scope."},
        502: {"description": "Private model storage is unavailable."},
    },
)
async def get_public_scene_preview_file(
    project_id: str, pin_id: str, revision: str, asset_id: str, file_id: str, service: Service
) -> Response:
    if not revision.isascii() or not revision.isdecimal() or len(revision) > 16:
        raise HTTPException(404, "Pending proposal file not found")
    number = int(revision)
    if str(number) != revision:
        raise HTTPException(404, "Pending proposal file not found")
    try:
        file = await service.read_public_preview_file(project_id, pin_id, number, asset_id, file_id)
    except KeyError as error:
        raise HTTPException(404, "Pending proposal file not found") from error
    media_type = "image/png" if file.format == "png" else "application/octet-stream"
    return PreviewFileResponse(service.scene.storage, file.object_key, file.size_bytes, media_type)


@router.get(
    PIN_SCENE_DIFF,
    operation_id="getCommentSceneDiff",
    summary="Read a comment thread's scene diff",
    description="Read the linked private draft or shared terminal Apply receipt through an "
    "active peer pin. A pin without a proposal returns state none and revision 0. "
    "No project ETag is returned.",
    responses=ERROR_RESPONSES,
    response_model_exclude_unset=True,
)
@comment_client_authenticated
async def get_scene_diff(project_id: str, pin_id: str, service: Service) -> CommentSceneDiff:
    try:
        return await service.get(project_id, pin_id)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error


@router.put(
    PIN_SCENE_DIFF,
    operation_id="replaceCommentSceneDiff",
    summary="Replace a comment thread's scene diff (supports create_anchor)",
    description="Replace the shared ordered draft using its current proposal revision in the body "
    "(0 to create). No project If-Match or canonical write. Structural drafts resolve the "
    "ordered commands and exact Library references before publishing the After delta. "
    "GLB decomposition atomically publishes one managed Library item with the draft. "
    "Use one create_anchor operation per new anchor. Its data is the standalone anchor create "
    "payload; only editor Apply creates saved anchors and assigns their IDs. "
    "Ordinary drafts still validate references at Apply. An applied draft cannot be replaced.",
    responses={
        **ERROR_RESPONSES,
        409: {"description": "Proposal revision changed or a structural dependency conflicts."},
        413: {"description": "The request exceeds 64 KiB."},
        503: {"description": "GLB or panorama storage is unavailable; no proposal is replaced."},
    },
    response_model_exclude_unset=True,
)
@comment_client_authenticated
async def replace_scene_diff(
    project_id: str, pin_id: str, data: ReplaceCommentSceneDiff, service: Service
) -> CommentSceneDiff:
    try:
        return await service.replace(project_id, pin_id, data)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error


@router.post(
    PIN_SCENE_DIFF + "/apply",
    operation_id="applyCommentSceneDiff",
    summary="Apply the reviewed comment scene diff as an editor",
    description="Explicit editor-session-only Apply through any active linked pin, using the ETag "
    "of the reviewed canonical scene and exact proposal revision in the body. Supply the reviewed "
    "proposal ID to also verify identity. The ordered operations and shared terminal receipt "
    "commit together. An identical retry returns the original receipt and ETag without a write. "
    "Refetch canonical state separately; it can advance after the receipt.",
    responses={
        **MUTATION_ERROR_RESPONSES,
        413: {"description": "The request exceeds 1 KiB."},
        503: {"description": "Panorama storage is unavailable; nothing is applied."},
        200: {
            "headers": {
                "ETag": {
                    "description": "Canonical project revision at Apply, "
                    "including on an identical retry.",
                    "schema": {"type": "string", "examples": ['"4"']},
                }
            }
        },
    },
)
@authenticated
async def apply_scene_diff(
    project_id: str,
    pin_id: str,
    data: ApplyCommentSceneDiff,
    service: Service,
    response: Response,
    expected: Annotated[int, Depends(reviewed_scene_revision)],
) -> CommentSceneDiffReceipt:
    try:
        receipt = await service.apply(project_id, pin_id, expected, data)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, receipt.applied_scene_revision)
    return receipt
