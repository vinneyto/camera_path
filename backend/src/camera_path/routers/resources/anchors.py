from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response, status

from camera_path.models.scene import Anchor, AnchorCreate, AnchorUpdate
from camera_path.routers.auth import (
    AuthenticatedRoute,
    client_authenticated,
    destructive_client_operation,
)
from camera_path.routers.contract import (
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    AnchorServiceDep,
    MutationGuard,
    ProjectServiceDep,
    parse_if_match,
)
from camera_path.routers.resources.common import _deleted, _not_found, _with_revision
from camera_path.services.anchors import AnchorAssetReplacement, AnchorReplacementResult

router = APIRouter(route_class=AuthenticatedRoute)


@router.get(
    "/projects/{project_id}/anchors",
    response_model=list[Anchor],
    tags=["Anchors"],
    summary="List anchors",
    description="Return the project's path anchors.",
    operation_id="listAnchors",
)
async def list_anchors(
    project_id: str, service: ProjectServiceDep, response: Response
) -> list[Anchor]:
    project = await service.get_project(project_id)
    _with_revision(response, project)
    return list(project.anchors.values())


@router.post(
    "/projects/{project_id}/anchors",
    response_model=Anchor,
    status_code=status.HTTP_201_CREATED,
    tags=["Anchors"],
    summary="Create an anchor",
    description="Create an anchor and return only the changed resource.",
    operation_id="createAnchor",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def create_anchor(
    project_id: str,
    data: AnchorCreate,
    service: AnchorServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> Anchor:
    project = await service.add_anchor(project_id, data)
    _with_revision(response, project)
    return next(reversed(project.anchors.values()))


@router.patch(
    "/projects/{project_id}/anchors/{anchor_id}",
    response_model=Anchor,
    tags=["Anchors"],
    summary="Update an anchor",
    description="Update an anchor and return only the changed resource.",
    operation_id="updateAnchor",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def update_anchor(
    project_id: str,
    anchor_id: str,
    data: AnchorUpdate,
    service: AnchorServiceDep,
    response: Response,
    _guard: MutationGuard,
) -> Anchor:
    try:
        project = await service.update_anchor(project_id, anchor_id, data)
    except KeyError as error:
        raise _not_found(error) from error
    _with_revision(response, project)
    return project.anchors[anchor_id]


@router.delete(
    "/projects/{project_id}/anchors/{anchor_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    tags=["Anchors"],
    summary="Delete an anchor",
    description="Delete an unreferenced anchor.",
    operation_id="deleteAnchor",
    responses=MUTATION_ERROR_RESPONSES,
)
@client_authenticated
async def delete_anchor(
    project_id: str,
    anchor_id: str,
    service: AnchorServiceDep,
    _guard: MutationGuard,
) -> Response:
    try:
        project = await service.delete_anchor(project_id, anchor_id)
    except KeyError as error:
        raise _not_found(error) from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _deleted(project)


@router.post(
    "/projects/{project_id}/anchors/{anchor_id}/replace-with-asset",
    status_code=status.HTTP_201_CREATED,
    tags=["Anchors"],
    operation_id="replaceAnchorWithAsset",
    summary="Replace an anchor with a library asset",
    description="Fit a ready 3DGS asset to an unused anchor and atomically replace the anchor.",
    responses=MUTATION_ERROR_RESPONSES,
)
@destructive_client_operation
async def replace_anchor_with_asset(
    project_id: str,
    anchor_id: str,
    data: AnchorAssetReplacement,
    request: Request,
    response: Response,
    service: AnchorServiceDep,
    _guard: MutationGuard,
) -> AnchorReplacementResult:
    expected = parse_if_match(request.headers["If-Match"])
    try:
        placed = await service.replace_with_asset(project_id, anchor_id, data, expected)
    except KeyError as error:
        raise _not_found(error) from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    set_revision_etag(response, expected + 1)
    return placed
