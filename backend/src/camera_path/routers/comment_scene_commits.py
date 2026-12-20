from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from camera_path.models import ErrorResponse
from camera_path.routers.auth import CommentClientActor, comment_client_authenticated
from camera_path.routers.comment_pins import (
    COMMENT_REVISION_HEADER,
    CommentPinRoute,
    ThreadRevision,
    protect_comment_queries,
)
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.services.comment_scene_commits import (
    CommentSceneCommit,
    CommentSceneCommitPublication,
    CommentSceneCommits,
    CommentSceneRestore,
    PublishCommentSceneCommit,
)

router = APIRouter(
    prefix="/projects/{project_id}/comment-pins/{pin_id}/thread/commits",
    tags=["Comment pins"],
    route_class=CommentPinRoute,
    dependencies=[Depends(protect_comment_queries)],
)


def get_service(request: Request) -> CommentSceneCommits:
    return request.app.state.comment_scene_commits


Service = Annotated[CommentSceneCommits, Depends(get_service)]
MUTATION_ERRORS = {
    **MUTATION_ERROR_RESPONSES,
    403: {"model": ErrorResponse, "description": "A destructive grant is required for this key."},
    409: {
        "model": ErrorResponse,
        "description": "Stale revision or a non-executable scene command. "
        "Command diagnostics identify the object and zero-based command index.",
    },
    500: {"model": ErrorResponse, "description": "Storage failed; the mutation was rolled back."},
}


def _private_revision(response: Response, revision: int) -> None:
    set_revision_etag(response, revision)
    response.headers["Cache-Control"] = "private, no-store"


@router.get(
    "",
    operation_id="listCommentSceneCommits",
    summary="List a comment thread's scene commits",
    description="Read retained commits in publication order with their canonical forward and "
    "server-derived inverse arrays. Each inverse array is already in execution order. "
    "The ETag is the same snapshot's project revision.",
    responses={404: ERROR_RESPONSES[404], 200: {"headers": COMMENT_REVISION_HEADER}},
    response_model_exclude_unset=True,
)
@comment_client_authenticated
async def list_comment_scene_commits(
    project_id: str,
    pin_id: str,
    response: Response,
    service: Service,
) -> list[CommentSceneCommit]:
    try:
        commits, revision = await service.list(project_id, pin_id)
    except KeyError as error:
        raise HTTPException(404, error.args[0]) from error
    _private_revision(response, revision)
    return commits


@router.post(
    "",
    status_code=201,
    operation_id="publishCommentSceneCommit",
    summary="Publish a reversible scene edit and its comment result",
    description="Apply typed scene object commands in order, derive inverses from the current "
    "scene under the writer lock, and record one attributed text result in the thread. "
    "All changes share one revision and transaction. Send the reviewed If-Match. "
    "A local key needs the existing destructive grant to include a delete command. "
    "This operation does not change thread workflow status.",
    responses={
        **MUTATION_ERRORS,
        201: {"headers": COMMENT_REVISION_HEADER},
        413: {"model": ErrorResponse, "description": "The comment request exceeds 9 MiB."},
    },
    response_model_exclude_unset=True,
)
@comment_client_authenticated
async def publish_comment_scene_commit(
    project_id: str,
    pin_id: str,
    data: PublishCommentSceneCommit,
    response: Response,
    service: Service,
    expected: ThreadRevision,
    actor: CommentClientActor,
) -> CommentSceneCommitPublication:
    try:
        result, revision = await service.publish(project_id, pin_id, expected, data, actor)
    except KeyError as error:
        raise HTTPException(404, error.args[0]) from error
    _private_revision(response, revision)
    return result


@router.post(
    "/{commit_id}/restore",
    operation_id="restoreCommentSceneCommit",
    summary="Restore the scene to after a selected comment commit",
    description="Undo and discard only newer commits in this thread, newest first. Keep the "
    "selected commit, all messages and attachments, and unrelated scene edits. Current field "
    "values may differ; missing dependencies or invalid operations block the entire restore. "
    "Send the reviewed If-Match. A local key needs the existing destructive grant. "
    "Selecting the current tip is a no-op and keeps the ETag.",
    responses={**MUTATION_ERRORS, 200: {"headers": COMMENT_REVISION_HEADER}},
)
@comment_client_authenticated
async def restore_comment_scene_commit(
    project_id: str,
    pin_id: str,
    commit_id: str,
    response: Response,
    service: Service,
    expected: ThreadRevision,
    actor: CommentClientActor,
) -> CommentSceneRestore:
    try:
        restored, revision = await service.restore(project_id, pin_id, commit_id, expected, actor)
    except KeyError as error:
        raise HTTPException(404, error.args[0]) from error
    _private_revision(response, revision)
    return restored
