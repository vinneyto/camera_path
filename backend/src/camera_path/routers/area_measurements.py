from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status

from camera_path.routers.auth import AuthenticatedRoute, client_authenticated
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import MutationGuard
from camera_path.services.area_measurements import (
    AreaMeasurement,
    AreaMeasurementCreate,
    AreaMeasurementService,
    AreaMeasurementUpdate,
)

router = APIRouter(
    route_class=AuthenticatedRoute,
    prefix="/projects/{project_id}/area-measurements",
    tags=["Area measurements"],
)

REVISION_HEADER = {
    "ETag": {
        "description": "Project revision for this result.",
        "schema": {"type": "string", "examples": ['"4"']},
    },
}


def get_service(request: Request) -> AreaMeasurementService:
    return request.app.state.area_measurement_service


Service = Annotated[AreaMeasurementService, Depends(get_service)]


@router.get(
    "",
    response_model=list[AreaMeasurement],
    operation_id="listAreaMeasurements",
    summary="List area measurements",
    description="List saved planar measurements at the current project revision.",
    responses={200: {"headers": REVISION_HEADER}, 404: ERROR_RESPONSES[404]},
)
async def list_area_measurements(
    project_id: str, response: Response, service: Service
) -> list[AreaMeasurement]:
    measurements, revision = await service.list(project_id)
    set_revision_etag(response, revision)
    return measurements


@router.get(
    "/{measurement_id}",
    response_model=AreaMeasurement,
    operation_id="getAreaMeasurement",
    summary="Get an area measurement",
    description="Read the saved ordered vertices and server-derived triangles, area and anchor.",
    responses={200: {"headers": REVISION_HEADER}, 404: ERROR_RESPONSES[404]},
)
async def get_area_measurement(
    project_id: str, measurement_id: str, response: Response, service: Service
) -> AreaMeasurement:
    measurement, revision = await service.get(project_id, measurement_id)
    set_revision_etag(response, revision)
    return measurement


@router.post(
    "",
    response_model=AreaMeasurement,
    status_code=status.HTTP_201_CREATED,
    operation_id="createAreaMeasurement",
    summary="Create an area measurement",
    description=(
        "Save a simple, planar world-space ring and optional tint. "
        "Returns the original vertices and server-derived triangles, area and interior anchor."
    ),
    responses={201: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def create_area_measurement(
    project_id: str,
    data: AreaMeasurementCreate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> AreaMeasurement:
    measurement, revision = await service.create(
        project_id, data, request.state.project_write_revision
    )
    set_revision_etag(response, revision)
    return measurement


@router.patch(
    "/{measurement_id}",
    response_model=AreaMeasurement,
    operation_id="updateAreaMeasurement",
    summary="Update an area measurement",
    description=(
        "Replace the whole ordered ring, change tint, or both, without changing the saved ID. "
        "Ring replacement recalculates geometry; null tint restores the default display."
    ),
    responses={200: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def update_area_measurement(
    project_id: str,
    measurement_id: str,
    data: AreaMeasurementUpdate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> AreaMeasurement:
    measurement, revision = await service.update(
        project_id, measurement_id, data, request.state.project_write_revision
    )
    set_revision_etag(response, revision)
    return measurement


@router.delete(
    "/{measurement_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    operation_id="deleteAreaMeasurement",
    summary="Delete an area measurement",
    description="Delete the saved measurement without changing scene objects or camera controls.",
    responses={204: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def delete_area_measurement(
    project_id: str, measurement_id: str, request: Request, service: Service, _guard: MutationGuard
) -> Response:
    revision = await service.delete(
        project_id, measurement_id, request.state.project_write_revision
    )
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_revision_etag(response, revision)
    return response
