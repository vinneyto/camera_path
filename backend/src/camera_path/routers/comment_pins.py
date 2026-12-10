from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from camera_path.routers.auth import AuthenticatedRoute, client_authenticated
from camera_path.routers.contract import MUTATION_ERROR_RESPONSES, set_revision_etag
from camera_path.routers.dependencies import MutationGuard, parse_if_match
from camera_path.services.comment_pins import (
    CommentPin,
    CommentPinCreate,
    CommentPins,
    CommentPinUpdate,
)

router = APIRouter(
    prefix="/projects/{project_id}/comment-pins",
    tags=["Comment pins"],
    route_class=AuthenticatedRoute,
)


def get_service(request: Request) -> CommentPins:
    return request.app.state.comment_pins


Service = Annotated[CommentPins, Depends(get_service)]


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
