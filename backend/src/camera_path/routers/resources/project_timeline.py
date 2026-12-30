from __future__ import annotations

from fastapi import APIRouter, Request, Response

from camera_path.models.timeline import ProjectTimelinePatch
from camera_path.models.trajectory import CompiledTrajectory
from camera_path.routers.auth import (
    AuthenticatedRoute,
    ClientDestructivePermission,
    client_authenticated,
)
from camera_path.routers.contract import (
    MUTATION_ERROR_RESPONSES,
    set_revision_etag,
)
from camera_path.routers.dependencies import (
    MutationGuard,
    TrajectoryServiceDep,
)

router = APIRouter(route_class=AuthenticatedRoute)


@router.patch(
    "/projects/{project_id}/timeline",
    response_model=CompiledTrajectory,
    tags=["Timelines"],
    summary="Edit the project timeline in seconds",
    description=(
        "Set the project duration or replace individual seconds tracks without changing saved "
        "route geometry. Omitted fields are unchanged. Null removes camera progress; legacy "
        "selects the corresponding route-relative source. A visibility list replaces all "
        "visibility tracks for saved objects and groups, without changing their saved state; "
        "an empty list removes all of them. Returns the revised compiled snapshot."
    ),
    operation_id="patchProjectTimeline",
    responses={
        **MUTATION_ERROR_RESPONSES,
        403: {"description": "Removing tracks or keys requires a destructive agent grant."},
    },
)
@client_authenticated
async def patch_project_timeline(
    project_id: str,
    data: ProjectTimelinePatch,
    service: TrajectoryServiceDep,
    request: Request,
    response: Response,
    destructive: ClientDestructivePermission,
    _guard: MutationGuard,
) -> CompiledTrajectory:
    compiled = await service.patch_project_timeline(
        project_id, data, request.state.project_write_revision, destructive=destructive
    )
    set_revision_etag(response, compiled.revision)
    return compiled
