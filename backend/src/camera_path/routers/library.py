from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from camera_path.routers.auth import (
    AuthenticatedRoute,
    bearer,
    client_authenticated,
    comment_client_authenticated,
    destructive_client_operation,
    require_editor,
)
from camera_path.services.comment_files import COMMENT_FILE_ORIGINAL_PATH
from camera_path.services.library import (
    LibraryAsset,
    LibraryAssetDefaultsUpdate,
    LibraryAssetsDelete,
    LibraryService,
    LibraryUpload,
    LibraryUploadCreate,
)

router = APIRouter(route_class=AuthenticatedRoute, prefix="/library", tags=["Library"])

COMMENT_FILE_RESPONSES = {
    200: {
        "content": {
            "application/octet-stream": {"schema": {"type": "string", "format": "binary"}},
            "image/png": {"schema": {"type": "string", "format": "binary"}},
        }
    },
    404: {"description": "The private original or thumbnail is missing or revoked."},
    502: {"description": "Private Library storage is unavailable."},
}


def get_library_service(request: Request) -> LibraryService:
    return request.app.state.library_service


Library = Annotated[LibraryService, Depends(get_library_service)]


async def has_library_editor(request: Request, response: Response) -> bool:
    # Optional session auth adds private assets but is not required for the public catalog.
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Authorization"
    credentials = await bearer(request)
    if credentials is None:
        return False
    try:
        await require_editor(request.app.state.auth_service, credentials)
    except HTTPException as error:
        if error.status_code != 401:
            raise
        return False
    return True


OptionalLibraryEditor = Annotated[bool, Depends(has_library_editor)]


@router.post(
    "/bulk-delete",
    status_code=204,
    operation_id="deleteLibraryAssets",
    description="Delete selected library files and all their instances from every project.",
)
@destructive_client_operation
async def delete_library_assets(data: LibraryAssetsDelete, service: Library) -> Response:
    await service.delete_many(data.asset_ids)
    return Response(status_code=204)


@router.get(
    "",
    response_model=list[LibraryAsset],
    operation_id="listLibraryAssets",
    description="List ready Library files; editors also see private screenshots and originals.",
)
async def list_library_assets(
    request: Request, service: Library, editor: OptionalLibraryEditor
) -> list[LibraryAsset]:
    return await service.list(request, editor=editor)


@router.get(
    "/{asset_id}",
    response_model=LibraryAsset,
    operation_id="getLibraryAsset",
    description="Get one ready Library asset. Private comment media requires an editor session.",
)
async def get_library_asset(
    asset_id: str, request: Request, service: Library, editor: OptionalLibraryEditor
) -> LibraryAsset:
    # Do not let an anonymous lookup's 404 be reused for a subsequent editor session.
    try:
        return await service.get(asset_id, request, editor=editor)
    except HTTPException as error:
        error.headers = {
            **(error.headers or {}),
            "Cache-Control": "private, no-store",
            "Vary": "Authorization",
        }
        raise


@router.get(
    COMMENT_FILE_ORIGINAL_PATH,
    operation_id="getCommentFileOriginal",
    summary="Download a private comment original or its safe thumbnail",
    description="Resolve the exact asset and file IDs saved with a comment. "
    "Requires an editor session or self-issued local client key. Originals are downloads, "
    "never inline PDFs; thumbnail=true serves a re-encoded PNG for raster images only.",
    response_class=Response,
    responses=COMMENT_FILE_RESPONSES,
)
@comment_client_authenticated
async def get_comment_file_original(
    asset_id: str,
    file_id: str,
    service: Library,
    thumbnail: bool = False,
) -> Response:
    raw, filename = await service.comment_files.read(asset_id, file_id, thumbnail=thumbnail)
    return comment_file_response(raw, filename, thumbnail=thumbnail)


def comment_file_response(raw: bytes, filename: str, *, thumbnail: bool) -> Response:
    headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
    if not thumbnail:
        suffix = filename.rsplit(".", 1)[1].lower()
        headers["Content-Disposition"] = (
            f'attachment; filename="download.{suffix}"; '
            f"filename*=UTF-8''{quote(filename, safe='')}"
        )
    return Response(
        raw,
        media_type="image/png" if thumbnail else "application/octet-stream",
        headers=headers,
    )


@router.delete(
    "/{asset_id}",
    status_code=204,
    operation_id="deleteLibraryAsset",
    description="Delete the library file and all its cloud instances from every project.",
)
@client_authenticated
async def delete_library_asset(asset_id: str, service: Library) -> Response:
    await service.delete(asset_id)
    return Response(status_code=204)


@router.patch(
    "/{asset_id}/defaults",
    response_model=LibraryAsset,
    operation_id="updateLibraryAssetDefaults",
    description="Set XYZ Euler angles in degrees (Three.js XYZ order) and uniform scale.",
)
@client_authenticated
async def update_library_asset_defaults(
    asset_id: str, data: LibraryAssetDefaultsUpdate, request: Request, service: Library
) -> LibraryAsset:
    return await service.update_defaults(asset_id, data, request)


@router.post(
    "/uploads",
    response_model=LibraryUpload,
    status_code=201,
    operation_id="createLibraryUpload",
    description="Create a pending file and obtain an upload URL.",
)
@client_authenticated
async def create_library_upload(
    data: LibraryUploadCreate, request: Request, service: Library
) -> LibraryUpload:
    return await service.create(data, request)


@router.post(
    "/{asset_id}/complete",
    response_model=LibraryAsset,
    operation_id="completeLibraryUpload",
    description="Validate the uploaded file and publish it in the library.",
)
@client_authenticated
async def complete_library_upload(
    asset_id: str, request: Request, service: Library
) -> LibraryAsset:
    return await service.complete(asset_id, request)
