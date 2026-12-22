from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status

from camera_path.routers.auth import AuthenticatedRoute, client_authenticated
from camera_path.routers.contract import (
    ERROR_RESPONSES,
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import MutationGuard
from camera_path.services.distance_measurements import (
    DistanceMeasurement,
    DistanceMeasurementCreate,
    DistanceMeasurementService,
    DistanceMeasurementUpdate,
)

router = APIRouter(
    route_class=AuthenticatedRoute,
    prefix="/projects/{project_id}/distance-measurements",
    tags=["Distance measurements"],
)

REVISION_HEADER = {
    "ETag": {
        "description": "Project revision for this result.",
        "schema": {"type": "string", "examples": ['"4"']},
    },
}


def get_service(request: Request) -> DistanceMeasurementService:
    return request.app.state.distance_measurement_service


Service = Annotated[DistanceMeasurementService, Depends(get_service)]


@router.get(
    "",
    response_model=list[DistanceMeasurement],
    operation_id="listDistanceMeasurements",
    summary="List distance measurements",
    description="List saved world-space distances at the current project revision.",
    responses={200: {"headers": REVISION_HEADER}, 404: ERROR_RESPONSES[404]},
)
async def list_distance_measurements(
    project_id: str, response: Response, service: Service
) -> list[DistanceMeasurement]:
    measurements, revision = await service.list(project_id)
    set_revision_etag(response, revision)
    return measurements


@router.get(
    "/{measurement_id}",
    response_model=DistanceMeasurement,
    operation_id="getDistanceMeasurement",
    summary="Get a distance measurement",
    description="Read the saved endpoints and computed distance and midpoint in this project.",
    responses={200: {"headers": REVISION_HEADER}, 404: ERROR_RESPONSES[404]},
)
async def get_distance_measurement(
    project_id: str, measurement_id: str, response: Response, service: Service
) -> DistanceMeasurement:
    measurement, revision = await service.get(project_id, measurement_id)
    set_revision_etag(response, revision)
    return measurement


@router.post(
    "",
    response_model=DistanceMeasurement,
    status_code=status.HTTP_201_CREATED,
    operation_id="createDistanceMeasurement",
    summary="Create a distance measurement",
    description=(
        "Save two distinct finite 3D world endpoints and an optional tint. "
        "Returns the server-derived distance and segment midpoint."
    ),
    responses={201: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def create_distance_measurement(
    project_id: str,
    data: DistanceMeasurementCreate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> DistanceMeasurement:
    measurement, revision = await service.create(
        project_id, data, request.state.project_write_revision
    )
    set_revision_etag(response, revision)
    return measurement


@router.patch(
    "/{measurement_id}",
    response_model=DistanceMeasurement,
    operation_id="updateDistanceMeasurement",
    summary="Update a distance measurement",
    description=(
        "Change one or both world endpoints or the tint of a saved measurement. "
        "The measurement ID is unchanged; null tint restores the default display."
    ),
    responses={200: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def update_distance_measurement(
    project_id: str,
    measurement_id: str,
    data: DistanceMeasurementUpdate,
    request: Request,
    response: Response,
    service: Service,
    _guard: MutationGuard,
) -> DistanceMeasurement:
    measurement, revision = await service.update(
        project_id, measurement_id, data, request.state.project_write_revision
    )
    set_revision_etag(response, revision)
    return measurement


@router.delete(
    "/{measurement_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    operation_id="deleteDistanceMeasurement",
    summary="Delete a distance measurement",
    description="Delete the saved measurement without changing scene objects or camera controls.",
    responses={204: {"headers": REVISION_HEADER}, **MUTATION_ERROR_RESPONSES},
)
@client_authenticated
async def delete_distance_measurement(
    project_id: str, measurement_id: str, request: Request, service: Service, _guard: MutationGuard
) -> Response:
    revision = await service.delete(
        project_id, measurement_id, request.state.project_write_revision
    )
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_revision_etag(response, revision)
    return response
