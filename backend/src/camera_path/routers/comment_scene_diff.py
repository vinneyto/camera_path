from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response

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
from camera_path.services.comment_proposal_versions import (
    ApplyCommentProposalVersion,
    CommentProposalVersionRead,
    CommentProposalVersionReceipt,
    CommentProposalVersions,
    CommentProposalVersionsRead,
)
from camera_path.services.comment_scene_diffs import (
    ApplyCommentSceneDiff,
    CommentSceneDiff,
    CommentSceneDiffReceipt,
    CommentSceneDiffs,
    PendingCommentSceneDiffs,
    ReplaceCommentSceneDiff,
)

MAX_DIFF_REQUEST_BYTES = 64 * 1024
MAX_APPLY_REQUEST_BYTES = 1024
PIN_SCENE_DIFF = "/comment-pins/{pin_id}/thread/scene-diff"
PIN_PROPOSAL_VERSIONS = "/comment-pins/{pin_id}/thread/scene-proposals"


class SceneDiffRoute(AuthenticatedRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()
        apply = "POST" in self.methods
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


def get_version_service(request: Request) -> CommentProposalVersions:
    return request.app.state.comment_proposal_versions


Versions = Annotated[CommentProposalVersions, Depends(get_version_service)]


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
    description="Read only active, unapplied drafts in ascending pin ID order, without reading "
    "thread history. The scene revision was observed with the list; use the canonical scene "
    "response's strong ETag for Apply. Proposal replacement does not change the scene revision, "
    "so this response has no ETag and is not cacheable.",
    responses=ERROR_RESPONSES,
    response_model_exclude_unset=True,
)
@authenticated
async def list_pending_scene_diffs(project_id: str, service: Service) -> PendingCommentSceneDiffs:
    return await service.list_pending(project_id)


@router.get(
    PIN_SCENE_DIFF,
    operation_id="getCommentSceneDiff",
    summary="Read a comment thread's scene diff",
    description="Read the thread's one private draft or its terminal Apply receipt. A pin without "
    "a proposal returns state none and revision 0. No project ETag is returned.",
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
    summary="Replace a comment thread's scene diff",
    description="Replace the whole ordered draft using its current proposal revision in the body "
    "(0 to create). No project If-Match or canonical write. Commands are type-checked here; their "
    "scene and Library references are checked at Apply. An applied draft cannot be replaced.",
    responses={**ERROR_RESPONSES, 413: {"description": "The request exceeds 64 KiB."}},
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
    description="Explicit editor-session-only Apply using the ETag of the reviewed canonical scene "
    "and exact proposal revision in the body. The ordered operations and terminal marker commit "
    "together. An identical retry returns the original receipt and applied ETag without a write. "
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
        receipt = await service.apply(project_id, pin_id, expected, data.revision)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error
    set_revision_etag(response, receipt.applied_scene_revision)
    return receipt


@router.get(
    PIN_PROPOSAL_VERSIONS,
    operation_id="listCommentProposalVersions",
    summary="List a comment thread's immutable scene proposal versions as an editor",
    description="List all conversational versions oldest first, including applied and conflicting "
    "versions. Review tokens are only returned for compatible pending versions. This list is "
    "independent of the legacy manual draft and does not change it.",
    responses=ERROR_RESPONSES,
)
@authenticated
async def list_proposal_versions(
    project_id: str, pin_id: str, service: Versions
) -> CommentProposalVersionsRead:
    try:
        return await service.list(project_id, pin_id)
    except KeyError as error:
        raise HTTPException(404, "Comment pin not found") from error


@router.get(
    PIN_PROPOSAL_VERSIONS + "/{version_id}",
    operation_id="getCommentProposalVersion",
    summary="Read an exact scene proposal version as an editor",
    description="Return the immutable operations, identity, and current review eligibility for "
    "one version in this exact thread. A missing or foreign version never falls back to latest.",
    responses=ERROR_RESPONSES,
)
@authenticated
async def get_proposal_version(
    project_id: str, pin_id: str, version_id: str, service: Versions
) -> CommentProposalVersionRead:
    try:
        return await service.get(project_id, pin_id, version_id)
    except KeyError as error:
        raise HTTPException(404, "Comment proposal version not found") from error


@router.post(
    PIN_PROPOSAL_VERSIONS + "/{version_id}/apply",
    operation_id="applyCommentProposalVersion",
    summary="Apply an exact reviewed scene proposal version as an editor",
    description="Explicit editor-session-only Apply. Supply the review token for the exact "
    "version in the path. Relevant canonical scene changes conflict; comment-only writes do not. "
    "An identical retry returns the saved receipt without reapplying. No project If-Match is used.",
    responses={
        **ERROR_RESPONSES,
        413: {"description": "The request exceeds 1 KiB."},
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
async def apply_proposal_version(
    project_id: str,
    pin_id: str,
    version_id: str,
    data: ApplyCommentProposalVersion,
    service: Versions,
    response: Response,
) -> CommentProposalVersionReceipt:
    try:
        receipt = await service.apply(project_id, pin_id, version_id, data.review_token)
    except KeyError as error:
        raise HTTPException(404, "Comment proposal version not found") from error
    set_revision_etag(response, receipt.applied_scene_revision)
    return receipt
