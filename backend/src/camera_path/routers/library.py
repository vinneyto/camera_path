from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from camera_path.routers.auth import (
    AuthenticatedRoute,
    client_authenticated,
    destructive_client_operation,
)
from camera_path.services.library import (
    LibraryAsset,
    LibraryAssetDefaultsUpdate,
    LibraryAssetsDelete,
    LibraryService,
    LibraryUpload,
    LibraryUploadCreate,
)

router = APIRouter(route_class=AuthenticatedRoute, prefix="/library", tags=["Library"])


def get_library_service(request: Request) -> LibraryService:
    return request.app.state.library_service


Library = Annotated[LibraryService, Depends(get_library_service)]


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
    description="List ready 3DGS files and original images in the reusable library.",
)
async def list_library_assets(request: Request, service: Library) -> list[LibraryAsset]:
    return await service.list(request)


@router.get(
    "/{asset_id}",
    response_model=LibraryAsset,
    operation_id="getLibraryAsset",
    description="Get one ready library asset and its current transform defaults.",
)
async def get_library_asset(asset_id: str, request: Request, service: Library) -> LibraryAsset:
    return await service.get(asset_id, request)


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
